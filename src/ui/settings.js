import { ZONOS_VOICE_LABELS, ZONOS_VOICES } from '../shared/zonos-voices.js';
import { ZONOS_DEVICES } from '../shared/zonos-device.js';
import { QWEN_KEY_ERRORS } from '../shared/qwen-key-errors.js';

// Keep the previous upload when switching to a built-in avatar.
const AVATAR_STORAGE_KEY = 'dsh-voice-agent.avatar.v1';
const SELECTION_KEY = 'dsh-voice-agent.avatar-choice.v1';
const REPLIES_KEY = 'dsh-voice-agent.voice-replies.v1';
const PROVIDER_KEY = 'dsh-voice-agent.tts-provider.v1';
const ZONOS_VOICE_KEY = 'dsh-voice-agent.zonos3.voice.v1';
const ZONOS_DEVICE_KEY = 'dsh-voice-agent.zonos3.device.v1';
const speedKey = provider => 'dsh-voice-agent.tts-speed.' + provider + '.v1';
const hoverHint = '鼠标移入悬浮窗时播放';
const presetNames = { portrait: ['窗边', '夜景', '眨眼', '端茶'], chibi: ['挥手', '比心', '干饭', '拍手'] };

let stored = {};
const preference = key => /^dsh-voice-agent\.(captions\.|zonos3\.|tts-speed\.|tts-provider\.|voice-replies\.|reasoning-effort\.)/.test(key);
function read(key) {
  if (Object.hasOwn(stored, key)) return stored[key];
  try { return localStorage.getItem(key); } catch { return null; }
}

function save(key, value) {
  if (preference(key)) {
    stored[key] = value;
    window.voiceAgentOverlay?.savePreference?.(key, value);
  }
  try {
    localStorage.setItem(key, value);
  } catch {
    document.querySelector('#themeNote').textContent = '更改仅本次有效';
  }
}

function initConversation(api) {
  const fontKey = 'dsh-voice-agent.chat.font-size.v1';
  const effortKey = 'dsh-voice-agent.reasoning-effort.v1';
  const slider = document.querySelector('#chatFontSize');
  const value = document.querySelector('#chatFontValue');
  const saved = Number(read(fontKey));
  if (Number.isInteger(saved) && saved >= Number(slider.min) && saved <= Number(slider.max)) {
    slider.value = String(saved);
  }
  function renderFont() {
    document.documentElement.style.setProperty('--chat-font-size', slider.value + 'px');
    value.value = slider.value + ' px';
    slider.setAttribute('aria-valuetext', slider.value + ' 像素');
  }
  renderFont();
  slider.addEventListener('input', renderFont);
  slider.addEventListener('change', () => save(fontKey, slider.value));
  document.querySelector('#resetChatFont').addEventListener('click', () => {
    slider.value = slider.defaultValue;
    renderFont();
    save(fontKey, slider.value);
  });

  const radios = [...document.querySelectorAll('#reasoningEffort input')];
  const previous = read(effortKey);
  const hint = document.querySelector('#effortHint');
  function choose(radio) {
    radio.checked = true;
    hint.textContent = {
      off: '简单问题先说结论，尽快回复。优先关闭思考，模型不支持时尝试 low。',
      low: '适合快速问答和简单指令。从下一条消息或新后台任务生效。',
      high: '适合日常分析与多步任务。从下一条消息或新后台任务生效。',
      max: '适合复杂任务，可能耗时更长、消耗更多令牌。从下一条消息或新后台任务生效。',
    }[radio.value];
    api?.setReasoningEffort(radio.value);
  }
  choose(radios.find(radio => radio.value === previous) ?? radios.find(radio => radio.defaultChecked));
  for (const radio of radios) radio.addEventListener('change', () => {
    if (!radio.checked) return;
    choose(radio);
    save(effortKey, radio.value);
  });
}

