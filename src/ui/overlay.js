/**
 * Capsule presentation layer for two hosts sharing the same HTML/CSS:
 * - browser preview: local buttons simulate states and drag inside the page;
 * - Electron child window: state/commands arrive from the DSH Host over the
 *   narrow preload bridge, and pointer gestures move the real window.
 * This file never authors authoritative engine state.
 */
import { STATE_PRESENTATION, VOICE_STATES, VoiceState } from '../shared/states.js';
import { initPhraseEditor } from './phrase-editor.js';
import { initChat } from './chat.js';
import { initSettings } from './settings.js';
import { initNativeOverlay } from './native-runtime.js';
import { createCaptions } from './captions.js';

const bar = document.querySelector('#voiceBar');
const stage = document.querySelector('#previewStage');
const dragHandle = document.querySelector('#dragHandle');
const stateLabel = document.querySelector('#stateLabel');
const stateHint = document.querySelector('#stateHint');
const statePicker = document.querySelector('#statePicker');
const primaryButton = document.querySelector('#primaryButton');
const interruptButton = document.querySelector('#interruptButton');
const dismissButton = document.querySelector('#dismissButton');
const panel = document.querySelector('#voicePanel');
const surface = document.querySelector('.voice-bar__surface');
const primaryLabel = primaryButton?.querySelector('span');
const avatarFrame = document.querySelector('#avatarFrame');
const avatarImage = document.querySelector('#avatarImage');
const avatarPicker = document.querySelector('#avatarPicker');

if (!bar || !stage || !dragHandle || !stateLabel || !stateHint || !statePicker
  || !primaryButton || !interruptButton || !dismissButton
  || !panel || !surface || !primaryLabel || !avatarFrame || !avatarImage || !avatarPicker) {
  throw new Error('overlay.html is missing a required capsule element');
}

const nativeApi = window.voiceAgentOverlay ?? null;
const nativeMode = nativeApi?.isNativeOverlay === true;
if (nativeMode) {
  document.documentElement.classList.add('native-overlay');
  document.body.classList.add('native-overlay');
  stage.setAttribute('aria-label', '语音助手悬浮窗');
}
let expanded = !nativeMode;
let layoutRevision = 0;
const captions = createCaptions(nativeMode ? nativeApi : null);
initSettings(nativeMode ? nativeApi : null, { bar, avatarFrame, avatarImage, avatarPicker, captions });
const chat = initChat(nativeMode ? nativeApi : null, (name) => {
  bar.dataset.panel = name;
  if (nativeMode) nativeApi.setExpanded(true, name);
  else window.dispatchEvent(new Event('resize'));
});

const PRIMARY_ACTIONS = Object.freeze({
  idle: Object.freeze({ label: '开始聆听', next: 'listening' }),
  waking: Object.freeze({ label: '开始说话', next: 'listening' }),
  listening: Object.freeze({ label: '说完了', next: 'recognizing' }),
  recognizing: Object.freeze({ label: '识别中…', next: null }),
  thinking: Object.freeze({ label: '处理中…', next: null }),
  executing: Object.freeze({ label: '执行中…', next: null }),
  speaking: Object.freeze({ label: '停止播报', next: 'interrupted' }),
  interrupted: Object.freeze({ label: '重新聆听', next: 'listening' }),
  error: Object.freeze({ label: '回到待机', next: 'idle' }),
  dismissed: Object.freeze({ label: '重新显示', next: 'idle' }),
});

const NATIVE_PRIMARY_ACTIONS = Object.freeze({
  idle: Object.freeze({ label: '开始聆听', action: 'start-listening' }),
  waking: Object.freeze({ label: '准备中…', action: null }),
  listening: Object.freeze({ label: '说完了', action: 'finish-listening' }),
  recognizing: Object.freeze({ label: '识别中…', action: null }),
  thinking: Object.freeze({ label: '处理中…', action: null }),
  executing: Object.freeze({ label: '执行中…', action: null }),
  speaking: Object.freeze({ label: '停止播报', action: 'interrupt' }),
  interrupted: Object.freeze({ label: '重新聆听', action: 'start-listening' }),
  error: Object.freeze({ label: '重试', action: 'retry' }),
  dismissed: Object.freeze({ label: '重新唤起', action: 'wake' }),
});

const INTERRUPTIBLE = new Set(['waking', 'listening', 'recognizing', 'thinking', 'executing', 'speaking']);
const requestedState = nativeMode
  ? null
  : new URLSearchParams(window.location.search).get('state');
let currentState = VOICE_STATES.includes(requestedState) ? requestedState : VoiceState.IDLE;

if (!nativeMode) {
  for (const candidate of VOICE_STATES) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'state-chip';
    chip.dataset.state = candidate;
    chip.textContent = STATE_PRESENTATION[candidate].label;
    chip.setAttribute('aria-label', `预览“${STATE_PRESENTATION[candidate].label}”状态`);
    chip.addEventListener('click', () => setState(candidate));
    statePicker.append(chip);
  }
}

