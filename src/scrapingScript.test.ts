import { TIMEOUTS } from './shared/timeouts';

function createCaptionBlock(id: string, speaker: string, text: string): HTMLDivElement {
  const block = document.createElement('div');
  block.className = 'nMcdL';
  block.setAttribute('data-participant-id', id);

  const speakerEl = document.createElement('div');
  speakerEl.className = 'NWpY1d';
  speakerEl.textContent = speaker;

  const textEl = document.createElement('div');
  textEl.className = 'ygicle';
  textEl.textContent = text;

  block.appendChild(speakerEl);
  block.appendChild(textEl);
  return block;
}

function mountCaptionsRegion(...blocks: HTMLDivElement[]): HTMLElement {
  const region = document.createElement('div');
  region.setAttribute('role', 'region');
  region.setAttribute('aria-label', 'Captions');
  blocks.forEach((block) => region.appendChild(block));
  document.body.appendChild(region);
  return region;
}

function mountCaptionsRegionInWrapper(...blocks: HTMLDivElement[]): { wrapper: HTMLElement; region: HTMLElement } {
  const wrapper = document.createElement('div');
  const region = document.createElement('div');
  region.setAttribute('role', 'region');
  region.setAttribute('aria-label', 'Captions');
  blocks.forEach((block) => region.appendChild(block));
  wrapper.appendChild(region);
  document.body.appendChild(wrapper);
  return { wrapper, region };
}

function mountLocalizedCaptionsRegion(...blocks: HTMLDivElement[]): HTMLElement {
  const region = document.createElement('div');
  region.setAttribute('role', 'region');
  region.setAttribute('aria-label', 'Субтитры');
  region.setAttribute('jscontroller', 'KPn5nb');
  blocks.forEach((block) => region.appendChild(block));
  document.body.appendChild(region);
  return region;
}

function mountCaptionsToggle(onClick?: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.setAttribute('jsname', 'RrG0hf');
  if (onClick) button.addEventListener('click', onClick);
  document.body.appendChild(button);
  return button;
}

/**
 * The current Meet captions control: a call-bar button that opens a menu, with
 * the real on/off toggle created inside that menu only while it is open.
 */
function mountCaptionsMenu(onToggle?: () => void): {
  trigger: HTMLButtonElement;
  triggerClicks: () => number;
} {
  const trigger = document.createElement('button');
  trigger.setAttribute('aria-label', 'Субтитры и перевод');
  const icon = document.createElement('i');
  icon.className = 'google-symbols notranslate';
  icon.textContent = 'translate_cc';
  trigger.appendChild(icon);

  let clicks = 0;
  let toggle: HTMLButtonElement | null = null;
  trigger.addEventListener('click', () => {
    clicks += 1;
    if (toggle) {
      toggle.remove();
      toggle = null;
      return;
    }
    toggle = document.createElement('button');
    toggle.setAttribute('jsname', 'RrG0hf');
    if (onToggle) toggle.addEventListener('click', onToggle);
    document.body.appendChild(toggle);
  });

  document.body.appendChild(trigger);
  return { trigger, triggerClicks: () => clicks };
}

function mountLeaveCallControl(): HTMLButtonElement {
  const button = document.createElement('button');
  button.setAttribute('aria-label', 'Leave call');
  document.body.appendChild(button);
  return button;
}

