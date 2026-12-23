import { DEFAULT_PHRASES, PHRASE_LABELS, parsePhraseSettings } from '../shared/phrase-settings.js';

export function initPhraseEditor(api, onChange) {
  const form = document.querySelector('#phraseForm');
  const save = document.querySelector('#phraseSave');
  const reset = document.querySelector('#phraseReset');
  const feedback = document.querySelector('#phraseFeedback');
  const fields = Object.keys(PHRASE_LABELS).map(key => form.elements.namedItem(key));
  let defaults = DEFAULT_PHRASES;
  let dirty = false;
  let busy = false;

  function report(message, error = false) {
    feedback.textContent = message;
    feedback.dataset.error = String(error);
  }

  function fill(phrases) {
    for (const field of fields) field.value = phrases[field.name].join('，');
  }

  function updateButtons() {
    save.disabled = busy || !dirty;
    reset.disabled = busy;
    for (const field of fields) field.readOnly = busy;
  }

  function receive(message) {
    if (message.type !== 'phrase-settings') return;
    defaults = message.defaults ?? defaults;
    if (!dirty || (busy && message.status && !message.error)) {
      fill(message.phrases);
      dirty = false;
    }
    onChange(message.phrases);
    if (!busy || message.status) {
      busy = false;
      report(message.status || '', message.error);
      updateButtons();
    }
  }

  form.addEventListener('input', () => {
    dirty = true;
    updateButtons();
    report('修改后请保存');
  });
  reset.addEventListener('click', () => {
    fill(defaults);
    dirty = true;
    updateButtons();
    report('点击保存以恢复默认');
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!dirty || busy) return;
    const input = Object.fromEntries(fields.map(field => [field.name, field.value]));
    try {
      const parsed = parsePhraseSettings(input);
      busy = true;
      updateButtons();
      report('正在更新…');
      if (api) api.savePhrases(input);
      else receive({ type: 'phrase-settings', phrases: parsed, status: '仅本页预览' });
    } catch (error) {
      busy = false;
      updateButtons();
      report(error.message, true);
    }
  });
  fill(defaults);
  api?.onMessage(receive);
  api?.requestPhrases();
}
