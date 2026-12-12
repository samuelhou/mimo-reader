let currentJob = 0;
// 独立于 currentJob：Service Worker hydration 会重建 currentJob，但不代表用户启动了新任务。
let taskGeneration = 0;
let activeController = null;
let stopped = true;
let logWriteQueue = Promise.resolve();
let checkpointWriteQueue = Promise.resolve();
let activeSettings = null;
let liveSettingsRevision = 0;
let activeParts = null;
let activePartIndex = -1; // 当前实际进入 TTS 流程的片段索引
let targetPartIndex = -1; // 唯一权威朗读目标；导航、高亮与恢复均以此为准
let pendingNavigation = null;
let isPaused = false;
let activeStartSelectionSignature = null;
let activeTaskTabId = null;
let audioInterruptPromise = Promise.resolve();
let pauseWaiters = [];
let pauseRecoveryRequested = false;
let pausedPartIndex = -1;
let activePartPlaybackComplete = false;
let workerRestoredTask = false;
let taskHydrationPromise = null;

// 片段合成的结果语义。所有路径都必须显式返回其中一个值，不允许用 undefined
// 隐式表示“正常完成”，否则调用方会把取消、失效误判为播放完成并跳过片段。
const STREAM_RESULT = Object.freeze({
  COMPLETED: "COMPLETED",
  NAVIGATE: "NAVIGATE",
  RESTART: "RESTART",
  PAUSE_RESTART: "PAUSE_RESTART",
  CANCELLED: "CANCELLED"
});

// 暂停等待的结果语义，调用方必须分别处理：
// RESUMED —— 已恢复（或本来就没有暂停），可以正常继续；
// SETTINGS —— 等待期间设置版本变化，需要用最新设置重新生成当前片段，但任务仍然有效；
// PAUSE_RESTART —— 播放器被回收后的恢复流程要求重新请求当前片段；
// CANCELLED —— 任务已停止或代际已失效。
const WAIT_RESULT = Object.freeze({
  RESUMED: "RESUMED",
  SETTINGS: "SETTINGS",
  PAUSE_RESTART: "PAUSE_RESTART",
  CANCELLED: "CANCELLED"
});

const TTS_RETRY = Object.freeze({ maxRetries: 2, delaysMs: [1000, 2000], headersTimeoutMs: 30000, firstAudioTimeoutMs: 45000, streamIdleTimeoutMs: 30000, totalTimeoutMs: 120000 });
function makeTtsError(message, code, extra = {}) {
  const error = new Error(message);
  error.ttsCode = code;
  Object.assign(error, extra);
  return error;
}
function retryAfterMs(response) {
  const value = response.headers?.get?.("Retry-After");
  if (!value) return null;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? Math.min(120000, ms) : null;
}
function isRetryableTtsError(error) {
  if (["EMPTY_AUDIO", "HEADERS_TIMEOUT", "FIRST_AUDIO_TIMEOUT", "STREAM_IDLE_TIMEOUT", "TOTAL_TIMEOUT", "NETWORK"].includes(error?.ttsCode)) return true;
  if (error?.status === 408 || error?.status === 429 || [500, 502, 503, 504].includes(error?.status)) return true;
  return error instanceof TypeError && /fetch|network|load/i.test(error.message || "");
}
let retryDelayCancel = null;
function retryDelay(ms) {
  return new Promise(resolve => {
    const timer = setTimeout(() => { retryDelayCancel = null; resolve(true); }, ms);
    retryDelayCancel = () => { clearTimeout(timer); retryDelayCancel = null; resolve(false); };
  });
}
function cancelRetryDelay() { retryDelayCancel?.(); }

function wakePauseWaiters() {
  const waiters = pauseWaiters.splice(0);
  waiters.forEach(resolve => resolve());
}

async function waitUntilResumed(job, settingsRevision = liveSettingsRevision) {
  // 设置版本变化不会让任务失效，所以它必须跳出等待并交给调用方判断，而不是当作取消。
  while (isPaused && !stopped && job === currentJob && !pauseRecoveryRequested && settingsRevision === liveSettingsRevision) {
    await new Promise(resolve => pauseWaiters.push(resolve));
  }
  if (stopped || job !== currentJob) return WAIT_RESULT.CANCELLED;
  if (pauseRecoveryRequested) return WAIT_RESULT.PAUSE_RESTART;
  if (settingsRevision !== liveSettingsRevision) return WAIT_RESULT.SETTINGS;
  return WAIT_RESULT.RESUMED;
}

function requestAudioInterrupt() {
  audioInterruptPromise = chrome.runtime.sendMessage({ type: "OFFSCREEN_INTERRUPT" }).catch(error => {
    addLog(`音频平滑中断失败：${error?.message || error}`);
    return { ok: false };
  });
  return audioInterruptPromise;
}

