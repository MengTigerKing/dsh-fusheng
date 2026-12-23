import { VoiceState, VOICE_STATES } from '../shared/states.js';

/**
 * Logical events. Adapters translate their own callbacks into these events;
 * the state machine has no timers, I/O, microphone, UI, or DSH dependency.
 */
export const VoiceEvent = Object.freeze({
  WAKE_WORD: 'WAKE_WORD',
  MANUAL_START: 'MANUAL_START',
  TEXT_COMMAND: 'TEXT_COMMAND',
  TEXT_DISMISSED: 'TEXT_DISMISSED',
  LISTENING_STARTED: 'LISTENING_STARTED',
  SPEECH_CAPTURED: 'SPEECH_CAPTURED',
  TRANSCRIPT_EMPTY: 'TRANSCRIPT_EMPTY',
  COMMAND_RECOGNIZED: 'COMMAND_RECOGNIZED',
  AGENT_EXECUTING: 'AGENT_EXECUTING',
  AGENT_THINKING: 'AGENT_THINKING',
  /** Only idle can reserve the speaker for a queued task report. */
  AGENT_TURN_STARTED: 'AGENT_TURN_STARTED',
  RESPONSE_READY: 'RESPONSE_READY',
  TURN_FINISHED: 'TURN_FINISHED',
  SPEECH_FINISHED: 'SPEECH_FINISHED',
  CANCEL: 'CANCEL',
  INTERRUPT: 'INTERRUPT',
  DISMISS: 'DISMISS',
  FAIL: 'FAIL',
  RESET: 'RESET',
});

const KNOWN_EVENTS = new Set(Object.values(VoiceEvent));

/**
 * Each row lists the next state per event. Events not listed are rejected.
 * `idle` is the collapsed capsule; `dismissed` is logically hidden and is
 * re-enterable through an explicit wake or reset. A future desktop shell may
 * animate out dismissed before actually hiding its window.
 */
const TRANSITIONS = Object.freeze({
  [VoiceState.IDLE]: Object.freeze({
    [VoiceEvent.TEXT_COMMAND]: VoiceState.THINKING,
    [VoiceEvent.WAKE_WORD]: VoiceState.WAKING,
    [VoiceEvent.MANUAL_START]: VoiceState.LISTENING,
    [VoiceEvent.AGENT_TURN_STARTED]: VoiceState.THINKING,
    [VoiceEvent.DISMISS]: VoiceState.DISMISSED,
    [VoiceEvent.FAIL]: VoiceState.ERROR,
  }),
  [VoiceState.WAKING]: Object.freeze({
    [VoiceEvent.LISTENING_STARTED]: VoiceState.LISTENING,
    [VoiceEvent.CANCEL]: VoiceState.IDLE,
    [VoiceEvent.INTERRUPT]: VoiceState.INTERRUPTED,
    [VoiceEvent.DISMISS]: VoiceState.DISMISSED,
    [VoiceEvent.FAIL]: VoiceState.ERROR,
  }),
  [VoiceState.LISTENING]: Object.freeze({
    [VoiceEvent.SPEECH_CAPTURED]: VoiceState.RECOGNIZING,
    [VoiceEvent.CANCEL]: VoiceState.IDLE,
    [VoiceEvent.INTERRUPT]: VoiceState.INTERRUPTED,
    [VoiceEvent.DISMISS]: VoiceState.DISMISSED,
    [VoiceEvent.FAIL]: VoiceState.ERROR,
  }),
  [VoiceState.RECOGNIZING]: Object.freeze({
    [VoiceEvent.TRANSCRIPT_EMPTY]: VoiceState.IDLE,
    [VoiceEvent.COMMAND_RECOGNIZED]: VoiceState.THINKING,
    [VoiceEvent.CANCEL]: VoiceState.IDLE,
    [VoiceEvent.INTERRUPT]: VoiceState.INTERRUPTED,
    [VoiceEvent.DISMISS]: VoiceState.DISMISSED,
    [VoiceEvent.FAIL]: VoiceState.ERROR,
  }),
  [VoiceState.THINKING]: Object.freeze({
    [VoiceEvent.TEXT_DISMISSED]: VoiceState.DISMISSED,
    [VoiceEvent.AGENT_EXECUTING]: VoiceState.EXECUTING,
    [VoiceEvent.RESPONSE_READY]: VoiceState.SPEAKING,
    [VoiceEvent.TURN_FINISHED]: VoiceState.IDLE,
    [VoiceEvent.INTERRUPT]: VoiceState.INTERRUPTED,
    [VoiceEvent.DISMISS]: VoiceState.DISMISSED,
    [VoiceEvent.FAIL]: VoiceState.ERROR,
  }),
  [VoiceState.EXECUTING]: Object.freeze({
    [VoiceEvent.TEXT_DISMISSED]: VoiceState.DISMISSED,
    [VoiceEvent.AGENT_THINKING]: VoiceState.THINKING,
    [VoiceEvent.RESPONSE_READY]: VoiceState.SPEAKING,
    [VoiceEvent.TURN_FINISHED]: VoiceState.IDLE,
    [VoiceEvent.INTERRUPT]: VoiceState.INTERRUPTED,
    [VoiceEvent.DISMISS]: VoiceState.DISMISSED,
    [VoiceEvent.FAIL]: VoiceState.ERROR,
  }),
  [VoiceState.SPEAKING]: Object.freeze({
    [VoiceEvent.SPEECH_FINISHED]: VoiceState.IDLE,
    [VoiceEvent.INTERRUPT]: VoiceState.INTERRUPTED,
    [VoiceEvent.DISMISS]: VoiceState.DISMISSED,
    [VoiceEvent.FAIL]: VoiceState.ERROR,
  }),
  [VoiceState.INTERRUPTED]: Object.freeze({
    [VoiceEvent.TEXT_COMMAND]: VoiceState.THINKING,
    [VoiceEvent.LISTENING_STARTED]: VoiceState.LISTENING,
    [VoiceEvent.MANUAL_START]: VoiceState.LISTENING,
    [VoiceEvent.WAKE_WORD]: VoiceState.WAKING,
    [VoiceEvent.RESET]: VoiceState.IDLE,
    [VoiceEvent.DISMISS]: VoiceState.DISMISSED,
    [VoiceEvent.FAIL]: VoiceState.ERROR,
  }),
  [VoiceState.ERROR]: Object.freeze({
    [VoiceEvent.TEXT_COMMAND]: VoiceState.THINKING,
    [VoiceEvent.RESET]: VoiceState.IDLE,
    [VoiceEvent.WAKE_WORD]: VoiceState.WAKING,
    [VoiceEvent.MANUAL_START]: VoiceState.LISTENING,
    [VoiceEvent.DISMISS]: VoiceState.DISMISSED,
  }),
  [VoiceState.DISMISSED]: Object.freeze({
    [VoiceEvent.TEXT_COMMAND]: VoiceState.THINKING,
    [VoiceEvent.WAKE_WORD]: VoiceState.WAKING,
    [VoiceEvent.RESET]: VoiceState.IDLE,
  }),
});