async function flushMutations(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function getCollector(): any {
  return (window as any).collector;
}

describe('scrapingScript', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    (globalThis as any).__DEV_BUILD__ = true;
    document.body.innerHTML = '';
    jest.resetModules();
    require('./scrapingScript');
    getCollector().start();
  });

  afterEach(() => {
    getCollector()?.stop?.();
    (globalThis as any).__DEV_BUILD__ = false;
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  it('collects transcripts when the captions region appears after startup', async () => {
    mountCaptionsRegion(createCaptionBlock('user1', 'John Doe', 'Hello world'));

    await flushMutations();
    jest.advanceTimersByTime(TIMEOUTS.CAPTION_GRACE_MS + 100);

    expect((window as any).getTranscript()).toContain('John Doe : Hello world');
  });

  it('collects transcripts when Meet runs in a non-English locale', async () => {
    mountLocalizedCaptionsRegion(createCaptionBlock('user1', 'Иван Петров', 'Привет всем'));

    await flushMutations();
    jest.advanceTimersByTime(TIMEOUTS.CAPTION_GRACE_MS + 100);

    expect(getCollector().areCaptionsActive()).toBe(true);
    expect((window as any).getTranscript()).toContain('Иван Петров : Привет всем');
  });

  it('turns captions on and starts collecting once Meet renders the region', async () => {
    mountCaptionsToggle(() => {
      mountCaptionsRegion(createCaptionBlock('user1', 'Иван Петров', 'Привет'));
    });

    const enabling = getCollector().ensureCaptionsEnabled();
    await jest.advanceTimersByTimeAsync(TIMEOUTS.CAPTIONS_ENABLE_POLL_MS * 2);
    await expect(enabling).resolves.toBe(true);
    expect(getCollector().areCaptionsActive()).toBe(true);

    jest.advanceTimersByTime(TIMEOUTS.CAPTION_GRACE_MS + 100);
    expect((window as any).getTranscript()).toContain('Иван Петров : Привет');
  });

  it('does not click the toggle when captions are already on', async () => {
    mountCaptionsRegion(createCaptionBlock('user1', 'John Doe', 'Hello'));
    await flushMutations();
    const clicked = jest.fn();
    mountCaptionsToggle(clicked);

    await expect(getCollector().ensureCaptionsEnabled()).resolves.toBe(true);
    expect(clicked).not.toHaveBeenCalled();
  });

  it('reports failure instead of hanging when Meet never renders the region', async () => {
    mountCaptionsToggle();

    const enabling = getCollector().ensureCaptionsEnabled();
    await jest.advanceTimersByTimeAsync(TIMEOUTS.CAPTIONS_ENABLE_TIMEOUT_MS + 500);

    await expect(enabling).resolves.toBe(false);
  });

  it('opens the captions menu to reach a toggle that is not in the call bar', async () => {
    mountCaptionsMenu(() => {
      mountCaptionsRegion(createCaptionBlock('user1', 'Иван Петров', 'Привет'));
    });

    const enabling = getCollector().ensureCaptionsEnabled();
    await jest.advanceTimersByTimeAsync(TIMEOUTS.CAPTIONS_ENABLE_POLL_MS * 2);
    await expect(enabling).resolves.toBe(true);
    expect(getCollector().areCaptionsActive()).toBe(true);

    jest.advanceTimersByTime(TIMEOUTS.CAPTION_GRACE_MS + 100);
    expect((window as any).getTranscript()).toContain('Иван Петров : Привет');
  });

  it('closes the captions menu again so the recording does not capture it', async () => {
    const { triggerClicks } = mountCaptionsMenu(() => {
      mountCaptionsRegion(createCaptionBlock('user1', 'Иван Петров', 'Привет'));
    });

    const enabling = getCollector().ensureCaptionsEnabled();
    await jest.advanceTimersByTimeAsync(TIMEOUTS.CAPTIONS_ENABLE_POLL_MS * 2);
    await enabling;

    expect(triggerClicks()).toBe(2);
    expect(document.querySelector('[jsname="RrG0hf"]')).toBeNull();
  });

  it('leaves the trigger alone when the menu never produced a toggle', async () => {
    const trigger = document.createElement('button');
    const icon = document.createElement('i');
    icon.className = 'google-symbols notranslate';
    icon.textContent = 'translate_cc';
    trigger.appendChild(icon);
    const clicked = jest.fn();
    trigger.addEventListener('click', clicked);
    document.body.appendChild(trigger);

    const enabling = getCollector().ensureCaptionsEnabled();
    await jest.advanceTimersByTimeAsync(TIMEOUTS.CAPTIONS_ENABLE_TIMEOUT_MS + 500);

    await expect(enabling).resolves.toBe(false);
    // A second click on a trigger that is itself a toggle would open the menu,
    // not close it: nothing proves one is open.
    expect(clicked).toHaveBeenCalledTimes(1);
  });

  it('does not re-open a captions menu that Meet closed by itself', async () => {
    const trigger = document.createElement('button');
    const icon = document.createElement('i');
    icon.className = 'google-symbols notranslate';
    icon.textContent = 'translate_cc';
    trigger.appendChild(icon);
    let clicks = 0;
    trigger.addEventListener('click', () => {
      clicks += 1;
      if (clicks > 1) return;
      const toggle = document.createElement('button');
      toggle.setAttribute('jsname', 'RrG0hf');
      toggle.addEventListener('click', () => {
        // Meet dismisses the menu as the toggle is used.
        toggle.remove();
        mountCaptionsRegion(createCaptionBlock('user1', 'Иван Петров', 'Привет'));
      });
      document.body.appendChild(toggle);
    });
    document.body.appendChild(trigger);

    const enabling = getCollector().ensureCaptionsEnabled();
    await jest.advanceTimersByTimeAsync(TIMEOUTS.CAPTIONS_ENABLE_POLL_MS * 2);

    await expect(enabling).resolves.toBe(true);
    expect(clicks).toBe(1);
  });

  it('does not open the captions menu when captions are already on', async () => {
    mountCaptionsRegion(createCaptionBlock('user1', 'John Doe', 'Hello'));
    await flushMutations();
    const { triggerClicks } = mountCaptionsMenu();

    await expect(getCollector().ensureCaptionsEnabled()).resolves.toBe(true);
    expect(triggerClicks()).toBe(0);
  });

  it('reports failure when Meet exposes no captions control at all', async () => {
    await expect(getCollector().ensureCaptionsEnabled()).resolves.toBe(false);
  });

  it('re-arms region discovery when captions are toggled off and back on', async () => {
    const firstRegion = mountCaptionsRegion(createCaptionBlock('user1', 'John Doe', 'First line'));

    await flushMutations();
    expect(getCollector().getActiveBlockObserverCount()).toBe(1);
    jest.advanceTimersByTime(TIMEOUTS.CAPTION_GRACE_MS + 100);

    firstRegion.remove();
    await flushMutations();
    expect(getCollector().getActiveBlockObserverCount()).toBe(0);

    mountCaptionsRegion(createCaptionBlock('user2', 'Jane Doe', 'Second line'));
    await flushMutations();
    expect(getCollector().getActiveBlockObserverCount()).toBe(1);

    jest.advanceTimersByTime(TIMEOUTS.CAPTION_GRACE_MS + 100);
    const transcript = (window as any).getTranscript();
    expect(transcript).toContain('John Doe : First line');
    expect(transcript).toContain('Jane Doe : Second line');
  });

  it('reports caption-region presence via areCaptionsActive (drives the transcript chip)', async () => {
    expect(getCollector().areCaptionsActive()).toBe(false);

    const region = mountCaptionsRegion(createCaptionBlock('user1', 'John Doe', 'Hello'));
    await flushMutations();
    expect(getCollector().areCaptionsActive()).toBe(true);

    region.remove();
    await flushMutations();
    expect(getCollector().areCaptionsActive()).toBe(false);
  });

  it('deduplicates per-block observers when the same block is scanned repeatedly', async () => {
    const region = mountCaptionsRegion(createCaptionBlock('user1', 'John Doe', 'Hello world'));

    await flushMutations();
    const block = region.querySelector('.nMcdL') as HTMLElement;

    getCollector().scanSpeakerBlock(block);
    getCollector().scanSpeakerBlock(block);

    expect(getCollector().getActiveBlockObserverCount()).toBe(1);
  });

  it('does not duplicate transcript lines during repeated caption refinements', async () => {
    const region = mountCaptionsRegion(createCaptionBlock('user1', 'John Doe', 'Hello'));

    await flushMutations();

    const textNode = region.querySelector('.ygicle') as HTMLElement;
    textNode.textContent = 'Hello w';
    await flushMutations();
    textNode.textContent = 'Hello world';
    await flushMutations();
    textNode.textContent = 'Hello world';
    await flushMutations();

    jest.advanceTimersByTime(TIMEOUTS.CAPTION_GRACE_MS + 100);

    const lines = (window as any)
      .getTranscript()
      .split('\n')
      .filter((line: string) => line.trim());

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('John Doe : Hello world');
  });

  it('does not repeat a committed line when the speaker talks on into the same block', async () => {
    const region = mountCaptionsRegion(createCaptionBlock('user1', 'Вы', '1 2 3 4 5 тест'));
    await flushMutations();

    // The first utterance commits while Meet keeps the very same caption node.
    jest.advanceTimersByTime(TIMEOUTS.CAPTION_GRACE_MS + 100);

    const textNode = region.querySelector('.ygicle') as HTMLElement;
    textNode.textContent = '1 2 3 4 5 тест проверка субтитров и записи';
    await flushMutations();
    jest.advanceTimersByTime(TIMEOUTS.CAPTION_GRACE_MS + 100);

    const lines = (window as any)
      .getTranscript()
      .split('\n')
      .filter((line: string) => line.trim());

    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('Вы : 1 2 3 4 5 тест');
    expect(lines[1]).toContain('Вы : проверка субтитров и записи');
    expect(lines[1]).not.toContain('1 2 3 4 5');
  });

  it('re-states the observer count when the background clears the perf snapshot', async () => {
    // The background wipes the snapshot at the start of each recording, which
    // discards the attach-time observer count — a steady count is never
    // reported again, so the diagnostics would show none for the whole run.
    mountCaptionsRegion(createCaptionBlock('user1', 'John Doe', 'Hello'));
    await flushMutations();
    (chrome.runtime.sendMessage as jest.Mock).mockClear();

    const listeners = (chrome.runtime.onMessage.addListener as jest.Mock).mock.calls.map(([listener]) => listener);
    expect(listeners.length).toBeGreaterThan(0);
    for (const listener of listeners) listener({ type: 'PERF_REPORT_STATE' }, {}, () => {});

    const reports = (chrome.runtime.sendMessage as jest.Mock).mock.calls
      .map(([message]) => message)
      .filter((message) =>
        message?.type === 'PERF_EVENT'
        && message.entry?.scope === 'captions'
        && message.entry?.event === 'observer_count'
      );

    expect(reports).toHaveLength(1);
    expect(reports[0].entry.fields).toEqual(expect.objectContaining({ activeBlockObservers: 1 }));
  });

  it('reports caption mutation processing and coalescing diagnostics', async () => {
    const region = mountCaptionsRegion(createCaptionBlock('user1', 'John Doe', 'Hello'));
    await flushMutations();
    (chrome.runtime.sendMessage as jest.Mock).mockClear();

    const textNode = region.querySelector('.ygicle') as HTMLElement;
    textNode.textContent = 'Hello world';
    await flushMutations();
    textNode.textContent = 'Hello world';
    await flushMutations();

    const perfMessages = (chrome.runtime.sendMessage as jest.Mock).mock.calls
      .map(([message]) => message)
      .filter((message) =>
        message?.type === 'PERF_EVENT'
        && message.entry?.scope === 'captions'
        && message.entry?.event === 'mutation_processed'
      );

    expect(perfMessages).toHaveLength(2);
    expect(perfMessages[0].entry.fields).toEqual(expect.objectContaining({
      changed: true,
      coalesced: false,
    }));
    expect(perfMessages[1].entry.fields).toEqual(expect.objectContaining({
      changed: false,
      coalesced: true,
    }));
  });

  it('cleans up block observers when caption blocks are removed', async () => {
    const block = createCaptionBlock('user1', 'John Doe', 'Hello world');
    mountCaptionsRegion(block);

    await flushMutations();
    expect(getCollector().getActiveBlockObserverCount()).toBe(1);

    block.remove();
    await flushMutations();

    expect(getCollector().getActiveBlockObserverCount()).toBe(0);
  });

  it('re-arms region discovery when the captions parent subtree is removed', async () => {
    const { wrapper } = mountCaptionsRegionInWrapper(createCaptionBlock('user1', 'John Doe', 'Hello world'));

    await flushMutations();
    expect(getCollector().getActiveBlockObserverCount()).toBe(1);

    wrapper.remove();
    await flushMutations();
    expect(getCollector().getActiveBlockObserverCount()).toBe(0);

    mountCaptionsRegion(createCaptionBlock('user2', 'Jane Doe', 'Second line'));
    await flushMutations();
    expect(getCollector().getActiveBlockObserverCount()).toBe(1);
  });

  it('rebinds a speaker block observer when Meet replaces the text node', async () => {
    const region = mountCaptionsRegion(createCaptionBlock('user1', 'John Doe', 'Hello'));

    await flushMutations();
    const block = region.querySelector('.nMcdL') as HTMLElement;
    const originalText = block.querySelector('.ygicle') as HTMLElement;
    const replacement = document.createElement('div');
    replacement.className = 'ygicle';
    replacement.textContent = 'Hello again';

    originalText.replaceWith(replacement);
    getCollector().scanSpeakerBlock(block);
    await flushMutations();

    replacement.textContent = 'Hello again there';
    await flushMutations();
    expect(getCollector().getActiveBlockObserverCount()).toBe(1);

    jest.advanceTimersByTime(TIMEOUTS.CAPTION_GRACE_MS + 100);
    expect((window as any).getTranscript()).toContain('John Doe : Hello again there');
  });

  it('reports meeting end only after the grace period', async () => {
    const leaveCall = mountLeaveCallControl();
    await flushMutations();
    // The end-detector observer coalesces mutations into one trailing-edge
    // evaluation, so advance the throttle window to register the active state.
    jest.advanceTimersByTime(TIMEOUTS.MEETING_END_OBSERVER_THROTTLE_MS);
    (chrome.runtime.sendMessage as jest.Mock).mockClear();

    leaveCall.remove();
    document.body.appendChild(document.createTextNode('You left the meeting Rejoin'));
    await flushMutations();
    // Let the throttled evaluation fire so the pending end is scheduled.
    jest.advanceTimersByTime(TIMEOUTS.MEETING_END_OBSERVER_THROTTLE_MS);

    jest.advanceTimersByTime(TIMEOUTS.MEETING_END_GRACE_MS - 1);
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'MEETING_ENDED' })
    );

    jest.advanceTimersByTime(1);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'MEETING_ENDED',
        reason: 'post-call state detected',
      })
    );
  });

  it('cancels a pending meeting-end report when call controls return', async () => {
    const leaveCall = mountLeaveCallControl();
    await flushMutations();
    jest.advanceTimersByTime(TIMEOUTS.MEETING_END_OBSERVER_THROTTLE_MS);
    (chrome.runtime.sendMessage as jest.Mock).mockClear();

    leaveCall.remove();
    await flushMutations();
    jest.advanceTimersByTime(TIMEOUTS.MEETING_END_OBSERVER_THROTTLE_MS);
    jest.advanceTimersByTime(TIMEOUTS.MEETING_END_GRACE_MS / 2);

    mountLeaveCallControl();
    await flushMutations();
    jest.advanceTimersByTime(TIMEOUTS.MEETING_END_OBSERVER_THROTTLE_MS);
    jest.advanceTimersByTime(TIMEOUTS.MEETING_END_GRACE_MS);

    expect(chrome.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'MEETING_ENDED' })
    );
  });
});
