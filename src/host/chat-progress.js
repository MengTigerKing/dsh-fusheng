// The caller selects the foreground session and owns one instance per turn.
// Use only DSH's visible message blocks. Never serialize entire events,
// tool names, arguments, results, provider metadata or exception messages.
const LIMIT = 8000;

function visible(value) {
  return value && typeof value === 'object' &&
    !value.hidden && !value.private && !value.internal && !value.redacted &&
    !value.isPrivate && !value.isInternal && !value.isHidden && !value.interrupted &&
    value.visible !== false && value.public !== false && value.isVisible !== false &&
    (value.visibility == null || ['user', 'public', 'visible'].includes(value.visibility));
}

function displayText(block) {
  if (!visible(block) || typeof block.text !== 'string') return '';
  if (!['thinking', 'reasoning', 'reasoning-delta'].includes(block.type)) return '';
  if (/^\s*\[?(?:private|internal|hidden|redacted)(?:\s|:|\]|$)/i.test(block.text)) return '';
  return block.text.slice(0, LIMIT);
}

export class ChatProgress {
  #steps = new Map();
  #started = 0;
  #completed = 0;
  #failed = 0;
  #text = '';

  get text() { return this.#text; }

  observe(event) {
    const data = event?.data;
    if (!visible(event) || !visible(data)) return false;
    const step = Number.isSafeInteger(data.step) ? data.step : 0;
    if (event.type === 'assistant/chunk') {
      const chunk = data.chunk;
      if (!visible(chunk)) return false;
      const delta = chunk.type === 'reasoning-delta';
      if (!delta && chunk.type !== 'block-end') return false;
      const index = Number.isSafeInteger(chunk.index) ? chunk.index : 0;
      const blocks = this.#steps.get(step) ?? new Map();
      const text = displayText(delta ? chunk : chunk.block);
      if (delta && text) {
        blocks.set(index, ((blocks.get(index) ?? '') + text).slice(0, LIMIT));
      } else if (!delta && text) blocks.set(index, text);
      else if (!delta && blocks.has(index)) blocks.delete(index);
      else return false;
      if (blocks.size > 32) blocks.delete(blocks.keys().next().value);
      this.#steps.set(step, blocks);
    } else if (event.type === 'assistant/message') {
      const message = data.message;
      if (!visible(message) || (message.role && message.role !== 'assistant')) return false;
      const content = message.content;
      if (!Array.isArray(content) && typeof content !== 'string') return false;
      // Replace transient chunks with the settled visible parts for this step.
      const blocks = new Map();
      if (Array.isArray(content)) {
        for (const [index, block] of content.entries()) {
          const text = displayText(block);
          if (text && block.type !== 'reasoning-delta') blocks.set(index, text);
          if (blocks.size >= 32) break;
        }
      }
      this.#steps.set(step, blocks);
    } else if (event.type === 'tool/call') {
      this.#started++;
    } else if (event.type === 'tool/result') {
      this.#completed++;
      if (data.error || data.isError || data.message?.isError) this.#failed++;
    } else return false;

    if (this.#steps.size > 16) this.#steps.delete(this.#steps.keys().next().value);
    const lines = [];
    const count = Math.max(this.#started, this.#completed);
    if (count) {
      const status = this.#failed ? '，其中 ' + this.#failed + ' 项失败' : '';
      lines.push('工具执行进度 ' + this.#completed + '/' + count + status);
    }
    let length = lines[0]?.length ?? 0;
    for (const blocks of [...this.#steps.values()].reverse()) {
      for (const part of [...blocks.values()].reverse()) {
        const trimmed = part.trim();
        if (trimmed) {
          lines.unshift(trimmed);
          length += trimmed.length + 2;
        }
        if (length >= LIMIT + 2) break;
      }
      if (length >= LIMIT + 2) break;
    }
    const value = lines.join('\n\n');
    const next = value.length > LIMIT ? '…' + value.slice(1 - LIMIT) : value;
    if (this.#text === next) return false;
    this.#text = next;
    return true;
  }
}