function enqueueLogOperation(operation) {
  // 所有日志读改写（包括清空）共用一条队列，避免 reset 与 addLog 交错覆盖。
  logWriteQueue = logWriteQueue.then(operation).catch(error => {
    console.warn("MiMo Reader log write failed:", error);
  });
  return logWriteQueue;
}
function addLog(message) {
  const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  return enqueueLogOperation(async () => {
    const stored = await chrome.storage.local.get("logs");
    const logs = Array.isArray(stored.logs) ? stored.logs : [];
    logs.push({ time, message: String(message) });
    await chrome.storage.local.set({ logs: logs.slice(-2000) });
  });
}
function resetLogs() {
  return enqueueLogOperation(() => chrome.storage.local.set({ logs: [] }));
}
async function setStatus(status, detail = "") {
  await chrome.storage.local.set({ lastStatus: status });
  await addLog(`状态：${status}${detail ? `；${detail}` : ""}`);
}
function settingsForCheckpoint(settings) {
  const { apiKey, ...safeSettings } = settings || {};
  return safeSettings;
}
async function persistActiveTask() {
  if (!activeSettings || !Array.isArray(activeParts) || !Number.isInteger(activeTaskTabId)) return false;
  const checkpoint = {
    version: 1,
    tabId: activeTaskTabId,
    settings: settingsForCheckpoint(activeSettings),
    parts: activeParts,
    activePartIndex,
    targetPartIndex,
    pausedPartIndex,
    isPaused,
    activePartPlaybackComplete,
    activeStartSelectionSignature,
    updatedAt: Date.now()
  };
  const write = checkpointWriteQueue.then(() => chrome.storage.session.set({ mimoActiveTask: checkpoint }));
  checkpointWriteQueue = write.catch(error => {
    console.warn("MiMo Reader checkpoint write failed:", error);
    addLog(`朗读检查点保存失败：${error?.message || error}`);
  });
  await checkpointWriteQueue;
  return true;
}
async function clearPersistedTask() {
  const removal = checkpointWriteQueue.then(() => chrome.storage.session.remove("mimoActiveTask"));
  checkpointWriteQueue = removal.catch(error => {
    console.warn("MiMo Reader checkpoint clear failed:", error);
    addLog(`清除朗读检查点失败：${error?.message || error}`);
  });
  await checkpointWriteQueue;
}
async function ensureTaskHydrated() {
  if (activeSettings && !stopped) return;
  if (taskHydrationPromise) return taskHydrationPromise;
  taskHydrationPromise = (async () => {
    const stored = await chrome.storage.session.get("mimoActiveTask");
    const task = stored.mimoActiveTask;
    if (!task || task.version !== 1 || !Array.isArray(task.parts) || !task.parts.length || !Number.isInteger(task.tabId)) return;
    const local = await chrome.storage.local.get("apiKey");
    const apiKey = String(local.apiKey || "").trim();
    if (!apiKey) {
      await clearPersistedTask();
      await addLog("发现未完成的朗读任务，但本机没有 API Key；已放弃恢复检查点。");
      return;
    }
    currentJob++;
    activeController = null;
    stopped = false;
    activeSettings = { ...task.settings, apiKey };
    activeParts = task.parts;
    activePartIndex = Number.isInteger(task.activePartIndex) ? task.activePartIndex : 0;
    targetPartIndex = Number.isInteger(task.targetPartIndex) ? task.targetPartIndex : (Number.isInteger(task.pausedPartIndex) ? task.pausedPartIndex : activePartIndex);
    pausedPartIndex = Number.isInteger(task.pausedPartIndex) ? task.pausedPartIndex : activePartIndex;
    activePartPlaybackComplete = !!task.activePartPlaybackComplete;
    activeStartSelectionSignature = task.activeStartSelectionSignature || null;
    activeTaskTabId = task.tabId;
    pendingNavigation = null;
    pauseRecoveryRequested = false;
    isPaused = true;
    workerRestoredTask = true;
    await chrome.storage.local.set({ isPaused: true, isReading: true, activeTabId: activeTaskTabId });
    await addLog(`已从 storage.session 恢复朗读任务检查点（${activeParts.length} 个 TTS 片段）；后台原网络流已丢失，等待用户恢复后从当前未完成片段重新请求。`);
  })().finally(() => { taskHydrationPromise = null; });
  return taskHydrationPromise;
}
async function hasOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [chrome.runtime.getURL("offscreen.html")]
  });
  return contexts.length > 0;
}
let offscreenCreating = null;
async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (!offscreenCreating) {
    offscreenCreating = chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["AUDIO_PLAYBACK"],
      justification: "Play streamed MiMo TTS audio."
    }).finally(() => { offscreenCreating = null; });
  }
  await offscreenCreating;
}
async function resumePausedTask() {
  if (workerRestoredTask) {
    const resumeAt = activePartPlaybackComplete
      ? Math.min(activeParts.length, targetPartIndex + (targetPartIndex === activePartIndex ? 1 : 0))
      : Math.max(0, targetPartIndex >= 0 ? targetPartIndex : (pausedPartIndex >= 0 ? pausedPartIndex : activePartIndex));
    const tabId = activeTaskTabId;
    const settings = { ...activeSettings };
    const parts = activeParts;
    workerRestoredTask = false;
    currentJob++;
    const job = currentJob;
    activeController = null;
    stopped = false;
    isPaused = false;
    pauseRecoveryRequested = false;
    pausedPartIndex = resumeAt;
    activePartIndex = resumeAt;
    targetPartIndex = resumeAt;
    activePartPlaybackComplete = false;
    await chrome.storage.local.set({ isPaused: false, isReading: true, activeTabId: tabId });
    await persistActiveTask();
    await addLog(`后台已重启；重新初始化播放器，从第 ${Math.min(resumeAt + 1, parts.length)}/${parts.length} 个 TTS 片段恢复。`);
    runReading({ settings, tabId, partsOverride: parts, resumeAt, preserveLogs: true }, job)
      .catch(error => handleTaskFailure(job, tabId, error));
    return;
  }
  let needsRestart = !(await hasOffscreen());
  if (!needsRestart) {
    try {
      const resumed = await chrome.runtime.sendMessage({ type: "OFFSCREEN_RESUME" });
      if (!resumed?.ok) throw new Error(resumed?.error || "恢复播放器失败。");
      needsRestart = !!resumed.needsStreamStart;
    } catch (error) {
      // Offscreen 可能恰好在检查与发消息之间被 Chrome 回收。
      if (await hasOffscreen().catch(() => false)) throw error;
      needsRestart = true;
    }
  }
  if (needsRestart) {
    await ensureOffscreen();
    await chrome.runtime.sendMessage({ type: "OFFSCREEN_SET_VOLUME", volume: Number(activeSettings?.volume ?? 80) / 100 });
    // 只中止并重播当前尚未完成的 TTS 子片段；已完成的片段不会重复。
    pauseRecoveryRequested = !!activeController && !activePartPlaybackComplete;
    const restartAt = pauseRecoveryRequested ? (targetPartIndex >= 0 ? targetPartIndex : (pausedPartIndex >= 0 ? pausedPartIndex : activePartIndex)) : (targetPartIndex >= 0 ? targetPartIndex + (activePartPlaybackComplete && targetPartIndex === activePartIndex ? 1 : 0) : activePartIndex + (activePartPlaybackComplete ? 1 : 0));
    await addLog(`暂停期间 Offscreen 播放器已被 Chrome 回收；${pauseRecoveryRequested ? `将重新请求当前第 ${restartAt + 1} 个 TTS 片段。` : "当前片段已完成，将从下一片段继续。"}`);
    if (pauseRecoveryRequested) activeController?.abort();
  }
  isPaused = false;
  wakePauseWaiters();
  await chrome.storage.local.set({ isPaused: false });
  await persistActiveTask();
  if (!needsRestart) await addLog("用户恢复播放；原播放器及音频队列仍在，继续原队列。");
}
function splitParagraphs(paragraphs, maxChars, baseParagraphIndex = 0) {
  const out = [];
  paragraphs.forEach((paragraph, paragraphIndex) => {
    let rest = String(paragraph || "").trim();
    while (rest.length > maxChars) {
      const marks = ["。", "！", "？", "；", "，", "、", ".", "!", "?", ";", ","];
      let cut = Math.max(...marks.map(mark => rest.lastIndexOf(mark, maxChars - 1)));
      if (cut < Math.floor(maxChars * 0.55)) cut = maxChars;
      else cut += 1;
      const text = rest.slice(0, cut).trim();
      if (text) out.push({ text, paragraphIndex: baseParagraphIndex + paragraphIndex });
      rest = rest.slice(cut).trim();
    }
    if (rest) out.push({ text: rest, paragraphIndex: baseParagraphIndex + paragraphIndex });
  });
  return out;
}
function buildReadingParts(paragraphs, requestedStart = 0, startOffset = 0) {
  // 保留选区之前的正文片段用于“上一段”导航；选区偏移只作用于本次初始起读段。
  const start = Math.max(0, Math.min(Math.max(0, paragraphs.length - 1), Number(requestedStart) || 0));
  const prefixParts = splitParagraphs(paragraphs.slice(0, start), 3000, 0);
  const initialParagraphs = paragraphs.slice(start);
  const offset = Math.max(0, Number(startOffset) || 0);
  if (initialParagraphs.length && offset > 0) initialParagraphs[0] = String(initialParagraphs[0] || "").slice(offset);
  const initialParts = splitParagraphs(initialParagraphs, 3000, start);
  return { parts: [...prefixParts, ...initialParts], startIndex: prefixParts.length };
}
async function highlight(tabId, paragraphIndex) {
  if (!Number.isInteger(tabId)) return;
  try { await chrome.tabs.sendMessage(tabId, { type: "MIMO_HIGHLIGHT", paragraphIndex }); }
  catch { /* Restricted pages may not permit content scripts. */ }
}
function selectionSignature(data) {
  if (!Number.isInteger(data?.selectedParagraphIndex) || data.selectedParagraphIndex < 0) return null;
  return `${data.selectedParagraphIndex}:${Math.max(0, Number(data.selectedOffset) || 0)}:${String(data.selectedText || "")}`;
}
async function extractFromTab(tabId, options = {}) {
  const message = { type: "MIMO_EXTRACT", ignoreSelection: !!options.ignoreSelection, selectionText: options.selectionText || "", preserveHighlight: !!options.preserveHighlight };
  let response;
  try { response = await chrome.tabs.sendMessage(tabId, message); }
  catch {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
    response = await chrome.tabs.sendMessage(tabId, message);
  }
  if (!response?.ok) throw new Error(response?.error || "网页正文提取失败。");
  return response.data;
}
async function handleTaskFailure(job, tabId, error) {
  if (job !== currentJob) return;
  stopped = true;
  activeController?.abort();
  wakePauseWaiters();
  await chrome.runtime.sendMessage({ type: "OFFSCREEN_STOP" }).catch(() => {});
  if (Number.isInteger(tabId)) {
    try { await chrome.tabs.sendMessage(tabId, { type: "MIMO_CLEAR_HIGHLIGHT" }); } catch {}
  }
  await chrome.storage.local.set({ isPaused: false, isReading: false, activeTabId: null });
  await setStatus("朗读失败", error?.message || String(error));
  await addLog("已保留当前 TTS 片段的朗读检查点；修复网络/API 问题后，可恢复并重新请求当前片段。");
  activeSettings = null;
  activeParts = null;
  activePartIndex = -1;
  targetPartIndex = -1;
  activePartPlaybackComplete = false;
  pauseRecoveryRequested = false;
  pausedPartIndex = -1;
  activeStartSelectionSignature = null;
  activeTaskTabId = null;
  workerRestoredTask = false;
  // 不清除 storage.session 检查点：下次打开扩展时可恢复到失败的当前片段。
}

