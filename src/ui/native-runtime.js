/**
 * Native-overlay-only browser logic: microphone capture/VAD, WAV encoding and
 * streaming PCM playback. All audio stays in this renderer's memory and in
 * stdio/IPC messages. State remains authored by the Host state machine.
 */
import {
  bytesToBase64,
  decodeBase64ToBytes,
  encodeWav16MonoPcm16,
  floatTo16BitPcm,
  resampleLinear,
} from './audio-codec.js';

const TARGET_RATE = 16000;
// Leave enough headroom for a late second packet. After a genuine stall,
// use a smaller buffer so each recovery does not add the full start delay.
const PLAYBACK_LEAD = 0.110;
const RECOVERY_LEAD = 0.035;
const FADE_SECONDS = 0.006;

// Keep one envelope across contiguous PCM packets. Schedule a tentative
// fade-out at the queue tail, extending it when the next packet arrives.
// If the queue actually runs dry, let it reach silence before fading back in.
function queueAudio(active, source, samples) {
  const { context, sampleRate, output } = active;
  const now = context.currentTime;
  const gain = output.gain;
  if (active.tailFadeAt <= now + 0.004) {
    const recovering = active.lastSource !== null;
    active.runStart = now + (recovering ? RECOVERY_LEAD : PLAYBACK_LEAD);
    if (recovering) {
      active.gaps++;
      const gapMs = Math.round((active.runStart - active.nextStartTime) * 1000);
      active.maxGapMs = Math.max(active.maxGapMs, gapMs);
    }
    active.nextStartTime = active.runStart;
  }
  const start = active.nextStartTime;
  const end = start + samples / sampleRate;
  const fade = Math.min(FADE_SECONDS, (end - active.runStart) / 3);
  if (now < active.runStart) {
    // Several chunks (even a single sample) may arrive before playback starts.
    gain.cancelScheduledValues(active.runStart);
    gain.setValueAtTime(0, active.runStart);
    gain.linearRampToValueAtTime(1, active.runStart + fade);
  } else {
    gain.cancelScheduledValues(active.tailFadeAt);
  }
  active.tailFadeAt = end - fade;
  gain.setValueAtTime(1, active.tailFadeAt);
  gain.linearRampToValueAtTime(0, end);
  source.connect(output);
  source.start(start);
  active.nextStartTime = end;
  return start;
}