let activePhrases;
let lastDetail;
let wakeProblem = '';
if (nativeMode) nativeApi.onMessage(message => {
  if (message.type !== 'wake-status') return;
  wakeProblem = message.detail;
  setState(currentState, lastDetail);
});
function phraseHint(state) {
  if (!activePhrases) return null;
  if (state === 'idle' || state === 'dismissed') return '说“' + activePhrases.wakeWords[0] + '”';
  if (state === 'speaking') return '说“' + activePhrases.interruptWords[0] + '”可打断';
  if (state === 'listening') return '说“' + activePhrases.dismissWords[0] + '”结束';
  return null;
}
initPhraseEditor(nativeMode ? nativeApi : null, phrases => {
  activePhrases = phrases;
  setState(currentState, lastDetail);
});

function setState(next, detail) {
  lastDetail = detail;
  if (!VOICE_STATES.includes(next)) return;
  currentState = next;
  const presentation = STATE_PRESENTATION[next];
  const safeDetail = typeof detail === 'string' && detail.trim().length > 0
    ? detail.trim().slice(0, 180)
    : null;
  bar.dataset.state = next;
  const wakeWarning = ['idle', 'dismissed', 'interrupted'].includes(next) && wakeProblem;
  stateLabel.textContent = wakeWarning ? '唤醒暂停' : presentation.label;
  chat.setStatus(stateLabel.textContent);
  stateHint.textContent = safeDetail ?? (wakeWarning || phraseHint(next)) ?? presentation.hint;
  bar.setAttribute('aria-label', `浮声 · DSH Voice Agent，${stateLabel.textContent}。${stateHint.textContent}`);
  stateHint.title = stateHint.textContent;
  updateAvatarLabel();

  if (!nativeMode) {
    for (const chip of statePicker.querySelectorAll('.state-chip')) {
      chip.setAttribute('aria-pressed', String(chip.dataset.state === next));
    }
  }

  if (nativeMode) {
    const action = NATIVE_PRIMARY_ACTIONS[next];
    primaryLabel.textContent = action.label;
    primaryButton.disabled = action.action === null;
  } else {
    const action = PRIMARY_ACTIONS[next];
    primaryLabel.textContent = action.label;
    primaryButton.disabled = action.next === null;
  }
  interruptButton.disabled = !INTERRUPTIBLE.has(next);
  dismissButton.disabled = next === VoiceState.DISMISSED;
}

function updateAvatarLabel() {
  const verb = expanded ? '收起' : '展开';
  avatarFrame.setAttribute('aria-expanded', String(expanded));
  avatarFrame.setAttribute('aria-label', `${verb}语音助手，${stateLabel.textContent}。右键或 Shift + Enter 更换头像`);
  avatarFrame.title = `${stateLabel.textContent} · 点击${verb}，按住拖动，右键换图`;
}

// Keep the avatar in place while the native canvas grows behind it. Only
// shrink the hit area once the surface has actually finished retracting.
async function setExpanded(next, { notify = true } = {}) {
  const revision = ++layoutRevision;
  expanded = next;
  if (!next) chat.close();
  updateAvatarLabel();
  if (nativeMode && notify && next) nativeApi.setExpanded(true);
  panel.inert = !next;
  bar.classList.toggle('is-collapsed', !next);
  if (nativeMode && notify && !next) {
    // A hidden Chromium surface can pause its compositor indefinitely.
    const transitions = surface.getAnimations().map((motion) => motion.finished);
    let fallback;
    await Promise.race([
      Promise.allSettled(transitions),
      new Promise((resolve) => { fallback = setTimeout(resolve, 450); }),
    ]);
    clearTimeout(fallback);
    if (revision === layoutRevision) nativeApi.setExpanded(false);
  }
}

// A local press point is stable across DPI changes. Only the preview
// computes movement deltas here; the native host reads the OS cursor.
function enableDrag(target, getOrigin, move, finish) {
  let drag = null;
  let suppressClick = false;
  target.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !event.isPrimary || drag) return;
    if (target === dragHandle && event.target.closest('button')) return;
    suppressClick = false;
    target.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, origin: getOrigin(event) };
  });

  function update(event) {
    if (event.pointerId !== drag?.id) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!suppressClick && Math.hypot(dx, dy) <= 4) return;
    suppressClick = true;
    bar.classList.add('is-dragging');
    if (event.type === 'pointermove' || !nativeMode) move(drag.origin, dx, dy);
  }

  function end(event) {
    if (event.pointerId !== drag?.id) return;
    if (event.type === 'pointerup') update(event);
    if (suppressClick) finish?.(drag.origin);
    drag = null;
    bar.classList.remove('is-dragging');
  }

  target.addEventListener('pointermove', update);
  target.addEventListener('pointerup', end);
  target.addEventListener('pointercancel', end);
  target.addEventListener('lostpointercapture', end);
  target.addEventListener('click', (event) => {
    if (suppressClick && event.detail > 0) event.stopImmediatePropagation();
    suppressClick = false;
  }, { capture: true });
}