async function launchReading(data, settings, tabId) {
  await ensureTaskHydrated();
  if (!settings?.apiKey) throw new Error("请先填写 MiMo API Key");
  if (!data?.paragraphs?.length) throw new Error("没有识别到可朗读正文");
  const replacingActiveTask = !!activeSettings && !stopped;
  // 从这里开始，新启动意图拥有独立代际；此前排队的旧页面生命周期事件不得清理新任务。
  taskGeneration++;
  cancelRetryDelay();
  await clearPersistedTask();
  activeController?.abort();
  currentJob++;
  wakePauseWaiters();
  const job = currentJob;
  if (replacingActiveTask) await requestAudioInterrupt();
  stopped = false;
  activeSettings = { ...settings };
  activeParts = null;
  activePartIndex = -1;
  targetPartIndex = -1;
  activePartPlaybackComplete = false;
  pauseRecoveryRequested = false;
  pausedPartIndex = -1;
  workerRestoredTask = false;
  pendingNavigation = null;
  isPaused = false;
  activeStartSelectionSignature = selectionSignature(data);
  activeTaskTabId = tabId;
  await chrome.storage.local.set({ isPaused: false, isReading: true, activeTabId: tabId });
  runReading({ data, settings: { ...settings }, tabId }, job).catch(error => handleTaskFailure(job, tabId, error));
  return { action: "started", fromSelection: !!activeStartSelectionSignature, job };
}
async function startFromTab(tabId, options = {}) {
  const stored = await chrome.storage.local.get(["apiKey", "voice", "volume", "prompt"]);
  const settings = {
    apiKey: String(stored.apiKey || "").trim(),
    voice: stored.voice || "Chloe",
    volume: stored.volume ?? 80,
    prompt: stored.prompt || ""
  };
  if (!settings.apiKey) throw new Error("请先在 MiMo Reader 中填写 API Key。");
  const data = await extractFromTab(tabId, {
    ignoreSelection: !!options.ignoreSelection,
    selectionText: options.selectionText || ""
  });
  const hasSelection = Number.isInteger(data.selectedParagraphIndex) && data.selectedParagraphIndex >= 0;
  settings.startPart = hasSelection ? data.selectedParagraphIndex + 1 : 1;
  settings.startOffset = hasSelection ? Math.max(0, Number(data.selectedOffset) || 0) : 0;
  return launchReading(data, settings, tabId);
}
async function primaryAction(tabId) {
  await ensureTaskHydrated();
  if (activeSettings && !stopped) {
    if (!isPaused) {
      isPaused = true;
      cancelRetryDelay();
      pausedPartIndex = targetPartIndex >= 0 ? targetPartIndex : activePartIndex;
      pauseRecoveryRequested = false;
      await chrome.storage.local.set({ isPaused: true });
      await persistActiveTask();
      const result = await chrome.runtime.sendMessage({ type: "OFFSCREEN_PAUSE" });
      if (!result?.ok) throw new Error(result?.error || "暂停失败");
      await addLog("用户暂停播放。");
      return { action: "paused" };
    }
    const data = await extractFromTab(tabId, { preserveHighlight: true });
    const signature = selectionSignature(data);
    if (signature && signature !== activeStartSelectionSignature) {
      const stored = await chrome.storage.local.get(["apiKey", "voice", "volume", "prompt"]);
      const settings = { apiKey: String(stored.apiKey || "").trim(), voice: stored.voice || "Chloe", volume: stored.volume ?? 80, prompt: stored.prompt || "" };
      settings.startPart = data.selectedParagraphIndex + 1;
      settings.startOffset = Math.max(0, Number(data.selectedOffset) || 0);
      await addLog("暂停期间检测到新的文字选区；从新选区重新开始朗读。");
      return { ...(await launchReading(data, settings, tabId)), action: "restarted" };
    }
    await resumePausedTask();
    return { action: "resumed" };
  }
  return startFromTab(tabId);
}
function findNavigationTarget(parts, baseIndex, direction) {
  if (!Array.isArray(parts) || !parts.length || !Number.isInteger(baseIndex) || baseIndex < 0 || baseIndex >= parts.length) return -1;
  const currentParagraph = parts[baseIndex].paragraphIndex;
  if (direction < 0) {
    for (let index = baseIndex - 1; index >= 0; index--) {
      if (parts[index].paragraphIndex < currentParagraph) return index;
    }
  } else {
    return parts.findIndex((part, index) => index > baseIndex && part.paragraphIndex > currentParagraph);
  }
  return -1;
}
async function navigateReading(direction) {
  if (!activeParts?.length || stopped) return { ok: false, error: "当前没有正在进行的朗读任务。" };
  // 连续导航以上一次用户选择的目标为基准，而不是仍在执行的旧 TTS 片段。
  const baseIndex = Number.isInteger(pendingNavigation) ? pendingNavigation
    : (Number.isInteger(targetPartIndex) && targetPartIndex >= 0 ? targetPartIndex : activePartIndex);
  const target = findNavigationTarget(activeParts, baseIndex, direction);
  if (target < 0) return { ok: false, error: direction < 0 ? "已经是开头段落。" : "已经是最后一段。" };

  pendingNavigation = target;
  cancelRetryDelay();
  targetPartIndex = target;
  pausedPartIndex = target;
  activePartPlaybackComplete = false;
  const paragraphIndex = activeParts[target].paragraphIndex;
  // 先同步改变播放意图并中断旧流；高亮、检查点随后分别更新。
  activeController?.abort();
  requestAudioInterrupt();
  wakePauseWaiters();
  // 高亮立即反映用户意图，不再等待下一段 TTS 返回首个音频块。
  await highlight(activeTaskTabId, paragraphIndex);
  await persistActiveTask();
  await addLog(`用户请求${direction < 0 ? "上一段" : "下一段"}；朗读目标更新为正文第 ${paragraphIndex + 1} 段。`);
  return { ok: true, target, paragraphIndex };
}
async function streamSynthesize(segment, settings, job, tabId, segmentIndex, total) {
  const requestSettingsRevision = liveSettingsRevision;
  await setStatus("正在连接 MiMo", `第 ${segmentIndex + 1}/${total} 段；${String(settings.prompt || "").trim() ? `已附加自然语言提示（${String(settings.prompt).trim().length} 字）` : "未设置自然语言提示"}；正在建立流式连接。`);
  if (pendingNavigation !== null && !stopped && job === currentJob) return STREAM_RESULT.NAVIGATE;
  const controller = new AbortController();
  activeController = controller;
  let timeoutKind = null;
  let totalTimeout = setTimeout(() => { timeoutKind = "TOTAL_TIMEOUT"; controller.abort(); }, TTS_RETRY.totalTimeoutMs);
  let headerTimeout = setTimeout(() => { timeoutKind = "HEADERS_TIMEOUT"; controller.abort(); }, TTS_RETRY.headersTimeoutMs);
  let firstAudioTimer = null;
  let idleTimer = null;
  let gotAudio = false;
  let reader = null;
  let response = null;
  const requestStartedAt = performance.now();
  let responseHeadersMs = null;
  try {
    const messages = [];
    const prompt = String(settings.prompt || "").trim();
    // MiMo TTS 的自然语言风格指令必须是 user 消息，朗读正文必须是 assistant 消息。
    if (prompt) messages.push({ role: "user", content: prompt });
    messages.push({ role: "assistant", content: segment.text });

    await addLog(`发送 TTS 请求（第 ${segmentIndex + 1}/${total} 条），正文：${segment.text}`);
    if (prompt) await addLog(`本次请求附带风格提示：${prompt}`);
    await setStatus("正在请求 MiMo", `第 ${segmentIndex + 1}/${total} 段；请求已发出，等待模型响应。`);
    response = await fetch("https://api.xiaomimimo.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "api-key": settings.apiKey },
      body: JSON.stringify({
        model: "mimo-v2.5-tts",
        messages,
        audio: { format: "pcm16", voice: settings.voice || "mimo_default" },
        stream: true
      }),
      signal: controller.signal
    });
    clearTimeout(headerTimeout); headerTimeout = null;
    responseHeadersMs = Math.round(performance.now() - requestStartedAt);
    await addLog(`MiMo 返回 HTTP 响应头（第 ${segmentIndex + 1}/${total} 条），耗时 ${responseHeadersMs} ms，状态码 ${response.status}；Content-Type：${response.headers.get("Content-Type") || "未知"}；Content-Length：${response.headers.get("Content-Length") || "未知"}。`);
    if (!response.ok) {
      const raw = await response.text();
      throw makeTtsError(`HTTP ${response.status}: ${raw.slice(0, 1200)}`, "HTTP", { status: response.status, retryAfterMs: retryAfterMs(response) });
    }
    if (!response.body) throw makeTtsError("浏览器没有提供可读取的流式响应体。", "EMPTY_AUDIO");

    const startResult = await chrome.runtime.sendMessage({ type: "OFFSCREEN_STREAM_START" });
    if (!startResult?.ok) throw new Error(startResult?.error || "播放器初始化失败。");
    if (isPaused) await chrome.runtime.sendMessage({ type: "OFFSCREEN_PAUSE" });
    await addLog(`播放器流已启动（第 ${segmentIndex + 1}/${total} 条）。`);
    await setStatus("MiMo 已响应，等待首个音频块", `第 ${segmentIndex + 1}/${total} 段；HTTP 响应头耗时 ${responseHeadersMs} ms。提示词：${prompt ? `已发送（${prompt.length} 字）` : "未设置"}。`);

    reader = response.body.getReader();
    firstAudioTimer = setTimeout(() => { if (!gotAudio) { timeoutKind = "FIRST_AUDIO_TIMEOUT"; controller.abort(); } }, TTS_RETRY.firstAudioTimeoutMs);
    const decoder = new TextDecoder();
    let receivedBytes = 0;
    let audioChunks = 0;
    let buffer = "";
    let dataLines = [];
    const processEvent = async rawData => {
      const dataText = rawData.trim();
      if (!dataText || dataText === "[DONE]") return;
      let packet;
      try { packet = JSON.parse(dataText); }
      catch { throw new Error(`无法解析 MiMo 流事件：${dataText.slice(0, 500)}`); }
      if (packet.error) throw new Error(packet.error.message || JSON.stringify(packet.error));
      const delta = packet?.choices?.[0]?.delta;
      const audio = delta?.audio;
      const encoded = typeof audio === "string" ? audio : audio?.data;
      if (!encoded) return;
      if ((await waitUntilResumed(job, requestSettingsRevision)) !== WAIT_RESULT.RESUMED) return;
      if (pendingNavigation !== null && pendingNavigation !== segmentIndex) throw Object.assign(new Error("朗读目标已切换。"), { name: "AbortError" });
      const result = await chrome.runtime.sendMessage({ type: "OFFSCREEN_PCM_CHUNK", audioData: encoded });
      if (!result?.ok) throw new Error(result?.error || "音频分块未能送达播放器。");
      audioChunks++;
      if (!gotAudio) {
        gotAudio = true;
        if (firstAudioTimer) { clearTimeout(firstAudioTimer); firstAudioTimer = null; }
        if (targetPartIndex === segmentIndex && pendingNavigation === null) await highlight(tabId, segment.paragraphIndex);
        const firstAudioMs = Math.round(performance.now() - requestStartedAt);
        await addLog(`收到首个音频块，开始播放流（第 ${segmentIndex + 1}/${total} 条）；请求至首块 ${firstAudioMs} ms。`);
        await setStatus("正在流式播放", `第 ${segmentIndex + 1}/${total} 段；请求至首个音频块 ${firstAudioMs} ms（响应头 ${responseHeadersMs} ms），已开始播放。`);
      }
    };
    const processLine = async line => {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
      else if (line === "" && dataLines.length) {
        const eventData = dataLines.join("\n");
        dataLines = [];
        await processEvent(eventData);
      }
    };

    while (true) {
      if (stopped || job !== currentJob) { try { await reader.cancel(); } catch {} return STREAM_RESULT.CANCELLED; }
      const readPromise = reader.read();
      const readTimeout = new Promise((_, reject) => {
        idleTimer = setTimeout(() => {
          timeoutKind = gotAudio ? "STREAM_IDLE_TIMEOUT" : "FIRST_AUDIO_TIMEOUT";
          controller.abort();
          reject(makeTtsError(gotAudio ? "等待后续音频块超时。" : "等待首个音频块超时。", timeoutKind));
        }, gotAudio ? TTS_RETRY.streamIdleTimeoutMs : TTS_RETRY.firstAudioTimeoutMs);
      });
      let readResult;
      try { readResult = await Promise.race([readPromise, readTimeout]); }
      finally { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } }
      const { value, done } = readResult;
      if (done) break;
      receivedBytes += value?.byteLength || 0;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";
      for (const line of lines) await processLine(line);
    }
    buffer += decoder.decode();
    if (buffer) await processLine(buffer);
    if (dataLines.length) await processEvent(dataLines.join("\n"));
    if (!gotAudio) {
      await addLog(`空音频响应诊断（第 ${segmentIndex + 1}/${total} 条）：HTTP ${response.status}；Content-Type ${response.headers.get("Content-Type") || "未知"}；接收流数据 ${receivedBytes} 字节；音频块 0 个。`);
      throw makeTtsError("MiMo 流式响应结束，但没有收到音频数据。", "EMPTY_AUDIO");
    }
    await addLog(`本条流结束统计（第 ${segmentIndex + 1}/${total} 条）：接收 ${receivedBytes} 字节，音频块 ${audioChunks} 个；首块等待 ${Math.round(performance.now() - requestStartedAt)} ms。`);
    const finish = await chrome.runtime.sendMessage({ type: "OFFSCREEN_STREAM_FINISH" });
    if (!finish?.ok) throw new Error(finish?.error || "流式音频播放未能正常结束。");
    await addLog(`本条 TTS 音频已播放结束（第 ${segmentIndex + 1}/${total} 条）。`);
    return STREAM_RESULT.COMPLETED;
  } catch (error) {
    if (pendingNavigation !== null && !stopped && job === currentJob) {
      pauseRecoveryRequested = false;
      await audioInterruptPromise;
      await addLog(`用户切换段落；结束当前请求，跳转至第 ${pendingNavigation + 1} 个朗读片段。`);
      return STREAM_RESULT.NAVIGATE;
    }
    if (requestSettingsRevision !== liveSettingsRevision && !stopped && job === currentJob) {
      pauseRecoveryRequested = false;
      await audioInterruptPromise;
      await addLog(`设置已更新，放弃旧请求并重新生成当前段（第 ${segmentIndex + 1}/${total} 条）。`);
      return STREAM_RESULT.RESTART;
    }
    if (pauseRecoveryRequested && !stopped && job === currentJob) {
      pauseRecoveryRequested = false;
      if (reader) { try { await reader.cancel(); } catch {} }
      await addLog(`旧 TTS 流已中止；从第 ${segmentIndex + 1}/${total} 个片段重新请求音频。`);
      return STREAM_RESULT.PAUSE_RESTART;
    }
    if (timeoutKind) throw makeTtsError(({HEADERS_TIMEOUT:"等待 MiMo 响应头超时。", FIRST_AUDIO_TIMEOUT:"等待 MiMo 首个音频块超时。", STREAM_IDLE_TIMEOUT:"MiMo 音频流中途长时间没有新数据。", TOTAL_TIMEOUT:"MiMo 请求总耗时超时。"})[timeoutKind] || "MiMo 请求超时。", timeoutKind);
    if (error?.name === "AbortError") throw makeTtsError("MiMo 请求被取消。", "ABORTED");
    if (error instanceof TypeError) throw makeTtsError(`网络请求失败：${error.message}`, "NETWORK");
    throw error;
  } finally {
    clearTimeout(totalTimeout);
    if (headerTimeout) clearTimeout(headerTimeout);
    if (firstAudioTimer) clearTimeout(firstAudioTimer);
    if (idleTimer) clearTimeout(idleTimer);
    if (activeController === controller) activeController = null;
    if (reader && (stopped || job !== currentJob || pauseRecoveryRequested)) { try { await reader.cancel(); } catch {} }
  }
}

