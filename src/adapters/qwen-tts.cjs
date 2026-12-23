'use strict';

const { randomUUID } = require('node:crypto');
const ws = require('ws');
const { speechSpeed } = require('./speech-speed.cjs');

const errors = {
  QWEN_AUTH: '千问语音鉴权失败，请检查北京地域密钥和业务空间。',
  QWEN_RATE: '千问语音服务已限流或额度不足。',
  QWEN_TIMEOUT: '千问语音服务响应超时。',
  QWEN_NETWORK: '无法连接千问语音服务或连接已中断。',
  QWEN_FAILED: '千问语音合成失败。',
};

function failure(code) {
  // Never relay the original exception, response body, request or close reason.
  return Object.assign(new Error(errors[code]), { code });
}

function classify(value, fallback = 'QWEN_FAILED') {
  const code = String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (/^(401|403)$|auth|apikey|forbidden|accessdenied|permission/.test(code)) return 'QWEN_AUTH';
  if (/^429$|ratelimit|quota|throttl|exceeded|toomany/.test(code)) return 'QWEN_RATE';
  if (/^(408|504)$|timeout|timedout/.test(code)) return 'QWEN_TIMEOUT';
  return fallback;
}

// Keep a single connection, but commit one short phrase at a time. Choosing
// boundaries by code point avoids invalid UTF-16 in supplementary characters.
function* segments(text) {
  const phrase = [];
  for (const char of text) {
    phrase.push(char);
    if (phrase.length < 240) continue;
    let end = phrase.length;
    while (end > 120 && !/[\s。！？；，、.!?,;:]/u.test(phrase[end - 1])) end--;
    const section = phrase.splice(0, end > 120 ? end : phrase.length).join('');
    if (section.trim()) yield section;
  }
  const tail = phrase.join('');
  if (tail.trim()) yield tail;
}

// https://help.aliyun.com/zh/model-studio/interactive-process-of-qwen-tts-realtime-synthesis
// https://help.aliyun.com/zh/model-studio/realtime-websocket-python-sdk-qwen-tts-realtime
async function* synthesizeQwen(text, { apiKey, voice = 'Cherry', workspaceId = '', signal, speed } = {}) {
  if (typeof text !== 'string' || typeof voice !== 'string' || !voice.trim()) throw failure('QWEN_FAILED');
  if (!text.trim()) return;
  const cancelled = () => Object.assign(failure('QWEN_FAILED'), { name: 'AbortError', message: '已取消千问语音播报。' });
  if (signal?.aborted) throw cancelled();
  if (typeof apiKey !== 'string' || !/^[\x21-\x7e]+$/.test(apiKey)
    || typeof workspaceId !== 'string'
    || (workspaceId && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(workspaceId))) {
    throw failure('QWEN_AUTH');
  }
  const host = workspaceId ? workspaceId + '.cn-beijing.maas.aliyuncs.com' : 'dashscope.aliyuncs.com';
  const url = 'wss://' + host + '/api-ws/v1/realtime?model=qwen3-tts-flash-realtime';
  speed = speechSpeed(speed);
  const sections = segments(text);
  const queue = [];
  let queuedBytes = 0;
  let carry = null;
  let received = false;
  let phase = 'connecting';
  let error;
  let timer;
  let wake;
  let socket;
  try {
    socket = new ws.WebSocket(url, {
      headers: { Authorization: 'Bearer ' + apiKey },
      followRedirects: false,
      perMessageDeflate: false,
      maxPayload: 2 * 1024 * 1024,
    });
  } catch {
    throw failure('QWEN_NETWORK');
  }

  function finish(reason) {
    if (phase === 'closed') return;
    phase = 'closed';
    error = reason;
    clearTimeout(timer);
    if (reason) socket.terminate();
    wake?.();
  }
  function watchdog() {
    clearTimeout(timer);
    timer = setTimeout(() => finish(failure('QWEN_TIMEOUT')), 30000);
  }
  const abort = () => finish(cancelled());
  function send(type, body) {
    socket.send(JSON.stringify({ event_id: randomUUID(), type, ...body }));
  }
  function nextSection() {
    const { value, done } = sections.next();
    if (done) {
      phase = 'finishing';
      send('session.finish');
    } else {
      phase = 'speaking';
      received = false;
      send('input_text_buffer.append', { text: value });
      send('input_text_buffer.commit');
    }
  }
  function receive(data) {
    if (phase === 'closed') return;
    try {
      const event = JSON.parse(data.toString());
      switch (event.type) {
        case 'error':
          return finish(failure(classify(event.error?.code ?? event.code)));
        case 'session.updated':
          if (phase !== 'configuring' || (event.session?.sample_rate != null && event.session.sample_rate !== 24000)
            || (event.session?.response_format && event.session.response_format !== 'pcm')) {
            return finish(failure('QWEN_FAILED'));
          }
          nextSection();
          break;
        case 'response.audio.delta': {
          if (phase !== 'speaking' || typeof event.delta !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(event.delta)) {
            return finish(failure('QWEN_FAILED'));
          }
          let pcm = Buffer.from(event.delta, 'base64');
          if (!pcm.length || queuedBytes + pcm.length > 8 * 1024 * 1024) return finish(failure('QWEN_FAILED'));
          if (carry !== null) pcm = Buffer.concat([carry, pcm]);
          carry = pcm.length % 2 ? pcm.subarray(-1) : null;
          const len = pcm.length - (carry ? 1 : 0);
          for (let offset = 0; offset < len; offset += 32768) {
            queue.push(pcm.subarray(offset, Math.min(len, offset + 32768)));
          }
          queuedBytes += len;
          if (len) received = true;
          wake?.();
          break;
        }
        case 'response.done':
          if (phase !== 'speaking' || !received || carry || (event.response?.status && event.response.status !== 'completed')) {
            return finish(failure(classify(event.response?.status_details?.error?.code)));
          }
          nextSection();
          break;
        case 'session.finished':
          return finish(phase === 'finishing' ? undefined : failure('QWEN_FAILED'));
        default:
          return;
      }
      watchdog();
    } catch {
      finish(failure('QWEN_FAILED'));
    }
  }

  socket.on('error', cause => finish(failure(classify(cause?.code, 'QWEN_NETWORK'))));
  socket.on('unexpected-response', (_request, response) => {
    response.destroy();
    finish(failure(classify(response.statusCode, 'QWEN_NETWORK')));
  });
  socket.on('close', () => finish(failure('QWEN_NETWORK')));
  socket.on('message', receive);
  socket.once('open', () => {
    if (phase !== 'connecting') return;
    phase = 'configuring';
    try {
      send('session.update', { session: {
        mode: 'commit', voice, language_type: 'Auto', response_format: 'pcm', sample_rate: 24000, speech_rate: speed,
      } });
    } catch {
      finish(failure('QWEN_NETWORK'));
    }
  });
  signal?.addEventListener('abort', abort, { once: true });
  watchdog();
  try {
    while (true) {
      if (signal?.aborted) throw cancelled();
      if (error) throw error;
      if (queue.length) {
        const chunk = queue.shift();
        queuedBytes -= chunk.length;
        yield chunk;
      } else if (phase === 'closed') return;
      else await new Promise(resolve => { wake = resolve; });
    }
  } finally {
    signal?.removeEventListener('abort', abort);
    clearTimeout(timer);
    if (phase !== 'closed') {
      phase = 'closed';
      socket.terminate();
    } else if (!error) socket.close();
  }
}

module.exports = { synthesizeQwen };
