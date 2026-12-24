// Split display lines independently from synthesis. Keep Latin words and
// numeric expressions together when possible, and attach closing punctuation.
export function captionLines(text) {
  const lines = [];
  let row = '', width = 0;
  function flush() {
    if (row.trim()) lines.push(row.trim());
    row = '';
    width = 0;
  }
  const parts = text.match(/\r?\n|[^\S\r\n]+|[a-zA-Z0-9]+(?:[.'-][a-zA-Z0-9]+)*|[。！？；，、：.!?,;:…]+[”’」』）"»]*|./gu) ?? [];
  for (const part of parts) {
    if (/[\r\n]/.test(part)) { flush(); continue; }
    if (/^\s/u.test(part)) {
      if (row && !row.endsWith(' ')) { row += ' '; width += .35; }
      continue;
    }
    const closing = /^[。！？；，、：.!?,;:…”’」』）]/u.test(part);
    const size = /^[a-zA-Z0-9]/.test(part) ? part.length * .62 : 1;
    if (!closing && width + size > 16) flush();
    for (const char of part) {
      const units = char.codePointAt(0) < 128 ? .62 : 1;
      if (width + units > (closing ? 18 : 16)) flush();
      row += char;
      width += units;
    }
    if (/^[。！？；!?;…]/u.test(part) || (part === '.' && width > 2)
      || (width >= 6 && /^[，、：,:]/u.test(part))) flush();
  }
  flush();
  return lines;
}

function weight(line) {
  let units = 0;
  for (const token of line.match(/[a-zA-Z]+|\d|./gu) ?? []) {
    if (/^[a-zA-Z]/.test(token)) units += Math.max(1.4, token.length * .35);
    else if (/[，、；。：！？,;:.!?]/u.test(token)) units += .85;
    else if (!/\s/u.test(token)) units++;
  }
  return Math.max(1, units);
}

// All offsets are Web Audio times or seconds of PCM. Gaps in the delivery
// stream must never count towards speech time.
export class CaptionTimeline {
  #runs = [];
  #segments = [];
  #duration = 0;
  #segment = 0;
  #line = 0;

  append(start, end, caption) {
    const last = this.#runs.at(-1);
    if (last && last.end === start) last.end = end;
    else this.#runs.push({ start, end, offset: this.#duration });
    if (typeof caption?.text === 'string' && caption.text.trim()) {
      this.finish();
      const lines = captionLines(caption.text);
      const weights = lines.map(weight);
      let total = 0;
      const offsets = weights.map(value => { const previous = total; total += value; return previous; });
      const speed = caption.speed > 0 ? caption.speed : 1;
      this.#segments.push({
        lines, offsets, start: this.#duration, total,
        duration: caption.duration > 0 ? caption.duration : total / (5 * speed),
        index: (this.#segments.at(-1)?.index ?? 0) + (this.#segments.at(-1)?.lines.length ?? 0),
      });
    }
    this.#duration += end - start;
  }

  finish() {
    const current = this.#segments.at(-1);
    if (current) current.duration = this.#duration - current.start;
  }

  frame(now) {
    if (!this.#segments.length || now < this.#runs[0].start) return null;
    while (this.#runs.length > 1 && now >= this.#runs[1].start) this.#runs.shift();
    const run = this.#runs[0];
    // At a buffer underrun, hold the last audible sample. The next
    // segment starts at the same PCM offset but later on the audio clock.
    const elapsed = run.offset + (Math.min(now, run.end - 1e-6) - run.start);
    while (this.#segments[this.#segment + 1]?.start <= elapsed) {
      this.#segment++;
      this.#line = 0;
    }
    const part = this.#segments[this.#segment];
    const units = (elapsed - part.start) * part.total / part.duration;
    // Once duration is known the estimate converges. Never jump backwards.
    while (part.offsets[this.#line + 1] <= units) this.#line++;
    const index = part.index + this.#line;
    return {
      index,
      previous: part.lines[this.#line - 1] ?? this.#segments[this.#segment - 1]?.lines.at(-1) ?? '',
      current: part.lines[this.#line],
      next: part.lines[this.#line + 1] ?? this.#segments[this.#segment + 1]?.lines[0] ?? '',
    };
  }
}

export function createCaptions(api) {
  let style = { size: 28 };
  let enabled = false;
  let editing = false;
  let stream;
  let timer;
  let displayed;
  const sample = { index: 0, previous: '你好，我在呢。', current: '拖动字幕，调整位置', next: '放好后点击「完成」' };
  function refresh(force = false) {
    if (!api) return;
    const live = enabled && stream && stream.timeline.frame(stream.context.currentTime);
    const frame = live || (editing ? sample : null);
    if (!frame) {
      if (displayed) api.showCaptions(null);
      displayed = undefined;
      return;
    }
    if (!force && displayed?.index === frame.index && displayed.current === frame.current &&
        displayed.previous === frame.previous && displayed.next === frame.next) return;
    displayed = frame;
    api.showCaptions({ ...frame, ...style, editing });
  }
  function sync() {
    if (!stream || !enabled) {
      clearInterval(timer);
      timer = undefined;
    } else if (api && timer === undefined) {
      timer = setInterval(refresh, 40);
    }
    refresh(true);
  }
  return {
    configure(on, fontSize, appearance = {}, adjusting = false) {
      enabled = on;
      style = { ...appearance, size: fontSize };
      editing = adjusting;
      sync();
    },
    append(context, startTime, endTime, caption) {
      stream ??= { context, timeline: new CaptionTimeline() };
      stream.timeline.append(startTime, endTime, caption);
      if (enabled && timer === undefined) sync();
    },
    finish() { stream?.timeline.finish(); },
    stop() { stream = undefined; sync(); },
  };
}
