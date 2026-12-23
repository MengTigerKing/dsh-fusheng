/**
 * The single source of truth for logical voice-assistant states.
 * UI code only renders these values; it does not invent extra engine states.
 */
export const VoiceState = Object.freeze({
  IDLE: 'idle',
  WAKING: 'waking',
  LISTENING: 'listening',
  RECOGNIZING: 'recognizing',
  THINKING: 'thinking',
  EXECUTING: 'executing',
  SPEAKING: 'speaking',
  INTERRUPTED: 'interrupted',
  ERROR: 'error',
  DISMISSED: 'dismissed',
});

export const VOICE_STATES = Object.freeze(Object.values(VoiceState));

/**
 * Short Chinese copy intended for the thin bar. These are labels, not logs.
 * `collapsed` describes the intended visual shape; the preview shows every
 * state visibly so that it can be reviewed without a desktop shell.
 */
export const STATE_PRESENTATION = Object.freeze({
  [VoiceState.IDLE]: Object.freeze({
    label: '待唤醒',
    hint: '说唤醒词开始',
    collapsed: true,
  }),
  [VoiceState.WAKING]: Object.freeze({
    label: '我在呢',
    hint: '正在准备聆听',
    collapsed: false,
  }),
  [VoiceState.LISTENING]: Object.freeze({
    label: '正在聆听',
    hint: '请说指令',
    collapsed: false,
  }),
  [VoiceState.RECOGNIZING]: Object.freeze({
    label: '正在识别',
    hint: '本地识别中',
    collapsed: false,
  }),
  [VoiceState.THINKING]: Object.freeze({
    label: '正在思考',
    hint: 'DSH 正在理解指令',
    collapsed: false,
  }),
  [VoiceState.EXECUTING]: Object.freeze({
    label: '正在操作电脑',
    hint: 'DSH 正在执行任务',
    collapsed: false,
  }),
  [VoiceState.SPEAKING]: Object.freeze({
    label: '正在播报',
    hint: '说“打断一下”可打断',
    collapsed: false,
  }),
  [VoiceState.INTERRUPTED]: Object.freeze({
    label: '已打断',
    hint: '本轮已停止，可以重新说指令',
    collapsed: false,
  }),
  [VoiceState.ERROR]: Object.freeze({
    label: '出了点问题',
    hint: '查看诊断后重试',
    collapsed: false,
  }),
  [VoiceState.DISMISSED]: Object.freeze({
    label: '已退下',
    hint: '说唤醒词可再次唤起',
    collapsed: true,
  }),
});

export function isVoiceState(value) {
  return VOICE_STATES.includes(value);
}
