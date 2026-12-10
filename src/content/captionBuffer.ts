/**
 * @file content/captionBuffer.ts
 *
 * Grace-timer buffer that accumulates live caption text per speaker and commits
 * finalized utterances after a silence window elapses.
 */

import { TIMEOUTS } from '../shared/timeouts';
import type { TranscriptCue } from '../shared/transcript';

type Chunk = {
  startTime: number;
  endTime: number;
  speaker: string;
  text: string;
};

type OpenChunk = Chunk & {
  timer: number;
  /**
   * What this speaker had already said when the chunk opened, verbatim. Meet
   * keeps appending to one caption node rather than starting a fresh one, so
   * every update re-states it and it has to be cut off each time.
   */
  committedPrefix: string;
};

/** Punctuation that carries no meaning for comparing two caption readings. */
const DROPPED_PUNCTUATION = /[.,?!'"\u2019]/;

/**
 * Leading characters a continuation never starts with: whitespace, and the
 * punctuation normalization drops. The prefix match ends on the last letter of
 * the committed half, so a comma or question mark closing it is left behind.
 */
const LEADING_NOISE = /^[\s.,?!'"\u2019]+/;

/** Normalizes raw caption text for change-detection deduplication. */
export function normalizeCaptionText(pre: string): string {
  return pre
    .toLowerCase()
    .replace(new RegExp(DROPPED_PUNCTUATION, 'g'), '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The offset in `raw` just past the run whose normalized form is `normalized`,
 * or -1 when `raw` does not open with it.
 *
 * Normalization drops punctuation and collapses whitespace, so a normalized
 * prefix has no fixed length in the raw text it came from and cannot be cut by
 * `slice(normalized.length)`. This replays the same rules one character at a
 * time to find where that prefix actually ends.
 */
function rawOffsetAfterNormalizedPrefix(raw: string, normalized: string): number {
  if (!normalized) return 0;

  let built = '';
  let pendingSpace = false;
  for (let i = 0; i < raw.length; i += 1) {
    const char = raw[i].toLowerCase();
    if (DROPPED_PUNCTUATION.test(char)) continue;
    if (/\s/.test(char)) {
      if (built) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      built += ' ';
      pendingSpace = false;
    }
    built += char;
    if (built.length >= normalized.length) {
      return built === normalized ? i + 1 : -1;
    }
  }
  return -1;
}

/**
 * Reads `raw` as a continuation of what was already committed, returning only
 * the part that is new — `''` when it says nothing beyond it, and `null` when
 * it is not a continuation at all and must be kept whole.
 *
 * The comparison is normalized because Meet rewrites its own earlier words as
 * the speech engine refines them: punctuation and spacing in the committed
 * half routinely change under us, and a verbatim prefix test would miss the
 * continuation and emit the whole line again.
 */
function continuationBeyond(raw: string, committed: string): string | null {
  if (!committed) return null;

  const normalizedCommitted = normalizeCaptionText(committed);
  if (!normalizedCommitted) return null;
  if (!normalizeCaptionText(raw).startsWith(normalizedCommitted)) return null;

  const offset = rawOffsetAfterNormalizedPrefix(raw, normalizedCommitted);
  if (offset < 0) return null;
  return raw.slice(offset).replace(LEADING_NOISE, '').trim();
}

/**
 * Manages per-speaker grace timers that commit buffered caption text to the
 * final transcript after speech pauses.
 */
export class CaptionBuffer {
  private readonly prior = new Map<string, OpenChunk>();
  private readonly lastSeen = new Map<string, string>();
  /**
   * Everything already committed for a speaker, verbatim and cumulative.
   *
   * Meet appends a speaker's whole turn to a single caption node, so once the
   * grace timer has committed what was said so far, the next update arrives
   * carrying that same text again with more on the end. Without this, every
   * commit after the first repeats the whole turn from its beginning.
   */
  private readonly committed = new Map<string, string>();
  /**
   * Committed utterances kept structurally rather than pre-rendered: the same
   * data has to reach both the human-readable download and the WebVTT track
   * saved next to the recording, and re-parsing formatted lines to recover the
   * timestamps would be lossy.
   */
  private readonly cues: TranscriptCue[] = [];

  /** Returns a newline-joined transcript of all committed utterances. */
  getTranscriptText(): string {
    this.flushOpenChunks();
    return this.cues
      .map((cue) => `[${new Date(cue.startTime).toISOString()}] [${new Date(cue.endTime).toISOString()}] ${cue.speakerName} : ${cue.text}`.trim())
      .join('\n');
  }

  /** Returns committed utterances with their epoch-ms timings, for WebVTT rendering. */
  getTranscriptCues(): TranscriptCue[] {
    this.flushOpenChunks();
    return this.cues.map((cue) => ({ ...cue }));
  }

  /** Clears all buffered and committed transcript state. */
  reset() {
    this.prior.forEach((v) => clearTimeout(v.timer));
    this.prior.clear();
    this.lastSeen.clear();
    this.committed.clear();
    this.cues.length = 0;
  }

  /**
   * Receives new caption text for a speaker. Deduplicates via normalization,
   * then restarts the speaker's grace timer on any change.
   */
  handleCaption(speakerKey: string, speakerName: string, rawText: string): boolean {
    const text = rawText.trim();
    if (!text) return false;

    const norm = normalizeCaptionText(text);
    const prev = this.lastSeen.get(speakerKey);
    if (prev === norm) return false;

    this.lastSeen.set(speakerKey, norm);
    const now = Date.now();
    const existing = this.prior.get(speakerKey);

    if (!existing) {
      const alreadySaid = this.committed.get(speakerKey) ?? '';
      const continuation = continuationBeyond(text, alreadySaid);
      // Nothing new in this reading: the speaker's turn is committed as it
      // stands, and re-committing it would duplicate the line.
      if (continuation === '') return false;

      const timer = window.setTimeout(() => this.commit(speakerKey), TIMEOUTS.CAPTION_GRACE_MS);
      this.prior.set(speakerKey, {
        startTime: now,
        endTime: now,
        speaker: speakerName,
        text: continuation ?? text,
        committedPrefix: continuation === null ? '' : alreadySaid,
        timer,
      });
      return true;
    }

    // Each update restates the turn from its start, so the committed half is
    // cut off again. A reading that no longer opens with it — Meet rewrote its
    // own earlier words past recognition — is kept whole rather than dropped.
    const continued = continuationBeyond(text, existing.committedPrefix);
    existing.endTime = now;
    existing.text = continued || text;
    existing.speaker = speakerName;
    clearTimeout(existing.timer);
    existing.timer = window.setTimeout(() => this.commit(speakerKey), TIMEOUTS.CAPTION_GRACE_MS);
    return true;
  }

  private commit(key: string) {
    const entry = this.prior.get(key);
    if (!entry) return;
    this.cues.push({
      startTime: entry.startTime,
      endTime: entry.endTime,
      speakerName: entry.speaker,
      text: entry.text,
    });
    // Cumulative, not just this cue: the next continuation arrives as the whole
    // turn from its very beginning, so that is what it has to be matched against.
    this.committed.set(
      key,
      entry.committedPrefix ? `${entry.committedPrefix} ${entry.text}`.trim() : entry.text,
    );
    clearTimeout(entry.timer);
    this.prior.delete(key);
  }

  private flushOpenChunks() {
    for (const k of Array.from(this.prior.keys())) this.commit(k);
  }
}
