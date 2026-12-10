/**
 * @context  Content Script (injected into https://meet.google.com/*)
 * @role     Transcriber — watches the Google Meet DOM for live captions and
 *           buffers them into a coherent, time-stamped transcript.
 * @lifetime Injected once per page load (run_at: document_idle).
 *           State lives in this module's closures for the lifetime of the tab.
 *
 * Logic overview:
 *   1. A top-level MutationObserver waits for the Captions region to appear
 *      (it only exists when captions are enabled by the user in Meet).
 *   2. A second observer watches that region for new speaker blocks.
 *   3. A third observer (per block) watches for text refinements — Meet
 *      continuously updates caption text as the speech engine refines its guess.
 *   4. Per-speaker timers (CAPTION_GRACE_MS) fire after silence to commit
 *      the buffered utterance to the final transcript array.
 *
 * Public API exposed to the Popup:
 *   chrome.runtime.onMessage: GET_TRANSCRIPT, RESET_TRANSCRIPT
 *   window.getTranscript(), window.resetTranscript() (dev convenience only)
 *
 * @see src/shared/protocol.ts  — GET_TRANSCRIPT / RESET_TRANSCRIPT types
 * @see src/shared/timeouts.ts  — CAPTION_GRACE_MS constant
 */

import { GoogleMeetAdapter } from './content/GoogleMeetAdapter';
import type { MeetingProviderAdapter } from './content/MeetingProviderAdapter';
import { trySendRuntimeMessage } from './platform/chrome/runtime';
import { isPopupToContentMessage } from './shared/protocol';
import {
  configurePerfRuntime,
  isPerfSinkReady,
  logPerf,
  nowMs,
  roundMs,
  type PerfEventEntry,
} from './shared/perf';
import { isPerfReportStateMessage } from './shared/protocol';
import { CaptionBuffer } from './content/captionBuffer';
import { MeetingEndDetector, type MeetingEndedPayload } from './content/MeetingEndDetector';
import { TIMEOUTS } from './shared/timeouts';

let perfDebugEnabled = false;
let contentLongTaskObserver: PerformanceObserver | null = null;

function sendPerfEvent(entry: PerfEventEntry) {
  void trySendRuntimeMessage({ type: 'PERF_EVENT', entry });
}

const perfRuntimeReady = configurePerfRuntime({
  source: 'captions',
  sink: sendPerfEvent,
  onSettingsChanged: (settings) => {
    perfDebugEnabled = settings.debugMode;
    updateContentMainThreadLongTaskObserver();
  },
});

/**
 * Clicks an element the page owns, reporting rather than throwing: a Meet
 * control can be detached between the query and the click, and no failure to
 * turn captions on may take a recording down with it.
 */
function clickQuietly(element: HTMLElement): boolean {
  try {
    element.click();
    return true;
  } catch {
    return false;
  }
}

type ObservedCaptionBlock = {
  observer: MutationObserver;
  textNode: HTMLElement;
};

class TranscriptCollector {
  private readonly buffer = new CaptionBuffer();
  private captionObserver: MutationObserver | null = null;
  private regionObserver: MutationObserver | null = null;
  private regionParentObserver: MutationObserver | null = null;
  private meetingEndDetector: MeetingEndDetector | null = null;
  private activeRegion: HTMLElement | null = null;
  private readonly blockObservers = new WeakMap<HTMLElement, ObservedCaptionBlock>();
  private readonly observedBlocks = new Set<HTMLElement>();
  private activeBlockObserverCount = 0;
  /** The last count a *live* perf sink received — see reportObserverCountIfChanged. */
  private lastReportedObserverCount = -1;

  constructor(private readonly provider: MeetingProviderAdapter) {}

  start() {
    this.observeCaptionsRegionAppearance();
    this.observeMeetingLifecycle();
    this.exposeWindowApi();
    this.exposeMessageApi();
  }

  getTranscriptText(): string { return this.buffer.getTranscriptText(); }

  /** True when the Meet captions region is currently attached to the live DOM. */
  areCaptionsActive(): boolean { return this.activeRegion?.isConnected === true; }