if (nativeMode) {
  for (const handle of [avatarFrame, dragHandle]) {
    const right = handle === avatarFrame;
    enableDrag(handle, (event) => ({
      right,
      x: right ? window.innerWidth - event.clientX : event.clientX,
      y: event.clientY,
    }), grab => nativeApi.dragOverlay(grab, false), grab => nativeApi.dragOverlay(grab, true));
  }
}

avatarFrame.addEventListener('click', (event) => {
  if (event.button === 0) setExpanded(!expanded);
});
avatarFrame.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  if (event.button === 2) avatarPicker.click();
});
avatarFrame.addEventListener('keydown', (event) => {
  if (event.shiftKey && event.key === 'Enter') {
    event.preventDefault();
    if (!event.repeat) avatarPicker.click();
  }
});

if (nativeMode) {
  primaryButton.addEventListener('click', () => {
    const action = NATIVE_PRIMARY_ACTIONS[currentState].action;
    if (action !== null) nativeApi.sendAction(action);
  });
  interruptButton.addEventListener('click', () => {
    if (INTERRUPTIBLE.has(currentState)) nativeApi.sendAction('interrupt');
  });
  dismissButton.addEventListener('click', () => nativeApi.sendAction('dismiss'));

  dragHandle.removeAttribute('tabindex');
  initNativeOverlay({ api: nativeApi, applyState: setState, captions });
  nativeApi.getState().then((info) => {
    if (layoutRevision === 0 && typeof info?.expanded === 'boolean' && info.expanded !== expanded) {
      setExpanded(info.expanded, { notify: false });
    }
  }).catch(() => {});
  setState(currentState);
} else {
  primaryButton.addEventListener('click', () => {
    const next = PRIMARY_ACTIONS[currentState].next;
    if (next !== null) setState(next);
  });
  interruptButton.addEventListener('click', () => {
    if (INTERRUPTIBLE.has(currentState)) setState(VoiceState.INTERRUPTED);
  });
  dismissButton.addEventListener('click', () => setState(VoiceState.DISMISSED));

  setExpanded(true);
  /* ---------- In-page dragging (preview substitute for a native window) ---------- */
  const POSITION_KEY = 'dsh-voice-agent.preview.position.v1';
  let position = { x: 0, y: 0 };

  function readSavedPosition() {
    try {
      const parsed = JSON.parse(window.localStorage.getItem(POSITION_KEY) ?? 'null');
      if (parsed && Number.isFinite(parsed.x) && Number.isFinite(parsed.y)) {
        return { x: parsed.x, y: parsed.y };
      }
    } catch {
      // Private mode / disabled storage: the preview still works without persistence.
    }
    return { x: 0, y: 0 };
  }

  function clampValue(value, min, max) {
    if (min > max) return (min + max) / 2;
    return Math.min(max, Math.max(min, value));
  }

  /** Constrain a translation relative to the bar's centred, untransformed home. */
  function clampPosition(x, y) {
    const barRect = bar.getBoundingClientRect();
    const stageRect = stage.getBoundingClientRect();
    const homeLeft = barRect.left - position.x;
    const homeTop = barRect.top - position.y;
    const padding = 12;
    const minX = stageRect.left + padding - homeLeft;
    const maxX = stageRect.right - padding - homeLeft - barRect.width;
    const minY = stageRect.top + padding - homeTop;
    const sheet = bar.querySelector('.sheet:not([hidden])');
    const height = sheet ? sheet.offsetTop + sheet.offsetHeight + 27 : barRect.height;
    const maxY = stageRect.bottom - padding - homeTop - height;
    return {
      x: clampValue(x, minX, maxX),
      y: clampValue(y, minY, maxY),
    };
  }

  function paintPosition() {
    bar.style.setProperty('--drag-x', `${position.x}px`);
    bar.style.setProperty('--drag-y', `${position.y}px`);
  }

  function savePosition() {
    try {
      window.localStorage.setItem(POSITION_KEY, JSON.stringify(position));
    } catch {
      // Persistence is optional for this preview.
    }
  }

  for (const handle of [avatarFrame, dragHandle]) {
    enableDrag(handle, () => position, (origin, dx, dy) => {
      position = clampPosition(origin.x + dx, origin.y + dy);
      paintPosition();
    }, savePosition);
  }

  dragHandle.addEventListener('keydown', (event) => {
    if (event.target !== dragHandle) return;
    const step = event.shiftKey ? 32 : 12;
    const directions = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    };
    const delta = directions[event.key];
    if (!delta) return;
    event.preventDefault();
    position = clampPosition(position.x + delta[0], position.y + delta[1]);
    paintPosition();
    savePosition();
  });

  window.addEventListener('resize', () => {
    position = clampPosition(position.x, position.y);
    paintPosition();
  });

  position = readSavedPosition();
  paintPosition();
  setState(currentState);
  requestAnimationFrame(() => {
    position = clampPosition(position.x, position.y);
    paintPosition();
  });
}