async function synthesizeWithRetry(segment, settings, job, tabId, segmentIndex, total) {
  let retryCount = 0;
  while (true) {
    if (stopped || job !== currentJob) return STREAM_RESULT.CANCELLED;
    const wait = await waitUntilResumed(job);
    if (wait === WAIT_RESULT.CANCELLED) return STREAM_RESULT.CANCELLED;
    if (wait === WAIT_RESULT.SETTINGS || wait === WAIT_RESULT.PAUSE_RESTART) {
      // 设置变更或播放器被回收后的恢复都要求重新生成当前片段；它们不是网络失败，
      // 不继承旧请求已经消耗的重试预算。
      if (wait === WAIT_RESULT.PAUSE_RESTART) pauseRecoveryRequested = false;
      retryCount = 0;
      continue;
    }
    if (pendingNavigation !== null) return STREAM_RESULT.NAVIGATE;
    // 记录这次请求开始时的设置版本：请求失败后若版本已变，旧请求消耗的预算不继承。
    const attemptSettingsRevision = liveSettingsRevision;
    try {
      const result = await streamSynthesize(segment, settings, job, tabId, segmentIndex, total);
      if (result === STREAM_RESULT.RESTART || result === STREAM_RESULT.PAUSE_RESTART) {
        retryCount = 0;
        continue;
      }
      if (result === STREAM_RESULT.COMPLETED || result === STREAM_RESULT.NAVIGATE || result === STREAM_RESULT.CANCELLED) return result;
      // streamSynthesize 必须返回上面某个明确结果；走到这里说明有路径漏了返回值。
      throw new Error(`TTS 片段返回了未知结果：${String(result)}`);
    } catch (error) {
      if (stopped || job !== currentJob || pendingNavigation !== null || error?.ttsCode === "ABORTED") throw error;
      if (!isRetryableTtsError(error) || retryCount >= TTS_RETRY.maxRetries) {
        await addLog(`TTS 自动重试结束：当前片段已尝试 ${retryCount + 1} 次；错误类型 ${error?.ttsCode || error?.status || "UNKNOWN"}。`);
        throw error;
      }
      retryCount++;
      await requestAudioInterrupt();
      const waitMs = error.retryAfterMs ?? TTS_RETRY.delaysMs[retryCount - 1];
      await addLog(`TTS 请求失败（${error?.ttsCode || `HTTP ${error?.status || "未知"}`}）；${waitMs} ms 后重试当前片段（第 ${retryCount}/${TTS_RETRY.maxRetries} 次重试），不会跳过或重读前文。`);
      const delayCompleted = await retryDelay(waitMs);
      if (stopped || job !== currentJob) return STREAM_RESULT.CANCELLED;
      if (pendingNavigation !== null) return STREAM_RESULT.NAVIGATE;
      // 等待被暂停打断时就地等待恢复；设置变更由循环顶部重新判定，不在这里退出任务。
      if (!delayCompleted && isPaused) {
        const waited = await waitUntilResumed(job);
        if (waited === WAIT_RESULT.CANCELLED) return STREAM_RESULT.CANCELLED;
        // 暂停期间修改了设置或播放器被回收：这次重试作废，恢复后不继承已消耗的预算。
        if (waited === WAIT_RESULT.SETTINGS || waited === WAIT_RESULT.PAUSE_RESTART) {
          if (waited === WAIT_RESULT.PAUSE_RESTART) pauseRecoveryRequested = false;
          retryCount = 0;
        }
      }
      // 没有暂停时改设置也要走到这里：重试等待被取消后旧请求的预算作废，
      // 用新设置重新请求，并重新拥有完整重试预算。
      if (liveSettingsRevision !== attemptSettingsRevision) {
        retryCount = 0;
        await addLog(`重试等待期间设置已更新；使用新设置重新生成第 ${segmentIndex + 1}/${total} 个片段，并重置重试预算。`);
        continue;
      }
      // 必须回到 while 顶部重新请求同一个 segment。
      // 不可使用 do...while：continue 会先检查条件，EMPTY_AUDIO 时 result 为空，循环会直接退出。
    }
  }
}