  /**
   * Turns Meet's captions on when they are off, so a recording is not silently
   * transcript-less just because the user forgot to enable them.
   *
   * Meet only generates caption text while its own control is on — there is no
   * hidden source to read — so enabling it is the only way to have anything to
   * scrape. Resolves to whether captions ended up live; a failure is reported,
   * never thrown, because a recording must not depend on it.
   *
   * Two shapes of control, one path: the toggle may sit in the call bar (older
   * Meet) or inside a menu that a call-bar button opens on demand (current
   * Meet, where the toggle does not exist in the DOM until then). The menu is
   * opened only when the toggle cannot be found without it, and clicked shut
   * again afterwards — it stays open otherwise, and the tab recording would
   * capture it covering the call. One timeout budget spans both steps.
   */
  async ensureCaptionsEnabled(
    timeoutMs = TIMEOUTS.CAPTIONS_ENABLE_TIMEOUT_MS
  ): Promise<boolean> {
    if (this.areCaptionsActive()) return true;

    const deadline = Date.now() + timeoutMs;
    let toggle = this.provider.findCaptionsToggle(document);
    let menuTrigger: HTMLElement | null = null;

    if (!toggle) {
      menuTrigger = this.provider.findCaptionsMenuTrigger(document);
      if (!menuTrigger || !clickQuietly(menuTrigger)) return false;
      toggle = await this.pollUntil(() => this.provider.findCaptionsToggle(document), deadline);
      if (!toggle) return false;
    }

    const clicked = clickQuietly(toggle);
    const enabled = clicked && (await this.waitForCaptionsRegion(deadline));
    if (menuTrigger) this.closeCaptionsMenu(menuTrigger);
    return enabled;
  }

  /**
   * Clicks the captions menu shut, but only while it is still open — the toggle
   * that lives inside it is the one witness to that.
   *
   * The trigger is a toggle of its own, and Meet closes the menu by itself on
   * some paths, so a blind second click is as likely to re-open the menu over
   * the call as to close it.
   */
  private closeCaptionsMenu(menuTrigger: HTMLElement): void {
    if (!this.provider.findCaptionsToggle(document)) return;
    clickQuietly(menuTrigger);
  }

  /** Polls until the captions region attaches, or the budget runs out. */
  private async waitForCaptionsRegion(deadline: number): Promise<boolean> {
    const region = await this.pollUntil(() => this.provider.findCaptionsRegion(document), deadline);
    if (!region) return false;
    // Attach immediately rather than waiting for the body observer to fire,
    // so the first utterance after enabling is not missed.
    this.attachRegion(region);
    return true;
  }

  /** Re-runs `find` on the enable-poll interval until it hits or `deadline` passes. */
  private pollUntil<T>(find: () => T | null, deadline: number): Promise<T | null> {
    return new Promise((resolve) => {
      const check = () => {
        const found = find();
        if (found) {
          resolve(found);
          return;
        }
        if (Date.now() >= deadline) {
          resolve(null);
          return;
        }
        setTimeout(check, TIMEOUTS.CAPTIONS_ENABLE_POLL_MS);
      };
      check();
    });
  }

  reset() {
    this.buffer.reset();
  }

  private observeCaptionsRegionAppearance() {
    const existing = this.provider.findCaptionsRegion(document);
    if (existing) { this.attachRegion(existing); return; }

    this.regionObserver?.disconnect();
    this.regionObserver = new MutationObserver(() => {
      const region = this.provider.findCaptionsRegion(document);
      if (region) this.attachRegion(region);
    });
    this.regionObserver.observe(document.body, { childList: true, subtree: true });
  }

