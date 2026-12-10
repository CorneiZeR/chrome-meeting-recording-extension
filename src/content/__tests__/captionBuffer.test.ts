import { CaptionBuffer, normalizeCaptionText } from '../captionBuffer';
import { TIMEOUTS } from '../../shared/timeouts';

/**
 * Meet appends a speaker's whole turn to one caption node, so these feed the
 * buffer the way the DOM does: each reading is the turn from its beginning,
 * not just the words added since the last one.
 */
describe('CaptionBuffer', () => {
  let buffer: CaptionBuffer;

  beforeEach(() => {
    jest.useFakeTimers();
    buffer = new CaptionBuffer();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function commitGrace() {
    jest.advanceTimersByTime(TIMEOUTS.CAPTION_GRACE_MS + 100);
  }

  it('normalizes case, punctuation and spacing for comparison', () => {
    expect(normalizeCaptionText('  Hello,   World!  ')).toBe('hello world');
  });

  it('does not repeat a committed turn when the speaker keeps talking', () => {
    buffer.handleCaption('speaker', 'Вы', '1 2 3 4 5 тест');
    commitGrace();
    buffer.handleCaption('speaker', 'Вы', '1 2 3 4 5 тест проверка субтитров и записи');
    commitGrace();

    expect(buffer.getTranscriptCues().map((cue) => cue.text)).toEqual([
      '1 2 3 4 5 тест',
      'проверка субтитров и записи',
    ]);
  });

  it('keeps cutting the committed half off every refinement within a turn', () => {
    buffer.handleCaption('speaker', 'Вы', 'раз два');
    commitGrace();
    buffer.handleCaption('speaker', 'Вы', 'раз два три');
    buffer.handleCaption('speaker', 'Вы', 'раз два три четыре');
    commitGrace();

    expect(buffer.getTranscriptCues().map((cue) => cue.text)).toEqual(['раз два', 'три четыре']);
  });

  it('recognizes a continuation after Meet repunctuates what it already said', () => {
    buffer.handleCaption('speaker', 'Вы', 'привет как дела');
    commitGrace();
    // Same words, now with punctuation and capitals the engine settled on.
    buffer.handleCaption('speaker', 'Вы', 'Привет, как дела? Всё хорошо');
    commitGrace();

    expect(buffer.getTranscriptCues().map((cue) => cue.text)).toEqual([
      'привет как дела',
      'Всё хорошо',
    ]);
  });

  it('accumulates across several commits, not just the last cue', () => {
    buffer.handleCaption('speaker', 'Вы', 'один');
    commitGrace();
    buffer.handleCaption('speaker', 'Вы', 'один два');
    commitGrace();
    buffer.handleCaption('speaker', 'Вы', 'один два три');
    commitGrace();

    expect(buffer.getTranscriptCues().map((cue) => cue.text)).toEqual(['один', 'два', 'три']);
  });

  it('commits nothing when a reading adds no words to the turn', () => {
    buffer.handleCaption('speaker', 'Вы', 'одно и то же');
    commitGrace();
    expect(buffer.handleCaption('speaker', 'Вы', 'Одно и то же!')).toBe(false);
    commitGrace();

    expect(buffer.getTranscriptCues()).toHaveLength(1);
  });

  it('keeps a fresh turn whole when it does not continue the last one', () => {
    buffer.handleCaption('speaker', 'Вы', 'первая реплика');
    commitGrace();
    buffer.handleCaption('speaker', 'Вы', 'совсем другая реплика');
    commitGrace();

    expect(buffer.getTranscriptCues().map((cue) => cue.text)).toEqual([
      'первая реплика',
      'совсем другая реплика',
    ]);
  });

  it('tracks speakers independently', () => {
    buffer.handleCaption('a', 'Аня', 'привет');
    buffer.handleCaption('b', 'Боря', 'привет');
    commitGrace();
    buffer.handleCaption('a', 'Аня', 'привет всем');
    commitGrace();

    expect(buffer.getTranscriptCues().map((cue) => `${cue.speakerName}: ${cue.text}`)).toEqual([
      'Аня: привет',
      'Боря: привет',
      'Аня: всем',
    ]);
  });

  it('forgets committed turns on reset', () => {
    buffer.handleCaption('speaker', 'Вы', 'раз два');
    commitGrace();
    buffer.reset();
    buffer.handleCaption('speaker', 'Вы', 'раз два три');
    commitGrace();

    expect(buffer.getTranscriptCues().map((cue) => cue.text)).toEqual(['раз два три']);
  });
});