function initCaptionSettings(api, captions) {
  const enabledKey = 'dsh-voice-agent.captions.enabled.v1';
  const toggle = document.querySelector('#captionsEnabled');
  const preview = document.querySelector('.caption-preview');
  const move = document.querySelector('#moveCaptions');
  const resetPosition = document.querySelector('#resetCaptionPosition');
  const controls = {
    size: document.querySelector('#captionSize'),
    opacity: document.querySelector('#captionOpacity'),
    currentColor: document.querySelector('#captionCurrent'),
    sideColor: document.querySelector('#captionSide'),
    backgroundColor: document.querySelector('#captionBackground'),
  };
  const key = name => 'dsh-voice-agent.captions.' + name + '.v1';
  let editing = false;
  toggle.checked = read(enabledKey) === 'true';
  function update() {
    const { size, opacity, currentColor, sideColor, backgroundColor } = controls;
    const style = {
      currentColor: currentColor.value, sideColor: sideColor.value,
      backgroundColor: backgroundColor.value, opacity: opacity.valueAsNumber,
    };
    document.querySelector('#captionValue').value = size.value + ' px';
    document.querySelector('#captionOpacityValue').value = opacity.value + '%';
    size.setAttribute('aria-valuetext', size.value + ' 像素');
    opacity.setAttribute('aria-valuetext', opacity.value + '%');
    preview.style.setProperty('--caption-size', size.value + 'px');
    preview.style.setProperty('--side-color', style.sideColor);
    preview.style.color = style.currentColor;
    preview.style.backgroundColor = style.backgroundColor + Math.round(style.opacity * 255 / 100).toString(16).padStart(2, '0');
    move.textContent = editing ? '完成' : '调整位置';
    move.setAttribute('aria-pressed', String(editing));
    captions.configure(toggle.checked, size.valueAsNumber, style, editing);
  }
  for (const [name, input] of Object.entries(controls)) {
    const saved = read(key(name));
    if (saved !== null && (input.type === 'color' ? /^#[0-9a-f]{6}$/i.test(saved)
      : /^\d+$/.test(saved) && +saved >= +input.min && +saved <= +input.max)) input.value = saved;
    input.addEventListener('input', update);
    input.addEventListener('change', () => save(key(name), input.value));
  }
  toggle.addEventListener('change', () => {
    if (!toggle.checked) editing = false;
    save(enabledKey, String(toggle.checked));
    update();
  });
  document.querySelector('#resetCaptionStyle').addEventListener('click', () => {
    for (const [name, input] of Object.entries(controls)) {
      input.value = input.defaultValue;
      save(key(name), input.value);
    }
    update();
  });
  move.disabled = resetPosition.disabled = !api;
  move.addEventListener('click', () => { editing = !editing; update(); });
  resetPosition.addEventListener('click', () => api?.resetCaptionPosition());
  function finish() {
    if (!editing) return;
    editing = false;
    update();
  }
  api?.onCaptionDone?.(finish);
  const panels = [document.querySelector('#settingsPanel'), document.querySelector('#captionsPanel')];
  const observer = new MutationObserver(() => {
    if (panels.some(panel => panel.hidden)) finish();
  });
  for (const panel of panels) observer.observe(panel, { attributes: true, attributeFilter: ['hidden'] });
  update();
}

function initTabs() {
  const tabs = [...document.querySelectorAll('.settings-tabs [role="tab"]')];
  function select(active) {
    for (const tab of tabs) {
      tab.setAttribute('aria-selected', String(tab === active));
      tab.tabIndex = tab === active ? 0 : -1;
      document.getElementById(tab.getAttribute('aria-controls')).hidden = tab !== active;
    }
    active.focus({ preventScroll: true });
  }
  for (const tab of tabs) {
    tab.addEventListener('click', () => select(tab));
    tab.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      if (event.key === 'Home') select(tabs[0]);
      else if (event.key === 'End') select(tabs.at(-1));
      else select(tabs[(tabs.indexOf(tab) + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length]);
    });
  }
}