async function runReading(message, job) {
  stopped = false;
  if (!message.preserveLogs) {
    await resetLogs();
    await addLog("新朗读任务启动。");
  }
  const settings = { ...message.settings };
  activeSettings = settings;
  liveSettingsRevision++;
  const tabId = message.tabId;
  let paragraphs = [];
  let requestedStart = 0;
  let startOffset = 0;
  let parts;
  let initialStartIndex = 0;
  if (Array.isArray(message.partsOverride)) {
    // Worker 恢复路径已经保存了完整导航范围和最终 TTS 子片段，不再重新切分。
    parts = message.partsOverride;
  } else {
    paragraphs = message.data?.paragraphs || [];
    requestedStart = Math.max(0, Math.min(paragraphs.length - 1, Number(settings.startPart || 1) - 1));
    startOffset = Math.max(0, Number(settings.startOffset) || 0);
    // 初始选区决定从哪里开始读，但不从导航数据中删除选区之前的正文。
    const built = buildReadingParts(paragraphs, requestedStart, startOffset);
    parts = built.parts;
    initialStartIndex = built.startIndex;
  }
  activeParts = parts;
  const requestedResumeAt = Number.isInteger(message.resumeAt) ? message.resumeAt : initialStartIndex;
  const resumeAt = Math.max(0, Math.min(parts.length, requestedResumeAt));
  activePartIndex = resumeAt < parts.length ? resumeAt : Math.max(-1, parts.length - 1);
  targetPartIndex = activePartIndex;
  activePartPlaybackComplete = resumeAt >= parts.length && parts.length > 0;
  pendingNavigation = null;
  await chrome.storage.local.set({ isReading: true });
  await persistActiveTask();
  if (parts[resumeAt]) await highlight(tabId, parts[resumeAt].paragraphIndex);
  if (message.preserveLogs) {
    await addLog(`恢复已保存的朗读任务：共 ${parts.length} 个 TTS 片段，从第 ${Math.min(resumeAt + 1, parts.length)}/${parts.length} 个片段继续。`);
  } else {
    await addLog(`正文处理完成：识别到 ${paragraphs.length} 段，初始从正文第 ${requestedStart + 1} 段开始；保留此前段落用于导航；采用后台自适应分段（单条软上限约 3000 字），共生成 ${parts.length} 条请求。`);
    if (startOffset > 0) await addLog(`首段从选区起点偏移 ${startOffset} 个字符处开始。`);
  }
  await setStatus(message.preserveLogs ? "恢复朗读任务" : "后台已启动", `从第 ${Math.min(resumeAt + 1, parts.length)}/${parts.length} 个 TTS 片段开始；共 ${parts.length} 个片段。`);
  const setupStartedAt = performance.now();
  await setStatus("正在初始化播放器", "正在检查并创建音频播放环境。");
  const offscreenStartedAt = performance.now();
  await ensureOffscreen();
  const offscreenReadyMs = Math.round(performance.now() - offscreenStartedAt);
  await setStatus("播放器页面已就绪", `Offscreen 页面准备耗时 ${offscreenReadyMs} ms；正在清理旧播放状态。`);
  // 每次新任务先清除旧 AudioBufferSource、播放队列与旧的播放时钟。
  const stopStartedAt = performance.now();
  await chrome.runtime.sendMessage({ type: "OFFSCREEN_STOP" });
  const stopMs = Math.round(performance.now() - stopStartedAt);
  await setStatus("正在设置播放器", `Offscreen ${offscreenReadyMs} ms；清理旧状态 ${stopMs} ms。`);
  // 音量在整个播放器生命周期内保持为实时值；这里只设置新任务开始时的初始音量。
  const volumeStartedAt = performance.now();
  await chrome.runtime.sendMessage({ type: "OFFSCREEN_SET_VOLUME", volume: Number(settings.volume ?? 80) / 100 });
  const volumeMs = Math.round(performance.now() - volumeStartedAt);
  await setStatus("播放器已就绪", `后台准备 ${Math.round(performance.now() - setupStartedAt)} ms（Offscreen ${offscreenReadyMs} ms；清理 ${stopMs} ms；音量设置 ${volumeMs} ms）；即将请求第 ${Math.min(resumeAt + 1, parts.length)}/${parts.length} 段。`);
  let i = resumeAt;
  while (i < parts.length) {
    if (stopped || job !== currentJob) return;
    if (pendingNavigation !== null) { i = pendingNavigation; pendingNavigation = null; targetPartIndex = i; activePartIndex = i; pausedPartIndex = i; activePartPlaybackComplete = false; await audioInterruptPromise; await persistActiveTask(); continue; }
    const wait = await waitUntilResumed(job, liveSettingsRevision);
    if (wait === WAIT_RESULT.CANCELLED) return;
    if (wait === WAIT_RESULT.SETTINGS || wait === WAIT_RESULT.PAUSE_RESTART) {
      // 任务仍然有效：设置变更或播放器恢复都不结束朗读。当前片段还没开始，回到循环顶部
      // 重新判定暂停与导航状态；恢复播放后会带着最新设置重新生成它，不会跳过该片段。
      if (wait === WAIT_RESULT.PAUSE_RESTART) pauseRecoveryRequested = false;
      continue;
    }
    if (pendingNavigation !== null) { i = pendingNavigation; pendingNavigation = null; targetPartIndex = i; activePartIndex = i; pausedPartIndex = i; activePartPlaybackComplete = false; await audioInterruptPromise; await persistActiveTask(); continue; }
    activePartIndex = i;
    targetPartIndex = i;
    activePartPlaybackComplete = false;
    pausedPartIndex = i;
    await persistActiveTask();
    let result = await synthesizeWithRetry(parts[i], activeSettings || settings, job, tabId, i, parts.length);
    if (stopped || job !== currentJob) return;
    if (pendingNavigation !== null && result !== STREAM_RESULT.NAVIGATE) result = STREAM_RESULT.NAVIGATE;
    if (result === STREAM_RESULT.NAVIGATE) {
      if (Number.isInteger(pendingNavigation)) i = pendingNavigation;
      pendingNavigation = null;
      targetPartIndex = i;
      activePartIndex = i;
      pausedPartIndex = i;
      activePartPlaybackComplete = false;
      await audioInterruptPromise;
      await persistActiveTask();
      continue;
    }
    if (result !== STREAM_RESULT.COMPLETED) {
      // 只有“任务已停止或代际已失效”的取消才由停止/失败/生命周期路径接管；
      // 任务仍然有效时出现的取消与未知结果都按失败处理，避免静默退出留下僵尸任务。
      if (result === STREAM_RESULT.CANCELLED && (stopped || job !== currentJob)) return;
      const reason = result === STREAM_RESULT.CANCELLED
        ? "朗读循环在任务仍然有效时收到了取消结果。"
        : `朗读片段返回了未知结果：${String(result)}`;
      await handleTaskFailure(job, tabId, makeTtsError(reason, "UNEXPECTED_RESULT"));
      return;
    }
    activePartPlaybackComplete = true;
    await persistActiveTask();
    await setStatus(`正在播放 ${i + 1}/${parts.length}`, `第 ${i + 1} 个朗读片段已播放完成。`);
    i++;
  }
  if (!stopped && job === currentJob) {
    try { await chrome.tabs.sendMessage(tabId, { type: "MIMO_CLEAR_HIGHLIGHT" }); } catch {}
    await setStatus("朗读完成", `共完成 ${parts.length} 个朗读片段。`);
    stopped = true;
    isPaused = false;
    await chrome.storage.local.set({ isPaused: false, isReading: false, activeTabId: null });
    await clearPersistedTask();
  }
  if (job === currentJob) { workerRestoredTask = false; activeSettings = null; activeParts = null; activePartIndex = -1; targetPartIndex = -1; activePartPlaybackComplete = false; pauseRecoveryRequested = false; pausedPartIndex = -1; pendingNavigation = null; activeStartSelectionSignature = null; activeTaskTabId = null; }
}
async function stopForPageLifecycle(reason, expectedGeneration, expectedTabId) {
  // expectedGeneration 在事件分发时捕获；hydration 不改变它，新任务启动会改变它。
  if (expectedGeneration !== taskGeneration || !activeSettings || stopped || expectedTabId !== activeTaskTabId) return;
  const oldTabId = activeTaskTabId;
  taskGeneration++;
  cancelRetryDelay();
  stopped = true;
  currentJob++;
  activeController?.abort();
  activeController = null;
  wakePauseWaiters();
  await requestAudioInterrupt();
  if (Number.isInteger(oldTabId)) chrome.tabs.sendMessage(oldTabId, { type: "MIMO_CLEAR_HIGHLIGHT" }).catch(() => {});
  await chrome.storage.local.set({ isPaused: false, isReading: false, activeTabId: null });
  await setStatus("页面已离开，朗读已停止", reason);
  await addLog(`页面生命周期结束朗读任务：${reason}。`);
  activeSettings = null;
  activeParts = null;
  activePartIndex = -1;
  targetPartIndex = -1;
  pendingNavigation = null;
  isPaused = false;
  pauseRecoveryRequested = false;
  pausedPartIndex = -1;
  activePartPlaybackComplete = false;
  activeStartSelectionSignature = null;
  activeTaskTabId = null;
  workerRestoredTask = false;
  await clearPersistedTask();
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "MIMO_GET_UI_STATE") {
    ensureTaskHydrated().then(() => sendResponse({
      ok: true,
      isReading: !!activeSettings && !stopped && sender.tab?.id === activeTaskTabId,
      isPaused: !!isPaused,
      tabId: sender.tab?.id ?? null
    })).catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
  if (msg.type === "MIMO_START") {
    launchReading(msg.data, msg.settings, msg.tabId).then(result => sendResponse({ ok: true, ...result })).catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
  if (msg.type === "MIMO_PRIMARY_ACTION") {
    primaryAction(msg.tabId ?? sender.tab?.id).then(result => sendResponse({ ok: true, ...result })).catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
  if (msg.type === "MIMO_STOP") {
    (async () => {
      await ensureTaskHydrated();
      const oldTabId = activeTaskTabId ?? msg.tabId ?? sender.tab?.id;
      stopped = true;
      cancelRetryDelay();
      currentJob++;
      activeController?.abort();
      activeController = null;
      wakePauseWaiters();
      await requestAudioInterrupt();
      if (Number.isInteger(oldTabId)) chrome.tabs.sendMessage(oldTabId, { type: "MIMO_CLEAR_HIGHLIGHT" }).catch(() => {});
      await setStatus("已停止", "");
      await addLog("用户停止朗读；已取消网络请求并平滑清空待播音频。");
      activeSettings = null;
      activeParts = null;
      activePartIndex = -1;
      targetPartIndex = -1;
      pendingNavigation = null;
      isPaused = false;
      pauseRecoveryRequested = false;
      pausedPartIndex = -1;
      activePartPlaybackComplete = false;
      await chrome.storage.local.set({ isPaused: false, isReading: false, activeTabId: null });
      activeStartSelectionSignature = null;
      activeTaskTabId = null;
      workerRestoredTask = false;
      await clearPersistedTask();
      sendResponse({ ok: true });
    })().catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
  if (msg.type === "MIMO_TOGGLE_PAUSE") {
    (async () => {
      await ensureTaskHydrated();
      if (!activeSettings || stopped) throw new Error("当前没有正在进行的朗读任务。");
      if (!isPaused) {
        isPaused = true;
        cancelRetryDelay();
        pausedPartIndex = targetPartIndex >= 0 ? targetPartIndex : activePartIndex;
        pauseRecoveryRequested = false;
        await chrome.storage.local.set({ isPaused: true });
        await persistActiveTask();
        const result = await chrome.runtime.sendMessage({ type: "OFFSCREEN_PAUSE" });
        if (!result?.ok) throw new Error(result?.error || "暂停失败。");
        await addLog("用户暂停播放。");
      } else {
        await resumePausedTask();
      }
      sendResponse({ ok: true, paused: isPaused });
    })().catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
  if (msg.type === "MIMO_NAVIGATE") {
    ensureTaskHydrated().then(() => navigateReading(Number(msg.delta) < 0 ? -1 : 1)).then(sendResponse)
      .catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
  if (msg.type === "MIMO_UPDATE_SETTINGS") {
    (async () => {
      await ensureTaskHydrated();
      if (!activeSettings || stopped) { sendResponse({ ok: true, active: false }); return; }
      const next = msg.settings || {};
      const changed = [];
      if (typeof next.voice === "string" && next.voice !== activeSettings.voice) { activeSettings.voice = next.voice; changed.push("音色"); }
      if (typeof next.prompt === "string" && next.prompt !== activeSettings.prompt) { activeSettings.prompt = next.prompt; changed.push("自然语言提示"); }
      if (changed.length) {
        cancelRetryDelay();
        liveSettingsRevision++;
        wakePauseWaiters();
        await addLog(`朗读中修改${changed.join("、")}；取消当前请求，从当前片段重新生成。`);
        activeController?.abort();
        requestAudioInterrupt();
        await persistActiveTask();
      }
      sendResponse({ ok: true, active: true, changed: changed.length > 0 });
    })().catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
  if (msg.type === "MIMO_CLIENT_LOG") {
    addLog(String(msg.message || "客户端事件"));
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === "MIMO_SET_VOLUME") {
    (async () => {
      await ensureTaskHydrated();
      if (activeSettings && !stopped) {
        activeSettings.volume = Math.max(0, Math.min(100, Number(msg.volume) * 100));
        await persistActiveTask();
      }
      chrome.runtime.sendMessage({ type: "OFFSCREEN_SET_VOLUME", volume: msg.volume }).catch(() => {});
      sendResponse({ ok: true });
    })().catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
  return false;
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "mimo-start-page", title: "开始朗读网页正文", contexts: ["page"] });
    chrome.contextMenus.create({ id: "mimo-start-selection", title: "从选中文字开始朗读", contexts: ["selection"] });
  });
});
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab?.id) return;
  const task = info.menuItemId === "mimo-start-selection"
    ? startFromTab(tab.id, { selectionText: info.selectionText || "" })
    : info.menuItemId === "mimo-start-page"
      ? startFromTab(tab.id, { ignoreSelection: true })
      : Promise.resolve(null);
  task.catch(error => {
    addLog(`右键菜单启动失败：${error?.message || String(error)}`);
    setStatus("启动失败", error?.message || String(error));
  });
});
chrome.commands.onCommand.addListener(async command => {
  await ensureTaskHydrated();
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id) return;
  try {
    if (command === "mimo-toggle-reading") await primaryAction(tab.id);
    else if (command === "mimo-previous-paragraph") {
      const result = await navigateReading(-1);
      if (!result?.ok) await addLog(result?.error || "切换到上一段失败。");
    } else if (command === "mimo-next-paragraph") {
      const result = await navigateReading(1);
      if (!result?.ok) await addLog(result?.error || "切换到下一段失败。");
    }
  } catch (error) {
    await addLog(`快捷键操作失败：${error?.message || String(error)}`);
  }
});

