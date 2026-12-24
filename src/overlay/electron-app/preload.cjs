'use strict';

const { contextBridge, ipcRenderer } = require('electron');
const { REASONING_EFFORTS } = require('../../shared/reasoning-effort.js');

const allowedActions = new Set(['start-listening', 'finish-listening', 'interrupt', 'dismiss', 'wake', 'retry']);

function send(message) {
  ipcRenderer.send('voice-agent:message', message);
}

contextBridge.exposeInMainWorld('voiceAgentOverlay', Object.freeze({
  isNativeOverlay: true,
  preferences() { return ipcRenderer.sendSync('voice-agent:preferences'); },
  savePreference(key, value) { ipcRenderer.send('voice-agent:preferences', key, value); },
  getState() {
    return ipcRenderer.invoke('voice-agent:get-state');
  },
  avatarPreset(id, allowDownload = false) {
    return ipcRenderer.invoke('voice-agent:avatar-preset', id, allowDownload === true);
  },
  setExpanded(expanded, panel = '') {
    send({ type: 'layout', expanded: expanded === true, panel });
  },
  showCaptions(frame) { ipcRenderer.send('voice-agent:captions', frame); },
  resetCaptionPosition() { ipcRenderer.send('captions:reset-position'); },
  onCaptionDone(callback) {
    if (typeof callback !== 'function') throw new TypeError('callback must be a function');
    ipcRenderer.on('captions:done', () => callback());
  },
  requestPhrases() { send({ type: 'phrase-read' }); },
  savePhrases(phrases) { send({ type: 'phrase-save', phrases }); },
  setChatEnabled(enabled) {
    send({ type: 'chat-enabled', enabled: enabled === true });
  },
  setVoiceRepliesEnabled(enabled) {
    if (typeof enabled === 'boolean') send({ type: 'voice-replies-enabled', enabled });
  },
  setTtsProvider(provider, speed, localVoice, device = 'auto') {
    if (provider === 'zonos3') send({ type: 'tts-provider', provider, speed, localVoice, device });
    else if (['official', 'local', 'qwen'].includes(provider)) send({ type: 'tts-provider', provider, speed });
  },
  qwenSettings(action, value) { return ipcRenderer.invoke('voice-agent:qwen', action, value); },
  previewTts(stop = false) { send({ type: 'tts-preview', stop }); },
  downloadTts(provider) {
    if (provider === undefined) send({ type: 'tts-download' });
    else if (provider === 'zonos3') send({ type: 'tts-download', provider });
  },
  cancelTtsDownload(provider) {
    if (provider === undefined) send({ type: 'tts-cancel' });
    else if (provider === 'zonos3') send({ type: 'tts-cancel', provider });
  },
  setReasoningEffort(effort) {
    if (REASONING_EFFORTS.includes(effort)) send({ type: 'reasoning-effort', effort });
  },
  setThinkingEnabled(enabled) {
    if (typeof enabled === 'boolean') send({ type: 'thinking-enabled', enabled });
  },
  sendChat(text) {
    if (typeof text === 'string' && text.trim() && text.length <= 4000) send({ type: 'chat-submit', text });
  },
  requestHistory() {
    send({ type: 'chat-history' });
  },
  dragOverlay({ x, y, right }, finished) {
    send({ type: 'drag-overlay', x, y, right, finished });
  },
  onMessage(callback) {
    if (typeof callback !== 'function') throw new TypeError('callback must be a function');
    const listener = (_event, message) => callback(message);
    ipcRenderer.on('voice-agent:message', listener);
    return () => ipcRenderer.removeListener('voice-agent:message', listener);
  },
  sendAction(action) {
    if (allowedActions.has(action)) send({ type: 'action', action });
  },
  sendUtterance({ audioBase64, durationMs, reason }) {
    send({ type: 'utterance', audioBase64, durationMs, reason });
  },
  sendCaptureEmpty(reason) {
    send({ type: 'capture-empty', reason: String(reason ?? 'no-speech') });
  },
  sendCaptureError({ code, message }) {
    send({ type: 'capture-error', code: String(code ?? 'UNKNOWN'), message: String(message ?? '') });
  },
  sendAudioEnded(streamId, stats) {
    send({ type: 'audio-ended', streamId: String(streamId), gaps: stats?.gaps, maxGapMs: stats?.maxGapMs });
  },
  sendAudioError({ code, message, streamId }) {
    send({ type: 'audio-error', streamId, code: String(code ?? 'UNKNOWN'), message: String(message ?? '') });
  },
  sendKwsFrame(pcmBase64) {
    send({ type: 'kws-frame', pcmBase64: String(pcmBase64 ?? '') });
  },
}));