// Freeze presets and animated uploads on their first frame in memory.
async function avatarFrames(url) {
  const source = new Image();
  source.src = url;
  await source.decode();
  const size = Math.min(source.naturalWidth, source.naturalHeight);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = Math.min(size, 240);
  canvas.getContext('2d').drawImage(source, (source.naturalWidth - size) / 2,
    (source.naturalHeight - size) / 2, size, size, 0, 0, canvas.width, canvas.height);
  return { still: canvas.toDataURL(), motion: url };
}

function initAvatars(api, { bar, avatarFrame, avatarImage, avatarPicker }) {
  const note = document.querySelector('#avatarNote');
  const custom = document.querySelector('#customAvatar');
  const original = document.querySelector('#defaultAvatar');
  const choices = new Map([['default', { button: original }]]);
  let active = 'default';
  let revision = 0;
  let inside = bar.matches(':hover');

  function render() {
    const play = inside && !document.hidden;
    bar.classList.toggle('avatar-playing', play);
    const choice = choices.get(active);
    const url = play ? choice.motion : choice.still;
    if (!url) {
      avatarImage.hidden = true;
      avatarImage.removeAttribute('src');
    } else if (avatarImage.getAttribute('src') !== url) {
      avatarImage.src = url;
    }
  }
  function select(id, persist = true) {
    active = id;
    for (const [key, choice] of choices) choice.button.setAttribute('aria-pressed', String(id === key));
    note.textContent = hoverHint;
    if (persist) {
      revision++;
      save(SELECTION_KEY, id);
    }
    render();
  }
  avatarImage.addEventListener('load', () => { avatarImage.hidden = false; });
  avatarImage.addEventListener('error', () => { avatarImage.hidden = true; });
  // The interactive children of the bar include both sheets. The rest of
  // the transparent Electron window never starts animation.
  bar.addEventListener('pointerenter', () => { inside = true; render(); });
  bar.addEventListener('pointerleave', () => { inside = false; render(); });
  document.addEventListener('visibilitychange', () => { inside = bar.matches(':hover'); render(); });

  original.addEventListener('click', () => select('default'));
  custom.addEventListener('click', () => select('custom'));
  document.querySelector('#uploadAvatar').addEventListener('click', () => avatarPicker.click());
  function report(message) {
    note.textContent = message;
    avatarFrame.title = message;
  }
  function registerCustom(images) {
    choices.set('custom', { ...images, button: custom });
    custom.hidden = false;
    custom.setAttribute('aria-pressed', String(active === 'custom'));
  }
  const saved = read(AVATAR_STORAGE_KEY);
  const selection = read(SELECTION_KEY) ?? (saved ? 'custom' : 'default');
  select('default', false);

  function addPreset(group, id, name) {
    const label = group.getAttribute('aria-label') + ' · ' + name;
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.avatar = id;
    button.textContent = name;
    button.title = '下载并使用' + label;
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-pressed', 'false');
    group.append(button);
    if (!api?.avatarPreset) {
      button.disabled = true;
      button.title = '请在桌面悬浮窗中下载';
      button.setAttribute('aria-label', label);
      return;
    }

    async function load(download) {
      const result = await api.avatarPreset(id, download);
      if (!result?.url) return result?.error || 'missing';
      const images = await avatarFrames(result.url);
      if (choices.has(id)) return;
      const image = new Image();
      image.alt = '';
      image.draggable = false;
      image.src = images.still;
      button.replaceChildren(image);
      button.title = label;
      button.setAttribute('aria-label', label);
      button.addEventListener('pointerenter', () => { image.src = images.motion; });
      button.addEventListener('pointerleave', () => { image.src = images.still; });
      choices.set(id, { button, ...images });
    }

    // Restore thumbnails offline. Only a click may contact the gallery.
    const cached = load(false).catch(() => 'missing');
    cached.then(error => {
      if (selection !== id || revision !== 0) return;
      if (error) note.textContent = label + '未缓存，点击可重新下载';
      else select(id, false);
    });
    button.addEventListener('click', async () => {
      if (choices.has(id)) return select(id);
      if (button.hasAttribute('aria-busy')) return;
      const current = ++revision;
      button.setAttribute('aria-busy', 'true');
      note.textContent = '正在下载' + label + '…';
      try {
        const error = (await cached) && await load(true);
        if (current !== revision) return;
        if (!error) select(id);
        else if (error === 'storage') note.textContent = '无法保存头像，请检查本机存储空间';
        else if (error === 'integrity') note.textContent = '头像校验失败，请选择其他图片';
        else note.textContent = '头像下载失败，请检查网络后点击重试';
      } catch {
        if (current === revision) note.textContent = '无法读取头像，请点击重试';
      } finally {
        button.removeAttribute('aria-busy');
      }
    });
  }
  for (const group of document.querySelectorAll('#avatarOptions [data-style]')) {
    const style = group.dataset.style;
    presetNames[style].forEach((name, i) => addPreset(group, style + '-' + (i + 1), name));
  }
  if (!api?.avatarPreset) document.querySelector('#avatarSource').textContent = '请在桌面悬浮窗中下载预设头像';

  if (/^data:image\/(gif|png|jpeg|webp);base64,/i.test(saved)) {
    avatarFrames(saved).then(images => {
      if (choices.has('custom')) return;
      registerCustom(images);
      if (selection === 'custom' && revision === 0) select('custom', false);
    }).catch(() => report('上次的头像无法读取'));
  }
  avatarPicker.addEventListener('change', async () => {
    const file = avatarPicker.files?.[0];
    avatarPicker.value = '';
    if (!file) return;
    if (!/^image\/(?:gif|png|jpeg|webp)$/.test(file.type)) return report('请使用 GIF、PNG、JPG 或 WebP');
    if (file.size > 3 * 1024 * 1024) return report('请使用 3 MB 以内的图片');
    const current = ++revision;
    try {
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const images = await avatarFrames(data);
      if (current !== revision) return;
      registerCustom(images);
      save(AVATAR_STORAGE_KEY, data);
      select('custom');
    } catch {
      report('无法读取图片，请重新选择');
    }
  });
}

