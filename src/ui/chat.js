const preference = 'dsh-voice-agent.chat.enabled.v1';
const thinkingPreference = 'dsh-voice-agent.chat.show-thinking.v1';

function progressDetails(text, active) {
  const details = document.createElement('details');
  details.className = 'chat-progress';
  details.dataset.active = String(active);
  details.open = active;
  const summary = document.createElement('summary');
  summary.textContent = active ? '思考中…' : '思考过程';
  summary.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    if (!event.repeat) details.open = !details.open;
  });
  const content = document.createElement('div');
  content.className = 'chat-progress-text';
  content.textContent = text;
  details.append(summary, content);
  return details;
}

export function initChat(api, layout) {
  const wave = document.querySelector('#waveButton');
  const settings = document.querySelector('#settingsButton');
  const toggle = document.querySelector('#chatEnabled');
  const thinking = document.querySelector('#showThinking');
  const sheet = document.querySelector('#chatPanel');
  const options = document.querySelector('#settingsPanel');
  const log = document.querySelector('#chatLog');
  const input = document.querySelector('#chatInput');
  const form = document.querySelector('#chatForm');
  const send = document.querySelector('#chatSend');
  const hint = document.querySelector('#chatHint');
  const status = document.querySelector('#chatState');
  const normalHint = hint.textContent;
  let panel = '';
  let composing = false;
  let live = null;

  function clearLive() {
    live?.remove();
    live = null;
  }

  function updateProgress(message) {
    if (!thinking.checked || !message.active || !message.text) return clearLive();
    const atBottom = log.scrollHeight - log.clientHeight - log.scrollTop < 40;
    if (!live) {
      live = document.createElement('div');
      live.className = 'chat-message chat-progress-live';
      live.dataset.role = 'assistant';
      live.append(progressDetails('', true));
      log.append(live);
    }
    live.querySelector('.chat-progress-text').textContent = message.text ?? '';
    if (atBottom) log.scrollTop = log.scrollHeight;
  }

  function syncProgress() {
    thinking.disabled = !toggle.checked;
    const enabled = toggle.checked && thinking.checked;
    if (!enabled) {
      clearLive();
      for (const details of log.querySelectorAll('.chat-progress')) details.remove();
    }
    api?.setThinkingEnabled(enabled);
  }

  function updateButtons() {
    wave.disabled = !toggle.checked;
    wave.title = !toggle.checked ? '可在悬浮窗设置中开启聊天框' : panel === 'chat' ? '关闭聊天' : '打开聊天';
    wave.setAttribute('aria-label', wave.title);
    wave.setAttribute('aria-expanded', String(panel === 'chat'));
    settings.setAttribute('aria-expanded', String(panel === 'settings'));
    send.disabled = !toggle.checked || !input.value.trim();
  }

  function show(next) {
    if (next === 'chat' && !toggle.checked) return;
    panel = next;
    sheet.hidden = next !== 'chat';
    options.hidden = next !== 'settings';
    updateButtons();
    layout(panel);
    if (panel === 'chat') {
      api?.requestHistory();
      input.focus({ preventScroll: true });
      log.scrollTop = log.scrollHeight;
    } else if (panel === 'settings') {
      options.scrollTop = 0;
      options.querySelector('[role="tab"][aria-selected="true"]').focus({ preventScroll: true });
    }
  }

  function append(item, force = false) {
    if (!item?.text || !['user', 'assistant', 'notice'].includes(item.role)) return;
    const atBottom = log.scrollHeight - log.clientHeight - log.scrollTop < 40;
    const row = document.createElement('div');
    row.className = 'chat-message';
    row.dataset.role = item.role;
    const label = document.createElement('small');
    if (item.role === 'notice') {
      label.textContent = item.text;
      row.append(label);
    } else {
      const date = new Date(item.time);
      const time = Number.isFinite(date.getTime())
        ? date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }) : '';
      const who = item.role === 'user' ? '我' : item.source === 'report' ? '后台任务' : '助手';
      label.textContent = [who, item.source === 'voice' ? '语音' : '', time].filter(Boolean).join(' · ');
      const bubble = document.createElement('p');
      bubble.textContent = item.text;
      row.append(label);
      if (thinking.checked && item.role === 'assistant' && item.progress) {
        row.append(progressDetails(item.progress, false));
      }
      row.append(bubble);
    }
    log.append(row);
    if (log.childElementCount > 100) log.firstElementChild.remove();
    if (force || atBottom || item.source === 'text' && item.role === 'user') log.scrollTop = log.scrollHeight;
  }

  api?.onMessage((message) => {
    if (!toggle.checked) return;
    if (message.type === 'chat-history') {
      clearLive();
      log.replaceChildren();
      for (const item of message.items) append(item);
      log.scrollTop = log.scrollHeight;
    } else if (message.type === 'chat-progress') updateProgress(message);
    else if (message.type === 'chat-message') {
      if (message.item?.role === 'assistant' && message.item.source !== 'report') clearLive();
      append(message.item);
    } else if (message.type === 'chat-notice') {
      hint.textContent = message.text;
      if (!input.value) input.value = message.draft ?? '';
      else if (message.draft) append({ role: 'notice', text: '未发送 · ' + message.draft });
      updateButtons();
    }
  });

  try { toggle.checked = localStorage.getItem(preference) !== 'false'; } catch { /* default on */ }
  try { thinking.checked = localStorage.getItem(thinkingPreference) === 'true'; } catch { /* default off */ }
  api?.setChatEnabled(toggle.checked);
  syncProgress();
  thinking.addEventListener('change', () => {
    try { localStorage.setItem(thinkingPreference, String(thinking.checked)); } catch { /* session only */ }
    syncProgress();
  });
  toggle.addEventListener('change', () => {
    try { localStorage.setItem(preference, String(toggle.checked)); } catch { /* session only */ }
    api?.setChatEnabled(toggle.checked);
    syncProgress();
    if (!toggle.checked) {
      log.replaceChildren();
      input.value = '';
      hint.textContent = normalHint;
    }
    updateButtons();
  });
  wave.addEventListener('click', () => show(panel === 'chat' ? '' : 'chat'));
  settings.addEventListener('click', () => show(panel === 'settings' ? '' : 'settings'));
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !panel || composing || event.isComposing || event.keyCode === 229) return;
    const opener = panel === 'chat' ? wave : settings;
    show('');
    opener.focus({ preventScroll: true });
  });
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; });
  input.addEventListener('input', updateButtons);
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || composing || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat) form.requestSubmit();
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text || !toggle.checked || composing || panel !== 'chat') return;
    hint.textContent = normalHint;
    if (api) api.sendChat(text);
    else {
      append({ role: 'user', text, time: Date.now() }, true);
      append({ role: 'assistant', text: '预览模式，消息未发送到 DSH。', time: Date.now() }, true);
    }
    input.value = '';
    updateButtons();
    input.focus({ preventScroll: true });
  });
  updateButtons();
  return {
    close() { if (panel) show(''); },
    setStatus(label) { status.textContent = api ? label : '预览模式'; },
  };
}
