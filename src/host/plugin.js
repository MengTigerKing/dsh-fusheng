import { VoiceAgentHost } from './voice-agent-host.js';
import { VoiceAgentRuntime } from './voice-agent-runtime.js';

/**
 * The only Cordis lifecycle entry. There is no hard `inject` array in the
 * skeleton: the host must remain loadable even before the optional official
 * speech bundles are enabled. Services are fetched lazily by the host when a
 * later controller actually needs them.
 */
export function apply(ctx, options = {}) {
  if (!ctx || typeof ctx.effect !== 'function') {
    throw new TypeError('dsh-voice-agent expects a Cordis context with effect()');
  }
  const host = new VoiceAgentHost(ctx, { prepareModels: options.startOverlay !== false });
  const runtime = new VoiceAgentRuntime({ host, ctx }).attach();
  ctx.effect(() => () => {
    runtime.dispose();
    host.dispose();
  });
  if (options.startOverlay !== false && host.config.overlay.enabled && host.config.overlay.autoStart) {
    // Deliberately do not await: plugin loading must not depend on the window
    // starting; failures are recorded and surfaced as a local diagnostic.
    void runtime.start().catch(error => {
      if (!host.disposed) host.log.write('overlay-start-failed', { code: error?.code ?? 'OVERLAY_START_FAILED' });
    });
  }
}