export function initSettings(api, elements) {
  stored = { ...api?.preferences?.() };
  initTabs();
  initCaptionSettings(api, elements.captions);
  initConversation(api);
  initAvatars(api, elements);
  const replies = document.querySelector('#voiceRepliesEnabled');
  const providers = document.querySelectorAll('#ttsProvider input');
  const status = document.querySelector('#ttsStatus');
  const download = document.querySelector('#modelDownload');
  const action = document.querySelector('#modelAction');
  const info = document.querySelector('#modelInfo');
  const progress = document.querySelector('#modelProgress');
  const local = document.querySelector('#ttsLocal');
  const saved = read(PROVIDER_KEY);
  const qwen = document.querySelector('#qwenOptions');
  const input = document.querySelector('#qwenKey');
  const saveKey = document.querySelector('#qwenSave');
  const clearKey = document.querySelector('#qwenClear');
  const voice = document.querySelector('#qwenVoice');
  const zonosOptions = document.querySelector('#zonosOptions');
  const zonosVoice = document.querySelector('#zonosVoice');
  for (const id of ZONOS_VOICES) zonosVoice.add(new Option(ZONOS_VOICE_LABELS[id], id));
  const savedVoice = read(ZONOS_VOICE_KEY);
  zonosVoice.value = ZONOS_VOICES.includes(savedVoice) ? savedVoice : ZONOS_VOICES[0];
  const zonosDevice = document.querySelector('#zonosDevice');
  const savedDevice = read(ZONOS_DEVICE_KEY);
  zonosDevice.value = ZONOS_DEVICES.includes(savedDevice) ? savedDevice : 'auto';
  const zonosDownload = document.querySelector('#zonosDownload');
  const zonosInfo = document.querySelector('#zonosInfo');
  const zonosProgress = document.querySelector('#zonosProgress');
  const zonosAction = document.querySelector('#zonosAction');
  let zonosState = '';
  let zonosStatus;
  const options = document.querySelector('#ttsOptions');
  const speed = document.querySelector('#ttsSpeed');
  const speedValue = document.querySelector('#ttsSpeedValue');
  const speeds = { official: 1, local: 1, qwen: 1, zonos3: 1 };
  for (const id of ['local', 'qwen', 'zonos3']) {
    const value = Number(read(speedKey(id)));
    if (value >= Number(speed.min) && value <= Number(speed.max)) speeds[id] = value;
  }
  const preview = document.querySelector('#ttsPreview');
  let officialReady = false;
  let configured = false;
  let keyProblem = '';
  let testing = false;
  let updating = false;
  // Older builds may have saved a retired offline provider. Keep those replies local.
  let provider = Object.hasOwn(speeds, saved) ? saved : saved ? 'local' : 'official';
  let firstCheck = !saved;
  let modelState = '';
  const errors = {
    invalid: '格式不正确，请粘贴完整的 sk- 或 sk-ws- 密钥，密钥中间不能有空格或换行',
    ...QWEN_KEY_ERRORS,
    voice: '该音色暂不可用，请重新选择',
    ZONOS3_CHECKING: '正在检查本地 ZONOS3…',
    ZONOS3_GPU: 'GPU 不可用，请切换到 CPU 或自动模式。',
    ZONOS3_CPU: 'CPU 模式启动失败，请检查模型或切换到自动模式。',
    ZONOS3_EXTERNAL: '下载本地模型后可手动选择设备。使用外部服务请选自动。',
    ZONOS3_MODEL: '请先下载 ZONOS3 模型。',
    ZONOS3_RUNTIME: 'ZONOS3 运行文件不可用，请重新安装插件。',
    ZONOS3_DOWNLOAD_DISK: '磁盘空间不足，请清理后重试。',
    ZONOS3_DOWNLOAD_TARGET: '模型目录已存在，请备份并移走不完整的模型后重试。',
    ZONOS3_DOWNLOAD_INTEGRITY: '模型文件校验失败，请重新下载。',
    ZONOS3_OFFLINE: '请检查本地 ZONOS3 语音包或本机服务。当前仅显示文字。',
    ZONOS3_PACKAGE: 'ZONOS3 语音包校验失败，请重新安装。',
    ZONOS3_VOICE: '缺少预设音色，请安装完整的 ZONOS3 语音包。',
    ZONOS3_FAILED: '本地 ZONOS3 合成失败，请检查服务后重试。当前仅显示文字。',
    ZONOS3_TEMPO: '本地 ZONOS3 音频处理失败，请检查 SoX 是否可用。',
    ZONOS3_TIMEOUT: '本地 ZONOS3 合成超时，请稍后重试。当前仅显示文字。',
    QWEN_AUTH: '鉴权失败，请检查北京地域的 API Key 和模型权限',
    QWEN_RATE: '千问额度不足或请求过于频繁，请检查百炼用量',
    QWEN_TIMEOUT: '千问响应超时，请稍后重试',
    QWEN_NETWORK: '连接千问失败，请检查网络',
    QWEN_FAILED: '合成失败，请检查千问模型权限或更换音色',
    BUSY: '请在待唤醒或退下状态下试听',
    AUDIO_FAILED: '请检查声音输出设备',
  };
  function note(text, error = false) {
    status.textContent = text;
    status.dataset.error = String(error);
  }
  function officialHint() {
    note(officialReady ? '官方朗读已就绪，使用云端服务时会发送待朗读的文字。'
      : '官方朗读不可用，请检查 DSH 的朗读设置。', !officialReady);
  }
  function qwenHint() {
    if (keyProblem) return note(keyProblem, true);
    note(configured ? '密钥已加密保存 · 试听和播报将发送文字至百炼并按量计费'
      : '保存密钥后可选音色。试听和播报使用百炼额度。');
  }
  function showZonosStatus() {
    if (!zonosStatus) return note(errors.ZONOS3_CHECKING);
    const { available, code, activeDevice, managed } = zonosStatus;
    if (code === 'ZONOS3_MODEL' && zonosState === 'downloading') return note('下载完成后会自动加载模型。');
    if (code === 'ZONOS3_MODEL' && zonosState === 'error') return note('当前仅显示文字。');
    if (!available) return note(errors[code] ?? errors.ZONOS3_FAILED, code !== 'ZONOS3_CHECKING');
    const device = activeDevice === 'gpu' ? 'GPU' : activeDevice === 'cpu' ? 'CPU' : '';
    const source = managed === false ? '本机外部服务已连接' : '本地 ZONOS3 已就绪';
    note(device ? source + ' · ' + device : source);
  }
  function refreshOptions() {
    options.hidden = provider === 'official';
    qwen.hidden = provider !== 'qwen';
    zonosOptions.hidden = provider !== 'zonos3';
    zonosDownload.hidden = provider !== 'zonos3' || !zonosState || zonosState === 'ready';
    download.hidden = !modelState || modelState === 'ready' || (['qwen', 'zonos3'].includes(provider) && modelState !== 'downloading');
    preview.textContent = testing ? '停止试听' : '试听';
    const ready = provider === 'official' ? officialReady
      : provider === 'zonos3' ? zonosStatus?.available
      : provider === 'qwen' ? configured && !input.value : modelState === 'ready';
    preview.disabled = !api || (!testing && (updating || !ready));
    saveKey.disabled = !api || updating || !input.value.trim();
    clearKey.hidden = !configured;
    clearKey.disabled = updating;
    voice.disabled = !configured || updating;
    input.disabled = !api || updating;
    input.placeholder = configured ? '已保存 · 输入新的 API Key 可替换' : '输入百炼 API Key（北京）';
  }
  async function editQwen(action, value) {
    if (!api || updating) return;
    updating = true;
    refreshOptions();
    try {
      const reply = await api.qwenSettings(action, value);
      if (typeof reply?.configured !== 'boolean' || !reply.voices) throw Error();
      configured = reply.configured;
      if (!voice.options.length) {
        for (const [id, title] of Object.entries(reply.voices)) voice.add(new Option(title, id));
      }
      voice.value = reply.voice;
      if (action === 'save' || action === 'clear') input.value = '';
      keyProblem = reply.error === 'tooLong' ? '密钥过长，最多支持 ' + reply.keyLimit + ' 个字符，请检查粘贴内容'
        : reply.error ? errors[reply.error] ?? errors.QWEN_KEY_UNKNOWN : '';
      if (provider === 'qwen') qwenHint();
    } catch {
      input.value = '';
      configured = false;
      keyProblem = errors.QWEN_KEY_IPC;
      if (provider === 'qwen') qwenHint();
    } finally {
      updating = false;
      refreshOptions();
    }
  }
  // A single-line password field would silently concatenate pasted lines.
  input.addEventListener('paste', event => {
    const value = event.clipboardData?.getData('text/plain') ?? '';
    if (/[\r\n]/.test(value.trim())) {
      event.preventDefault();
      note(errors.invalid, true);
    }
  });
  input.addEventListener('input', refreshOptions);
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    if (!saveKey.disabled) saveKey.click();
  });
  saveKey.addEventListener('click', () => editQwen('save', input.value));
  clearKey.addEventListener('click', () => editQwen('clear'));
  voice.addEventListener('change', () => editQwen('voice', voice.value));
  zonosVoice.addEventListener('change', () => {
    if (provider !== 'zonos3') return;
    save(ZONOS_VOICE_KEY, zonosVoice.value);
    syncProvider();
  });
  zonosDevice.addEventListener('change', () => {
    if (provider !== 'zonos3' || !ZONOS_DEVICES.includes(zonosDevice.value)) return;
    save(ZONOS_DEVICE_KEY, zonosDevice.value);
    syncProvider();
  });
  function sendProvider() {
    if (provider === 'zonos3') api?.setTtsProvider(provider, speeds[provider], zonosVoice.value, zonosDevice.value);
    else api?.setTtsProvider(provider, speeds[provider]);
  }
  function showSpeed() {
    const value = speed.valueAsNumber;
    speedValue.value = value.toFixed(1) + '×';
    speed.setAttribute('aria-valuetext', value.toFixed(1) + ' 倍');
  }
  speed.addEventListener('input', showSpeed);
  speed.addEventListener('change', () => {
    if (provider === 'official') return;
    const value = speed.valueAsNumber;
    showSpeed();
    if (value === speeds[provider]) return;
    speeds[provider] = value;
    save(speedKey(provider), String(value));
    sendProvider();
  });
  preview.addEventListener('click', () => api?.previewTts(testing));
  const panel = document.querySelector('#playbackPanel');
  const sheet = document.querySelector('#settingsPanel');
  const onHidden = new MutationObserver(() => {
    if (!panel.hidden && !sheet.hidden) return;
    input.value = '';
    if (testing) api?.previewTts(true);
    refreshOptions();
  });
  for (const node of [panel, sheet]) onHidden.observe(node, { attributes: true, attributeFilter: ['hidden'] });
  function syncProvider() {
    officialReady = false;
    zonosStatus = undefined;
    speed.value = speeds[provider];
    showSpeed();
    refreshOptions();
    status.dataset.error = 'false';
    status.textContent = api ? '正在检查语音服务…' : '仅预览界面';
    sendProvider();
    if (provider === 'qwen') void editQwen('read');
  }
  function choose(value) {
    firstCheck = false;
    input.value = '';
    testing = false;
    provider = value;
    for (const radio of providers) radio.checked = radio.value === provider;
    save(PROVIDER_KEY, provider);
    syncProvider();
  }
  function showDownload({ state, percent }) {
    const previous = modelState;
    modelState = state;
    const busy = state === 'downloading';
    const ready = state === 'ready';
    local.disabled = !ready && provider !== 'local';
    refreshOptions();
    progress.hidden = !busy;
    progress.value = Math.max(0, Math.min(100, Math.floor(Number(percent) || 0)));
    action.disabled = false;
    action.textContent = busy ? '取消' : state === 'error' ? '重试' : state === 'cancelled' ? '继续下载' : '下载模型';
    info.textContent = busy ? '正在下载并校验 · ' + progress.value + '%'
      : state === 'error' ? '下载或校验失败，请检查网络和磁盘空间'
      : state === 'cancelled' ? '下载已取消，可继续下载'
      : '本地中英文语音包 · 约 197 MB';
    const preferInstalled = firstCheck && ready;
    firstCheck = false;
    if (preferInstalled) choose('local');
    else if (ready && previous && previous !== 'ready') syncProvider();
  }
  function showZonosDownload({ state, percent, bytes, total, code }) {
    const changed = state !== zonosState;
    zonosState = state;
    const busy = state === 'downloading';
    const ratio = percent ?? (total > 0 ? 100 * bytes / total : undefined);
    zonosProgress.hidden = !busy;
    if (Number.isFinite(ratio)) zonosProgress.value = Math.floor(Math.min(100, Math.max(0, ratio)));
    else zonosProgress.removeAttribute('value');
    zonosAction.disabled = !api;
    zonosAction.textContent = busy ? '取消' : state === 'error' ? '重试' : '下载模型';
    zonosInfo.dataset.error = String(state === 'error');
    zonosInfo.textContent = busy ? '正在下载 ZONOS3' + (Number.isFinite(ratio) ? ' · ' + zonosProgress.value + '%' : '…')
      : state === 'error' ? errors[code] ?? 'ZONOS3 下载失败，请检查网络后重试。'
      : state === 'cancelled' ? '已取消 ZONOS3 下载'
      : 'ZONOS3 本地模型' + (total > 0 ? ' · 约 ' + (total / 1e9).toFixed(2) + ' GB' : '');
    if (!changed) return;
    if (state === 'ready') zonosStatus = undefined;
    refreshOptions();
    if (provider === 'zonos3' && !testing) showZonosStatus();
  }
  zonosAction.addEventListener('click', () => {
    if (!api || provider !== 'zonos3' || zonosAction.disabled) return;
    zonosAction.disabled = true;
    if (zonosState === 'downloading') api.cancelTtsDownload('zonos3');
    else api.downloadTts('zonos3');
  });
  action.addEventListener('click', () => {
    if (!api || action.disabled) return;
    action.disabled = true;
    if (modelState === 'downloading') api.cancelTtsDownload();
    else api.downloadTts();
  });
  api?.onMessage(message => {
    if (message.type === 'tts-download-status') return showDownload(message);
    if (message.type === 'zonos-download-status') return showZonosDownload(message);
    if (message.type === 'tts-preview-status') {
      testing = message.active;
      refreshOptions();
      if (provider === 'qwen' && keyProblem && !configured) return qwenHint();
      if (message.code) note(errors[message.code] ?? '试听失败，请检查语音服务', true);
      else if (testing) note('正在试听…');
      else if (provider === 'official') officialHint();
      else if (provider === 'zonos3') showZonosStatus();
      else if (provider === 'qwen') qwenHint();
      else if (provider === 'local') note('本地模型已就绪 · 中文 Baker / 英文 LJSpeech');
      return;
    }
    if (message.type === 'preference-error') document.querySelector('#themeNote').textContent = '部分更改仅本次有效';
    if (message.type !== 'tts-status') return;
    if (message.provider !== provider) return;
    if (provider === 'zonos3') {
      if (message.device && message.device !== zonosDevice.value) return;
      zonosStatus = message;
      refreshOptions();
      if (!testing) showZonosStatus();
      return;
    }
    if (provider === 'qwen') {
      if (updating) return;
      if (keyProblem && !configured) return qwenHint();
      if (message.code) note(errors[message.code] ?? errors.QWEN_FAILED, true);
      else if (!testing) qwenHint();
      return;
    }
    if (provider === 'local') {
      note(message.available ? '本地模型已就绪 · 中文 Baker / 英文 LJSpeech'
        : '本地模型不可用，当前只显示文字。', !message.available);
    } else {
      officialReady = message.available === true;
      refreshOptions();
      if (!testing) officialHint();
    }
  });
  for (const radio of providers) {
    radio.checked = radio.value === provider;
    radio.addEventListener('change', () => {
      if (!radio.checked || radio.disabled) return;
      choose(radio.value);
    });
  }
  document.querySelector('#ttsOfficial').addEventListener('click', () => {
    if (provider === 'official') {
      firstCheck = false;
      save(PROVIDER_KEY, provider);
    }
  });
  document.querySelector('#playbackTab').addEventListener('click', syncProvider);
  syncProvider();
  replies.checked = read(REPLIES_KEY) !== 'false';
  function sync() {
    api?.setVoiceRepliesEnabled(replies.checked);
    document.querySelector('#replyHint').textContent = replies.checked
      ? '朗读回复和唤醒、退下提示' : '仅文字回复，仍可语音输入';
    document.querySelector('#playbackHint').textContent = replies.checked
      ? '用于语音回复、唤醒与退下提示' : '语音回复已关闭，可在常规中开启';
  }
  replies.addEventListener('change', () => {
    save(REPLIES_KEY, String(replies.checked));
    sync();
  });
  sync();
}