export function initNativeOverlay({ api, applyState, captions }) {
  let capture = null;
  let captureToken = 0;
  let yieldWhenQuiet = false;
  let wakeListener = null;
  let wakeToken = 0;
  let playback = null;

  function stopCaptureResources() {
    const active = capture;
    capture = null;
    if (!active) return;
    clearTimeout(active.watchdog);
    try { active.processor.disconnect(); } catch { /* already disconnected */ }
    try { active.source.disconnect(); } catch { /* already disconnected */ }
    try { active.sink.disconnect(); } catch { /* already disconnected */ }
    try { active.processor.onaudioprocess = null; } catch { /* best effort */ }
    for (const track of active.stream.getTracks()) track.stop();
    active.context.close().catch(() => {});
  }

  function cancelCapture() {
    captureToken += 1;
    stopCaptureResources();
  }

  // During command capture the dedicated wake graph is stopped. A suspended
  // device must not leave the host in listening forever with no audio.
  function monitorCapture(state) {
    const failed = () => {
      if (capture !== state) return;
      cancelCapture();
      api.sendCaptureError({ code: 'CAPTURE_DEVICE_LOST', message: '麦克风已断开' });
    };
    for (const track of state.stream.getAudioTracks()) {
      track.addEventListener('ended', failed, { once: true });
    }
    const check = () => {
      if (capture !== state) return;
      if (Date.now() - state.lastFrame >= 7000) return failed();
      state.watchdog = setTimeout(check, 8000);
    };
    state.lastFrame = Date.now();
    check();
  }

  async function startCapture(options = {}) {
    yieldWhenQuiet = false;
    stopCaptureResources();
    const token = ++captureToken;
    let stream;
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('getUserMedia is unavailable');
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
    } catch (error) {
      if (token === captureToken) {
        api.sendCaptureError({ code: error?.name ?? 'MICROPHONE_ERROR', message: error?.message ?? String(error) });
      }
      return;
    }
    if (token !== captureToken) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }

    let context;
    try {
      const AudioContextClass = window.AudioContext ?? window.webkitAudioContext;
      if (!AudioContextClass) throw new Error('Web Audio is unavailable');
      context = new AudioContextClass({ sampleRate: TARGET_RATE });
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(1024, 1, 1);
      const sink = context.createGain();
      sink.gain.value = 0;
      source.connect(processor);
      processor.connect(sink);
      sink.connect(context.destination);

      const blockSamples = 1024;
      const silenceMs = Number.isFinite(options.silenceMs) ? options.silenceMs : 800;
      const maxMs = Number.isFinite(options.maxMs) ? options.maxMs : 20000;
      const rmsThreshold = Number.isFinite(options.rmsThreshold) ? options.rmsThreshold : 0.012;
      const silenceLimit = Math.max(1, Math.round(context.sampleRate * silenceMs / 1000));
      const maxSamples = Math.max(blockSamples, Math.round(context.sampleRate * maxMs / 1000));
      const chunks = [];
      let spoken = false;
      let voicedStreak = 0;
      let quietSamples = 0;
      let silenceSamples = 0;
      let totalSamples = 0;

      const state = {
        token,
        stream,
        context,
        source,
        processor,
        sink,
        chunks,
        get spoken() { return spoken; },
        get totalSamples() { return totalSamples; },
      };
      capture = state;
      monitorCapture(state);
      await context.resume();
      if (capture !== state) return;

      processor.onaudioprocess = (event) => {
        if (capture !== state) return;
        state.lastFrame = Date.now();
        const input = event.inputBuffer;
        const frameCount = Math.min(blockSamples, input.length);
        const channels = Math.max(1, input.numberOfChannels);
        const mono = new Float32Array(frameCount);
        for (let channel = 0; channel < channels; channel += 1) {
          const data = input.getChannelData(channel);
          for (let index = 0; index < frameCount; index += 1) mono[index] += data[index] / channels;
        }
        let energy = 0;
        for (let index = 0; index < frameCount; index += 1) energy += mono[index] * mono[index];
        const rms = Math.sqrt(energy / frameCount);
        // Reuse the command microphone so a spoken control can stop the
        // capture before the end-of-speech timeout. Never open a second mic.
        if (options.detectControls) sendKeywordFrame(mono, context.sampleRate);
        chunks.push(mono);
        totalSamples += frameCount;
        if (rms >= rmsThreshold) {
          voicedStreak += 1;
          // Device startup can produce a single loud click. Require a short
          // voiced onset before treating audio as command speech.
          if (voicedStreak >= 3) spoken = true;
          if (spoken) silenceSamples = 0;
        } else {
          voicedStreak = 0;
          if (spoken) silenceSamples += frameCount;
        }
        // Decide on the microphone thread, including startup and the first
        // voiced frame. The host never guesses whether a capture is empty.
        quietSamples = rms < rmsThreshold ? quietSamples + frameCount : 0;
        if (yieldWhenQuiet && !spoken && quietSamples >= context.sampleRate * 0.9) {
          stopCaptureResources();
          api.sendCaptureEmpty('background-quiet');
        } else if (spoken && silenceSamples >= silenceLimit) {
          finishCapture('vad-end');
        } else if (totalSamples >= maxSamples) {
          if (spoken) finishCapture('max-duration');
          else {
            stopCaptureResources();
            api.sendCaptureEmpty('no-speech');
          }
        }
      };
    } catch (error) {
      if (token !== captureToken) return;
      if (capture) stopCaptureResources();
      else {
        for (const track of stream.getTracks()) track.stop();
        context?.close().catch(() => {});
      }
      api.sendCaptureError({ code: 'CAPTURE_SETUP_FAILED', message: error?.message ?? String(error) });
    }
  }

  function finishCapture(reason) {
    const active = capture;
    if (!active) {
      // A quick second click can beat the asynchronous microphone startup.
      if (reason === 'manual') {
        cancelCapture();
        api.sendCaptureEmpty('microphone-starting');
      }
      return;
    }
    if (!active.spoken) {
      stopCaptureResources();
      api.sendCaptureEmpty('no-speech');
      return;
    }
    const merged = new Float32Array(active.totalSamples);
    let offset = 0;
    for (const chunk of active.chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    const durationMs = Math.round(active.totalSamples * 1000 / active.context.sampleRate);
    const sourceRate = active.context.sampleRate;
    stopCaptureResources();
    try {
      const canonical = resampleLinear(merged, sourceRate, TARGET_RATE);
      const wav = encodeWav16MonoPcm16(canonical, TARGET_RATE);
      api.sendUtterance({ audioBase64: bytesToBase64(wav), durationMs, reason });
    } catch (error) {
      api.sendCaptureError({ code: 'WAV_ENCODE_FAILED', message: error?.message ?? String(error) });
    }
  }

  function stopWakeResources() {
    const active = wakeListener;
    wakeListener = null;
    if (!active) return;
    try { active.processor.onaudioprocess = null; } catch { /* best effort */ }
    try { active.processor.disconnect(); } catch { /* already disconnected */ }
    try { active.source.disconnect(); } catch { /* already disconnected */ }
    try { active.sink.disconnect(); } catch { /* already disconnected */ }
    for (const track of active.stream.getTracks()) track.stop();
    active.context.close().catch(() => {});
  }

  function sendKeywordFrame(mono, sampleRate) {
    const canonical = sampleRate === TARGET_RATE ? mono : resampleLinear(mono, sampleRate, TARGET_RATE);
    const pcm = floatTo16BitPcm(canonical);
    api.sendKwsFrame(bytesToBase64(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)));
  }

  function stopWakeListening() {
    wakeToken += 1;
    stopWakeResources();
  }

  async function startWakeListening() {
    if (wakeListener) return;
    const token = ++wakeToken;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
    } catch (error) {
      if (token === wakeToken) {
        api.sendCaptureError({ code: ['NotAllowedError', 'SecurityError'].includes(error?.name) ? 'KWS_PERMISSION_DENIED' : 'KWS_MICROPHONE_ERROR',
          message: '无法打开唤醒麦克风' });
      }
      return;
    }
    if (token !== wakeToken) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    let context;
    try {
      const AudioContextClass = window.AudioContext ?? window.webkitAudioContext;
      if (!AudioContextClass) throw new Error('Web Audio is unavailable');
      context = new AudioContextClass({ sampleRate: TARGET_RATE });
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(1024, 1, 1);
      const sink = context.createGain();
      sink.gain.value = 0;
      source.connect(processor);
      processor.connect(sink);
      sink.connect(context.destination);
      // resume() may never settle if the system suspends the audio device.
      // Keep the resources reachable by wake-stop during startup as well.
      const active = { token, stream, context, source, processor, sink };
      wakeListener = active;
      for (const track of stream.getAudioTracks()) {
        track.addEventListener('ended', () => {
          if (wakeListener !== active) return;
          stopWakeListening();
          api.sendCaptureError({ code: 'KWS_DEVICE_ENDED', message: '唤醒麦克风已断开' });
        }, { once: true });
      }
      await context.resume();
      if (wakeListener !== active) return;
      processor.onaudioprocess = (event) => {
        if (wakeListener !== active) return;
        try {
          const input = event.inputBuffer;
          const frameCount = Math.min(1024, input.length);
          const channels = Math.max(1, input.numberOfChannels);
          const mono = new Float32Array(frameCount);
          for (let channel = 0; channel < channels; channel += 1) {
            const data = input.getChannelData(channel);
            for (let index = 0; index < frameCount; index += 1) mono[index] += data[index] / channels;
          }
          sendKeywordFrame(mono, context.sampleRate);
        } catch (error) {
          stopWakeListening();
          api.sendCaptureError({ code: 'KWS_MICROPHONE_ERROR', message: error?.message ?? String(error) });
        }
      };
    } catch (error) {
      if (token !== wakeToken) return;
      if (wakeListener) stopWakeListening();
      else {
        for (const track of stream.getTracks()) track.stop();
        context?.close().catch(() => {});
      }
      api.sendCaptureError({ code: 'KWS_SETUP_FAILED', message: error?.message ?? String(error) });
    }
  }

  function stopPlayback() {
    const active = playback;
    playback = null;
    if (!active) return;
    captions?.stop();
    const { context, interruptGain } = active;
    if (!active.sources.size || context.state === 'closed') {
      context.close().catch(() => {});
      return;
    }
    const now = context.currentTime;
    const stopAt = now + FADE_SECONDS;
    // Use a separate gain so a stop cannot rewrite a fade already in flight.
    interruptGain.gain.setValueAtTime(1, now);
    interruptGain.gain.linearRampToValueAtTime(0, stopAt);
    for (const source of active.sources) {
      try { source.stop(stopAt); } catch { /* source may already have ended */ }
    }
    active.sources.clear();
    // Closing the device immediately would discard the scheduled ramp.
    setTimeout(() => { context.close().catch(() => {}); }, 60);
  }

  function notifyAudioEnded(active) {
    if (playback !== active || active.notified) return;
    active.notified = true;
    playback = null;
    captions?.stop();
    active.context.close().catch(() => {});
    api.sendAudioEnded(active.streamId, { gaps: active.gaps, maxGapMs: active.maxGapMs });
  }

  function finishPlaybackIfReady(active) {
    if (playback !== active || !active.ended || active.notified) return;
    if (!active.lastSource) {
      stopPlayback();
      api.sendAudioError({ streamId: active.streamId, code: 'EMPTY_AUDIO', message: '没有可播放的音频' });
    } else if (!active.sources.has(active.lastSource)) notifyAudioEnded(active);
  }

  function schedulePcmChunk(message) {
    try {
      let bytes = decodeBase64ToBytes(message.bytesBase64);
      const providerRate = Number(message.sampleRate);
      if (!Number.isFinite(providerRate) || providerRate <= 0) throw new Error('invalid sampleRate');
      const streamId = String(message.streamId);
      if (!playback || playback.streamId !== streamId || playback.sampleRate !== providerRate) {
        stopPlayback();
        // Match the PCM rate so adjacent buffers share one sample clock.
        const context = new (window.AudioContext ?? window.webkitAudioContext)({ sampleRate: providerRate });
        const output = context.createGain();
        output.gain.value = 0;
        const interruptGain = context.createGain();
        output.connect(interruptGain);
        interruptGain.connect(context.destination);
        context.resume().catch((error) => {
          if (playback?.context !== context) return;
          stopPlayback();
          api.sendAudioError({ streamId, code: 'AUDIO_RESUME_FAILED', message: String(error) });
        });
        playback = {
          streamId,
          sampleRate: providerRate,
          context,
          output,
          interruptGain,
          runStart: 0,
          gaps: 0,
          maxGapMs: 0,
          tailFadeAt: 0,
          nextStartTime: 0,
          sources: new Set(),
          lastSource: null,
          ended: false,
          notified: false,
          pendingOddByte: null,
        };
      }
      const active = playback;
      if (message.caption) active.pendingCaption = message.caption;
      if (active.pendingOddByte !== null) {
        const joined = new Uint8Array(1 + bytes.length);
        joined[0] = active.pendingOddByte;
        joined.set(bytes, 1);
        bytes = joined;
        active.pendingOddByte = null;
      }
      if (bytes.length % 2 === 1) {
        active.pendingOddByte = bytes[bytes.length - 1];
        bytes = bytes.subarray(0, bytes.length - 1);
      }
      const sampleCount = bytes.length / 2;
      if (sampleCount === 0) return;
      const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
      const buffer = active.context.createBuffer(1, sampleCount, providerRate);
      const channel = buffer.getChannelData(0);
      for (let index = 0; index < sampleCount; index += 1) {
        channel[index] = view.getInt16(index * 2, true) / 0x8000;
      }
      const source = active.context.createBufferSource();
      source.buffer = buffer;
      const start = queueAudio(active, source, sampleCount);
      captions?.append(active.context, start, active.nextStartTime, active.pendingCaption);
      active.pendingCaption = undefined;
      active.sources.add(source);
      active.lastSource = source;
      source.onended = () => {
        if (!active.sources.delete(source) || playback !== active) return;
        if (active.lastSource === source) finishPlaybackIfReady(active);
      };
    } catch (error) {
      stopPlayback();
      api.sendAudioError({ streamId: String(message.streamId), code: 'AUDIO_PLAYBACK_FAILED', message: error?.message ?? String(error) });
    }
  }

  function markAudioEnd(message) {
    const active = playback;
    if (!active || active.streamId !== String(message.streamId)) return;
    active.ended = true;
    captions?.finish();
    finishPlaybackIfReady(active);
  }

  const unsubscribe = api.onMessage((message) => {
    if (message === null || typeof message !== 'object') return;
    if (message.type === 'state') {
      applyState(message.state, typeof message.detail === 'string' ? message.detail : undefined);
    } else if (message.type === 'capture-start') {
      startCapture(message.options ?? {});
    } else if (message.type === 'capture-yield') {
      yieldWhenQuiet = true;
    } else if (message.type === 'capture-cancel') {
      cancelCapture();
    } else if (message.type === 'capture-finish') {
      finishCapture('manual');
    } else if (message.type === 'wake-start') {
      startWakeListening();
    } else if (message.type === 'wake-stop') {
      stopWakeListening();
    } else if (message.type === 'audio-chunk') {
      schedulePcmChunk(message);
    } else if (message.type === 'audio-end') {
      markAudioEnd(message);
    } else if (message.type === 'audio-stop') {
      stopPlayback();
    }
  });

  api.getState().then((state) => {
    if (state?.state) applyState(state.state);
  }).catch(() => {});

  return {
    dispose() {
      cancelCapture();
      stopWakeListening();
      stopPlayback();
      unsubscribe?.();
    },
  };
}