  private attachRegion(region: HTMLElement) {
    if (this.activeRegion === region) return;

    this.regionObserver?.disconnect();
    this.regionObserver = null;
    this.captionObserver?.disconnect();
    this.regionParentObserver?.disconnect();
    this.cleanupAllSpeakerBlockObservers();
    this.activeRegion = region;

    this.regionParentObserver = new MutationObserver(() => {
      if (!this.activeRegion?.isConnected) this.onRegionRemoved();
    });
    this.regionParentObserver.observe(document.body, { childList: true, subtree: true });

    this.captionObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of Array.from(m.addedNodes)) {
          for (const block of this.provider.collectCaptionBlocks(node)) {
            this.scanSpeakerBlock(block);
          }
        }
        for (const node of Array.from(m.removedNodes)) {
          if (node === this.activeRegion) { this.onRegionRemoved(); return; }
          this.cleanupSpeakerBlockObservers(node);
        }
      }
    });
    this.captionObserver.observe(region, { childList: true, subtree: true });
    this.provider.collectCaptionBlocks(region).forEach((el) => this.scanSpeakerBlock(el));
  }

  private onRegionRemoved() {
    this.captionObserver?.disconnect(); this.captionObserver = null;
    this.regionParentObserver?.disconnect(); this.regionParentObserver = null;
    this.activeRegion = null;
    this.cleanupAllSpeakerBlockObservers();
    this.observeCaptionsRegionAppearance();
  }

  private scanSpeakerBlock(block: HTMLElement) {
    const data = this.provider.getCaptionBlockData(block);
    if (!data) return;
    const { textNode: txtNode, speakerName, key } = data;

    const push = () => {
      const startedAt = nowMs();
      const trimmed = txtNode.textContent?.trim() ?? '';
      const changed = trimmed
        ? this.buffer.handleCaption(key, speakerName, trimmed)
        : false;
      const emittedAt = Number(txtNode.dataset.emittedAt);
      logPerf(console.log, 'captions', 'mutation_processed', {
        durationMs: roundMs(nowMs() - startedAt),
        sourceLatencyMs: Number.isFinite(emittedAt)
          ? Math.max(0, Date.now() - emittedAt)
          : undefined,
        changed,
        coalesced: !changed,
        textLength: trimmed.length,
      });
      // Caption activity is the first moment the perf sink is reliably wired,
      // and the observer count reported while it was not is simply dropped.
      // Re-report it here when it has moved since the last one that landed.
      this.reportObserverCountIfChanged();
    };

    push();
    const existing = this.blockObservers.get(block);
    if (existing?.textNode === txtNode) return;
    existing?.observer.disconnect();

    const observer = new MutationObserver(push);
    observer.observe(txtNode, { childList: true, subtree: true, characterData: true });
    this.blockObservers.set(block, { observer, textNode: txtNode });

    if (!existing) {
      this.observedBlocks.add(block);
      this.activeBlockObserverCount += 1;
      this.reportObserverCount();
    }
  }

  private cleanupSpeakerBlockObservers(node: Node) {
    for (const block of this.provider.collectCaptionBlocks(node)) {
      const observed = this.blockObservers.get(block);
      if (!observed) continue;
      observed.observer.disconnect();
      this.blockObservers.delete(block);
      this.observedBlocks.delete(block);
      this.activeBlockObserverCount = Math.max(0, this.activeBlockObserverCount - 1);
      this.reportObserverCount();
    }
  }

  private cleanupAllSpeakerBlockObservers() {
    for (const block of Array.from(this.observedBlocks)) {
      this.blockObservers.get(block)?.observer.disconnect();
      this.blockObservers.delete(block);
    }
    this.observedBlocks.clear();
    this.activeBlockObserverCount = 0;
    this.reportObserverCount();
  }

  reportActiveBlockObserverCount() {
    // Only a report that can land counts as reported: observers attach at page
    // load, before the perf runtime is configured, and those emits are dropped.
    if (isPerfSinkReady()) this.lastReportedObserverCount = this.activeBlockObserverCount;
    logPerf(console.log, 'captions', 'observer_count', { activeBlockObservers: this.activeBlockObserverCount });
  }

  /**
   * Re-reports the observer count from the caption path when the last report
   * never reached a sink — the normal case for the attach-time one, which fires
   * before the perf runtime is configured. Caption activity is the one signal
   * that is definitely flowing by then.
   */
  private reportObserverCountIfChanged() {
    if (this.lastReportedObserverCount === this.activeBlockObserverCount) return;
    this.reportActiveBlockObserverCount();
  }

  private reportObserverCount() { this.reportActiveBlockObserverCount(); }

  getActiveBlockObserverCount(): number { return this.activeBlockObserverCount; }

  private observeMeetingLifecycle() {
    this.meetingEndDetector?.stop();
    this.meetingEndDetector = new MeetingEndDetector({
      provider: this.provider,
      getMeetingId: () => this.provider.getProviderInfo(window.location, document).meetingId,
      onMeetingEnded: (payload) => this.reportMeetingEnded(payload),
    });
    this.meetingEndDetector.start();
  }

  private reportMeetingEnded(payload: MeetingEndedPayload) {
    void trySendRuntimeMessage({ type: 'MEETING_ENDED', ...payload });
  }

  private exposeWindowApi() {
    (window as any).getTranscript = () => this.getTranscriptText();
    (window as any).resetTranscript = () => this.reset();
  }

  private exposeMessageApi() {
    chrome.runtime.onMessage.addListener((
      msg: unknown,
      _sender: chrome.runtime.MessageSender,
      sendResponse: (response?: unknown) => void
    ) => {
      if (!isPopupToContentMessage(msg)) return false;
      if (msg.type === 'GET_TRANSCRIPT') {
        sendResponse({ transcript: this.getTranscriptText(), provider: this.provider.getProviderInfo(window.location, document) });
        return true;
      }
      if (msg.type === 'RESET_TRANSCRIPT') {
        this.reset();
        sendResponse({ ok: true });
        return true;
      }
      if (msg.type === 'ENABLE_CAPTIONS') {
        void this.ensureCaptionsEnabled().then((enabled) => sendResponse({ enabled }));
        return true;
      }
      if (msg.type === 'GET_TRANSCRIPT_CUES') {
        sendResponse({ cues: this.buffer.getTranscriptCues() });
        return true;
      }
      if (msg.type === 'GET_CAPTION_STATE') {
        sendResponse({ captionsActive: this.areCaptionsActive() });
        return true;
      }
      return false;
    });
  }

  stop() {
    this.reset();
    this.captionObserver?.disconnect(); this.regionObserver?.disconnect(); this.regionParentObserver?.disconnect();
    this.captionObserver = null; this.regionObserver = null; this.regionParentObserver = null;
    this.meetingEndDetector?.stop(); this.meetingEndDetector = null;
    this.activeRegion = null;
    this.cleanupAllSpeakerBlockObservers();
  }
}