/**
 * Events that end or begin a generation of work. Their dispatch increments
 * `epoch`, so async callbacks captured for an interrupted turn can be rejected
 * as stale. Regular progress events keep the same epoch.
 */
const BOUNDARY_EVENTS = new Set([
  VoiceEvent.TEXT_COMMAND,
  VoiceEvent.TEXT_DISMISSED,
  VoiceEvent.WAKE_WORD,
  VoiceEvent.MANUAL_START,
  VoiceEvent.AGENT_TURN_STARTED,
  VoiceEvent.CANCEL,
  VoiceEvent.TRANSCRIPT_EMPTY,
  VoiceEvent.TURN_FINISHED,
  VoiceEvent.SPEECH_FINISHED,
  VoiceEvent.INTERRUPT,
  VoiceEvent.DISMISS,
  VoiceEvent.FAIL,
  VoiceEvent.RESET,
]);

function rejection(reason, state, epoch) {
  return Object.freeze({ accepted: false, reason, state, epoch });
}

/**
 * Deterministic finite-state machine for one voice turn at a time.
 *
 * `dispatch({ type, epoch? })` returns a frozen result. When `epoch` is
 * supplied and is not current, the event is ignored as stale. Omitting epoch
 * is allowed for synchronous local transitions, but async adapters SHOULD pin
 * the epoch they observed. A rejected event never changes state or notifies
 * listeners.
 */
export class VoiceStateMachine {
  #state;
  #epoch;
  #listeners = new Set();

  constructor({ initialState = VoiceState.IDLE, initialEpoch = 0 } = {}) {
    if (!VOICE_STATES.includes(initialState)) throw new RangeError(`Unknown voice state: ${initialState}`);
    if (!Number.isInteger(initialEpoch) || initialEpoch < 0) throw new RangeError('initialEpoch must be a non-negative integer');
    this.#state = initialState;
    this.#epoch = initialEpoch;
  }

  get state() {
    return this.#state;
  }

  get epoch() {
    return this.#epoch;
  }

  /** A detached current observation. */
  snapshot() {
    return Object.freeze({ state: this.#state, epoch: this.#epoch });
  }

  /**
   * @param {(change: {type: string, from: string, to: string, epoch: number, reason: string | undefined}) => void} listener
   * @returns {() => void} idempotent unsubscribe
   */
  subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /** Whether a non-stale dispatch of this event would currently be accepted. */
  can(type, epoch = this.#epoch) {
    return epoch === this.#epoch && typeof TRANSITIONS[this.#state][type] === 'string';
  }

  /**
   * @param {{type: string, epoch?: number, reason?: string}} event
   * @returns {Readonly<{accepted: boolean, state: string, epoch: number, from?: string, to?: string, reason?: string}>}
   */
  dispatch(event) {
    if (event === null || typeof event !== 'object' || typeof event.type !== 'string') {
      return rejection('invalid-event', this.#state, this.#epoch);
    }
    if (!KNOWN_EVENTS.has(event.type)) return rejection('unknown-event', this.#state, this.#epoch);
    if (event.epoch !== undefined && event.epoch !== this.#epoch) {
      return rejection('stale-epoch', this.#state, this.#epoch);
    }
    const to = TRANSITIONS[this.#state][event.type];
    if (typeof to !== 'string') return rejection('invalid-transition', this.#state, this.#epoch);

    const from = this.#state;
    this.#state = to;
    if (BOUNDARY_EVENTS.has(event.type)) this.#epoch += 1;
    const change = Object.freeze({
      type: event.type,
      from,
      to,
      epoch: this.#epoch,
      reason: typeof event.reason === 'string' ? event.reason : undefined,
    });
    for (const listener of [...this.#listeners]) listener(change);
    return Object.freeze({ accepted: true, ...change, state: to });
  }

  /** Remove UI/listener subscriptions without changing state. */
  dispose() {
    this.#listeners.clear();
  }
}

/** Expose the table read-only for architecture tests and documentation checks. */
export const STATE_TRANSITIONS = TRANSITIONS;
