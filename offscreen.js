let audioContext = null;
let streamState = null;
let masterGain = null;
let outputGain = null;
let volume = 0.8;

function ensureAudio() {
  if (!audioContext) {
    audioContext = new AudioContext({ sampleRate: 24000 });
    masterGain = audioContext.createGain();
    masterGain.gain.value = volume;
    outputGain = audioContext.createGain();
    outputGain.gain.value = 1;
    outputGain.connect(masterGain);
    masterGain.connect(audioContext.destination);
  }
  return audioContext;
}
function resolveFinishIfReady(state) {
  if (!state || !state.finished || state.pending > 0 || state.tail) return;
  const resolvers = state.finishResolvers.splice(0);
  resolvers.forEach(resolve => resolve({ ok: true }));
}
function stopStream() {
  const state = streamState;
  streamState = null;
  if (!state) return;
  state.finished = true;
  for (const entry of state.sources) {
    try { entry.source.onended = null; entry.source.stop(); } catch {}
    try { entry.source.disconnect(); } catch {}
    try { entry.gain.disconnect(); } catch {}
  }
  state.sources.clear();
  state.tail = null;
  state.pending = 0;
  state.finishResolvers.splice(0).forEach(resolve => resolve({ ok: false, error: "播放任务已停止，缓冲区已清空。" }));
}
function setVolume(value) {
  volume = Math.max(0, Math.min(1, Number(value) || 0));
  if (audioContext && masterGain) masterGain.gain.setTargetAtTime(volume, audioContext.currentTime, 0.015);
}
function rampOutputTo(value, durationSeconds) {
  if (!audioContext || !outputGain) return;
  const now = audioContext.currentTime;
  const param = outputGain.gain;
  try { param.cancelAndHoldAtTime(now); }
  catch { param.cancelScheduledValues(now); param.setValueAtTime(param.value, now); }
  param.linearRampToValueAtTime(value, now + durationSeconds);
}
function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
async function interruptStream() {
  if (!audioContext || audioContext.state === "closed" || !streamState) {
    stopStream();
    return { ok: true, skipped: true };
  }
  // 只在用户主动打断时对总输出做短淡出；正常段落播放不增加额外静音。
  rampOutputTo(0, 0.018);
  await delay(22);
  stopStream();
  // 淡出完成后再留 100 ms 真正静音，避免旧缓冲与新段交叠。
  await delay(100);
  if (audioContext.state !== "closed") {
    try { await audioContext.suspend(); } catch {}
    if (outputGain) {
      const now = audioContext.currentTime;
      outputGain.gain.cancelScheduledValues(now);
      outputGain.gain.setValueAtTime(1, now);
    }
  }
  return { ok: true };
}
function scheduleBuffer(state, samples, fadeIn = false, fadeOut = false) {
  if (!samples?.length) return;
  const ctx = ensureAudio();
  const audioBuffer = ctx.createBuffer(1, samples.length, 24000);
  audioBuffer.copyToChannel(samples, 0);
  const source = ctx.createBufferSource();
  const envelope = ctx.createGain();
  source.buffer = audioBuffer;
  source.connect(envelope);
  envelope.connect(outputGain || masterGain);
  const startAt = Math.max(state.nextStartTime, ctx.currentTime + (state.firstScheduled ? 0.025 : 0.04));
  const endAt = startAt + audioBuffer.duration;
  const param = envelope.gain;
  const fadeInSeconds = fadeIn ? Math.min(0.018, audioBuffer.duration * 0.5) : 0;
  const fadeOutSeconds = fadeOut ? Math.min(0.025, audioBuffer.duration * 0.5) : 0;
  if (fadeIn) {
    param.setValueAtTime(0, startAt);
    param.linearRampToValueAtTime(1, startAt + fadeInSeconds);
  } else {
    param.setValueAtTime(1, startAt);
  }
  if (fadeOut) {
    const fadeOutStart = Math.max(startAt + fadeInSeconds, endAt - fadeOutSeconds);
    param.setValueAtTime(1, fadeOutStart);
    param.linearRampToValueAtTime(0, endAt);
  }
  state.nextStartTime = endAt;
  state.firstScheduled = true;
  state.pending++;
  const entry = { source, gain: envelope };
  state.sources.add(entry);
  source.onended = () => {
    try { source.disconnect(); } catch {}
    try { envelope.disconnect(); } catch {}
    state.sources.delete(entry);
    state.pending = Math.max(0, state.pending - 1);
    resolveFinishIfReady(state);
  };
  source.start(startAt);
}
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "OFFSCREEN_STREAM_START") {
    try {
      stopStream();
      const ctx = ensureAudio();
      streamState = {
        nextStartTime: ctx.currentTime + 0.04,
        sources: new Set(), pending: 0, finished: false,
        finishResolvers: [], carry: null, tail: null, firstScheduled: false
      };
      ctx.resume().then(() => sendResponse({ ok: true })).catch(error => sendResponse({ ok: false, error: error.message }));
    } catch (error) { sendResponse({ ok: false, error: error.message }); }
    return true;
  }
  if (msg.type === "OFFSCREEN_PCM_CHUNK") {
    try {
      if (!streamState || streamState.finished) throw new Error("流式播放器尚未启动或已经结束。");
      const state = streamState;
      const binary = atob(msg.audioData || "");
      const bytes = new Uint8Array(binary.length + (state.carry ? 1 : 0));
      let offset = 0;
      if (state.carry) { bytes[0] = state.carry[0]; offset = 1; state.carry = null; }
      for (let i = 0; i < binary.length; i++) bytes[offset + i] = binary.charCodeAt(i);
      if (bytes.length % 2) state.carry = bytes.slice(bytes.length - 1);
      const usableLength = bytes.length - (bytes.length % 2);
      if (usableLength) {
        const samples16 = new Int16Array(bytes.buffer, bytes.byteOffset, usableLength / 2);
        const samples = new Float32Array(samples16.length);
        for (let i = 0; i < samples16.length; i++) samples[i] = samples16[i] / 32768;
        // 只保留末尾约 25 ms 的样本，而不是整块；流结束时再平滑淡出，延迟增加极小。
        const tailLength = Math.round(24000 * 0.025);
        let combined = samples;
        if (state.tail?.length) {
          combined = new Float32Array(state.tail.length + samples.length);
          combined.set(state.tail, 0);
          combined.set(samples, state.tail.length);
        }
        const readyLength = Math.max(0, combined.length - tailLength);
        if (readyLength > 0) scheduleBuffer(state, combined.subarray(0, readyLength), !state.firstScheduled, false);
        state.tail = combined.slice(readyLength);
      }
      sendResponse({ ok: true });
    } catch (error) { sendResponse({ ok: false, error: `PCM 播放失败：${error?.message || error}` }); }
    return false;
  }
  if (msg.type === "OFFSCREEN_STREAM_FINISH") {
    if (!streamState) { sendResponse({ ok: false, error: "没有活动的流式播放任务。" }); return false; }
    const state = streamState;
    state.carry = null;
    if (state.tail) {
      scheduleBuffer(state, state.tail, !state.firstScheduled, true);
      state.tail = null;
    }
    state.finished = true;
    if (state.pending === 0) sendResponse({ ok: true });
    else state.finishResolvers.push(sendResponse);
    return true;
  }
  if (msg.type === "OFFSCREEN_SET_VOLUME") {
    setVolume(msg.volume);
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === "OFFSCREEN_PAUSE") {
    if (!audioContext || audioContext.state === "suspended" || audioContext.state === "closed") { sendResponse({ ok: true }); return false; }
    (async () => {
      rampOutputTo(0, 0.018);
      await delay(22);
      await audioContext.suspend();
      if (outputGain && audioContext.state !== "closed") {
        const now = audioContext.currentTime;
        outputGain.gain.cancelScheduledValues(now);
        outputGain.gain.setValueAtTime(1, now);
      }
      return { ok: true };
    })().then(sendResponse).catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (msg.type === "OFFSCREEN_INTERRUPT") {
    interruptStream().then(sendResponse).catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (msg.type === "OFFSCREEN_RESUME") {
    if (!audioContext || audioContext.state === "closed" || !streamState) {
      sendResponse({ ok: true, needsStreamStart: true });
      return false;
    }
    audioContext.resume().then(() => sendResponse({ ok: true })).catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (msg.type === "OFFSCREEN_STOP") {
    stopStream();
    if (!audioContext || audioContext.state === "suspended" || audioContext.state === "closed") { sendResponse({ ok: true }); return false; }
    audioContext.suspend().then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: true }));
    return true;
  }
  return false;
});