/**
 * Records long tasks (>50ms) on the Meet-tab main thread while the local
 * development dashboard needs them — its only consumer. It emits one aggregate
 * event per PerformanceObserver batch and disconnects as soon as the dashboard
 * stops asking.
 */
function updateContentMainThreadLongTaskObserver(): void {
  if (!perfDebugEnabled) {
    contentLongTaskObserver?.disconnect();
    contentLongTaskObserver = null;
    return;
  }
  if (contentLongTaskObserver || typeof PerformanceObserver === 'undefined') return;
  try {
    const observer = new PerformanceObserver((list) => {
      const entries = list.getEntries();
      if (!entries.length) return;
      let totalMs = 0;
      let maxMs = 0;
      for (const entry of entries) {
        totalMs += entry.duration;
        if (entry.duration > maxMs) maxMs = entry.duration;
      }
      logPerf(console.log, 'captions', 'long_task', {
        count: entries.length,
        totalMs: roundMs(totalMs),
        maxMs: roundMs(maxMs),
      });
    });
    observer.observe({ type: 'longtask', buffered: true });
    contentLongTaskObserver = observer;
  } catch {
    /* longtask entry type unsupported here — diagnostics-only, never fatal */
  }
}

chrome.runtime.onMessage.addListener((msg: unknown) => {
  // The background cleared the perf snapshot for a new recording; re-state the
  // caption diagnostics it just discarded.
  if (isPerfReportStateMessage(msg)) collector.reportActiveBlockObserverCount();
  return false;
});

const collector = new TranscriptCollector(new GoogleMeetAdapter());
if (typeof process !== 'undefined' && process.env.NODE_ENV === 'test') {
  (window as any).collector = collector;
} else {
  collector.start();
  void perfRuntimeReady
    .then(() => collector.reportActiveBlockObserverCount())
    .catch(() => {});
}
