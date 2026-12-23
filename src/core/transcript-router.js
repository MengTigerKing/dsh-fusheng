import { VoiceEvent } from './state-machine.js';

/**
 * Feed one ASR transcript through the classifier and the state machine.
 *
 * Safety boundary: only an accepted command result carries `text`. Control,
 * wake and empty results have no text field and therefore cannot accidentally
 * be handed to the agent by a caller that checks `result.accepted`.
 *
 * @param {import('./state-machine.js').VoiceStateMachine} machine
 * @param {(text: string) => {kind: string, text?: string, action?: string}} classify
 * @param {string} text
 * @param {{epoch?: number}} [options]
 */
export function routeTranscript(machine, classify, text, options = {}) {
  const epoch = options.epoch ?? machine.epoch;
  const decision = classify(text);

  if (decision.kind === 'command') {
    const transition = machine.dispatch({
      type: VoiceEvent.COMMAND_RECOGNIZED,
      epoch,
      reason: 'command',
    });
    if (!transition.accepted) {
      return Object.freeze({ kind: 'command', accepted: false, transition });
    }
    return Object.freeze({
      kind: 'command',
      accepted: true,
      text: decision.text,
      transition,
    });
  }

  if (decision.kind === 'control') {
    const type = decision.action === 'interrupt' ? VoiceEvent.INTERRUPT : VoiceEvent.DISMISS;
    const transition = machine.dispatch({
      type,
      epoch,
      reason: 'control-phrase',
    });
    return Object.freeze({
      kind: 'control',
      action: decision.action,
      accepted: transition.accepted,
      transition,
    });
  }

  if (decision.kind === 'empty') {
    const transition = machine.dispatch({
      type: VoiceEvent.TRANSCRIPT_EMPTY,
      epoch,
      reason: 'empty-transcript',
    });
    return Object.freeze({ kind: 'empty', accepted: transition.accepted, transition });
  }

  if (decision.kind === 'wake') {
    // A wake word transcribed instead of a command is still never chat. From
    // recognizing, CANCEL settles back to idle so the next utterance starts clean.
    const transition = machine.dispatch({
      type: VoiceEvent.CANCEL,
      epoch,
      reason: 'wake-word-only',
    });
    return Object.freeze({ kind: 'wake', accepted: transition.accepted, transition });
  }

  return Object.freeze({ kind: 'unsupported', accepted: false });
}