// 在完整文档导航开始时停止旧正文任务，避免刷新或跳转后仍播放不可见的旧章节。
// SPA 的 history/DOM 更新不会触发 onBeforeNavigate，因此不会被误判为整页离开。
chrome.webNavigation.onBeforeNavigate.addListener(details => {
  if (details.frameId !== 0) return;
  const generationAtEvent = taskGeneration;
  const tabIdAtEvent = details.tabId;
  ensureTaskHydrated().then(() => stopForPageLifecycle(
    "当前标签页已加载新的主文档", generationAtEvent, tabIdAtEvent
  )).catch(error => addLog(`页面导航清理失败：${error?.message || error}`));
});
chrome.tabs.onRemoved.addListener(tabId => {
  const generationAtEvent = taskGeneration;
  ensureTaskHydrated().then(() => stopForPageLifecycle(
    "朗读所在标签页已关闭", generationAtEvent, tabId
  )).catch(error => addLog(`标签页关闭清理失败：${error?.message || error}`));
});
chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  const generationAtEvent = taskGeneration;
  ensureTaskHydrated().then(() => stopForPageLifecycle(
    "朗读所在标签页已被替换", generationAtEvent, removedTabId
  )).catch(error => addLog(`标签页替换清理失败：${error?.message || error}`));
});
