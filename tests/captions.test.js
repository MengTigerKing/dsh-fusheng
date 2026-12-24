import test from 'node:test';
import assert from 'node:assert/strict';
import { captionLines, CaptionTimeline, createCaptions } from '../src/ui/captions.js';

test('line breaks preserve decimal numbers, quotes and unpunctuated Chinese text', () => {
  assert.deepEqual(captionLines('“水温是 23.5 度。”\n明天呢？'), ['“水温是 23.5 度。”', '明天呢？']);
  const long = '一'.repeat(82) + '。';
  const lines = captionLines(long);
  assert.equal(lines.join(''), long);
  assert.ok(lines.length > 3 && lines.every(line => line.length <= 18));
});

test('captions sync to scheduled audio, excluding underruns and correcting at segment boundaries', () => {
  const timeline = new CaptionTimeline();
  timeline.append(.25, .75, { text: '一。二。' });
  timeline.append(2, 3.5);
  timeline.append(3.5, 4, { text: '三。' });
  timeline.finish();
  assert.equal(timeline.frame(.2), null);
  assert.equal(timeline.frame(.3).current, '一。');
  assert.equal(timeline.frame(1.9).current, '一。');
  assert.deepEqual(timeline.frame(2.6), { index: 1, current: '二。', previous: '一。', next: '三。' });
  assert.deepEqual(timeline.frame(3.6), { index: 2, current: '三。', previous: '二。', next: '' });
});

test('an underrun exactly between segments holds the previous line until playback resumes', () => {
  const timeline = new CaptionTimeline();
  timeline.append(.1, 1.1, { text: '第一段。' });
  timeline.append(2, 3, { text: '第二段。' });
  timeline.finish();
  assert.equal(timeline.frame(1.7).current, '第一段。');
  assert.equal(timeline.frame(2).current, '第二段。');
});

test('changing size or toggling captions during playback follows the current clock and stop clears stale cues', () => {
  const frames = [];
  const clock = { currentTime: 0 };
  const controls = createCaptions({ showCaptions(frame) { frames.push(frame); } });
  try {
    controls.append(clock, 0, 4, { text: '你好。再见。' });
    controls.finish();
    assert.equal(frames.length, 0);
    controls.configure(true, 28);
    assert.equal(frames.at(-1).current, '你好。');
    clock.currentTime = 3;
    controls.configure(true, 48);
    assert.equal(frames.at(-1).current, '再见。');
    assert.equal(frames.at(-1).size, 48);
    controls.configure(false, 48);
    assert.equal(frames.at(-1), null);
    controls.configure(true, 16);
    assert.equal(frames.at(-1).current, '再见。');
    controls.stop();
    assert.equal(frames.at(-1), null);
    controls.append(clock, 2.5, 5, { text: '换一句。' });
    assert.equal(frames.at(-1).current, '换一句。');
  } finally { controls.stop(); }
});

test('position controls work without playback and release the desktop when finished', () => {
  const frames = [];
  const controls = createCaptions({ showCaptions: frame => frames.push(frame) });
  controls.configure(false, 28, { opacity: 0 }, true);
  assert.equal(frames.at(-1).editing, true);
  assert.equal(frames.at(-1).opacity, 0);
  assert.ok(frames.at(-1).current);
  controls.configure(false, 28);
  assert.equal(frames.at(-1), null);
});

test('live style and edit changes take effect without waiting for the next spoken line', () => {
  const frames = [];
  const controls = createCaptions({ showCaptions: frame => frames.push(frame) });
  try {
    controls.configure(true, 28, { currentColor: '#ffffff' });
    controls.append({ currentTime: 1 }, 0, 4, { text: '你好。' });
    controls.configure(true, 28, { currentColor: '#112233', opacity: 0 }, true);
    assert.equal(frames.at(-1).current, '你好。');
    assert.equal(frames.at(-1).currentColor, '#112233');
    assert.equal(frames.at(-1).opacity, 0);
    assert.equal(frames.at(-1).editing, true);
    controls.stop();
    assert.ok(frames.at(-1).current && frames.at(-1).current !== '你好。');
    controls.configure(true, 28);
    assert.equal(frames.at(-1), null);
  } finally { controls.stop(); }
});
