// 测试辅助：在 Node + vm 中加载真实的 background.js，并用最小 chrome.* 模拟
// 驱动真实的消息入口（MIMO_START / MIMO_PRIMARY_ACTION / MIMO_NAVIGATE /
// MIMO_UPDATE_SETTINGS / MIMO_STOP / chrome.commands.onCommand）。
//
// 设计原则：
// - 不切片源码、不复制被测实现，被测代码就是仓库里的 background.js；
// - 断言基于可观察的外部行为（TTS 请求、播放器消息、日志、存储状态）；
// - 播放器侧尽量贴近 offscreen.js 的真实语义：音频按时长排入队列，
//   STREAM_FINISH 要等队列播完才回 ok；INTERRUPT 淡出后清空队列，并把尚未
//   完成的 finish 回调以 ok:false 结算；暂停会冻结播放时钟。

const fs = require('fs');
const vm = require('vm');
const path = require('path');

const BACKGROUND_PATH = path.join(__dirname, '..', '..', 'background.js');
// 每个音频块 4800 字节 = 2400 个 16 bit 采样 = 100 ms @24 kHz。
const PCM_BASE64 = Buffer.alloc(4800, 1).toString('base64');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function makeStorageArea(map, hooks) {
  return {
    async get(keys) {
      if (keys == null) return { ...map };
      const list = typeof keys === 'string' ? [keys] : keys;
      const out = {};
      for (const key of list) if (key in map) out[key] = map[key];
      return out;
    },
    async set(patch) {
      // 允许测试在特定写入点插入可控延迟（例如暂停恰好落在段落边界的窗口里，
      // 或把导航插进“finish 已回包、runReading 还没处理结果”的窗口）。
      if (hooks && hooks.onLocalSet) await hooks.onLocalSet(patch);
      Object.assign(map, patch);
    },
    async remove(key) {
      delete map[key];
    }
  };
}

function createHarness(options = {}) {
  const paragraphs = options.paragraphs || ['第一段正文内容。', '第二段正文内容。', '第三段正文内容。'];
  const chunkDelayMs = options.chunkDelayMs ?? 10;
  // 每个音频块代表的播放时长。默认与真实 PCM 一致（100 ms）；
  // 需要“音频先播完、finish 立即成功”的场景可以调小。
  const chunkAudioMs = options.chunkAudioMs ?? 100;
  const chunksPerSegment = options.chunksPerSegment ?? 2;
  const httpStatus = options.httpStatus ?? 200;
  const httpBody = options.httpBody ?? '';

  const hooks = options.hooks || {};
  const local = Object.assign({ apiKey: 'test-key', voice: 'Chloe', volume: 80, prompt: '' }, options.local);
  const session = {};

  const requests = [];          // 发往 TTS 的请求（正文与音色）
  const offscreenMessages = []; // 发往播放器的消息类型
  const events = { finishRequested: 0, finishResolved: 0, resumeCount: 0, interruptCount: 0, pauseCount: 0 };

  // 极简播放器：把每个音频块当作一段可排队的时长，队列排空后才算播放结束。
  const offscreen = {
    alive: true,
    paused: false,
    stream: null,   // { pendingMs, finishResolvers: [], drainTimer, drainStartedAt, drainRemainingMs }
    createStream() {
      this.stream = { pendingMs: 0, finishResolvers: [], drainTimer: null, drainStartedAt: 0, drainRemainingMs: null };
      return this.stream;
    },
    settle(state, result) {
      if (state.drainTimer) { clearTimeout(state.drainTimer); state.drainTimer = null; }
      state.drainRemainingMs = null;
      state.pendingMs = 0;
      state.finishResolvers.splice(0).forEach(resolve => resolve(result));
    },
    startDrain(state) {
      if (this.paused) { state.drainRemainingMs = state.pendingMs; return; }
      state.drainStartedAt = Date.now();
      state.drainRemainingMs = null;
      state.drainTimer = setTimeout(() => {
        state.drainTimer = null;
        if (this.stream !== state) return;
        state.pendingMs = 0;
        // 真实实现是等最后一个 AudioBufferSource 的 onended 才回包。
        events.finishResolved += state.finishResolvers.length;
        state.finishResolvers.splice(0).forEach(resolve => resolve({ ok: true }));
      }, state.pendingMs);
    },
    handle(message) {
      offscreenMessages.push(message.type);
      switch (message.type) {
        case 'OFFSCREEN_STREAM_START': {
          this.paused = false;
          this.createStream();
          return { ok: true };
        }
        case 'OFFSCREEN_PCM_CHUNK': {
          const state = this.stream;
          if (!state) return { ok: false, error: '流式播放器尚未启动或已经结束。' };
          state.pendingMs += chunkAudioMs;
          if (state.finishResolvers.length && !state.drainTimer && !this.paused) this.startDrain(state);
          return { ok: true };
        }
        case 'OFFSCREEN_STREAM_FINISH': {
          events.finishRequested++;
          const state = this.stream;
          if (!state) return { ok: false, error: '没有活动的流式播放任务。' };
          if (state.pendingMs <= 0) return { ok: true };
          return new Promise(resolve => {
            state.finishResolvers.push(resolve);
            if (!state.drainTimer && !this.paused) this.startDrain(state);
          });
        }
        case 'OFFSCREEN_PAUSE': {
          events.pauseCount++;
          const state = this.stream;
          if (!state) return { ok: true };
          this.paused = true;
          if (state.drainTimer) {
            clearTimeout(state.drainTimer);
            state.drainTimer = null;
            state.drainRemainingMs = Math.max(0, state.pendingMs - (Date.now() - state.drainStartedAt));
          }
          return { ok: true };
        }
        case 'OFFSCREEN_INTERRUPT': {
          // 对应 offscreen.js 的 interruptStream()：淡出 → stopStream() 清空队列，
          // 尚未完成的 finish 回调以 ok:false 结算。
          events.interruptCount++;
          const state = this.stream;
          if (!state) return { ok: true, skipped: true };
          return delay(22).then(() => {
            if (this.stream === state) {
              this.settle(state, { ok: false, error: '播放任务已停止，缓冲区已清空。' });
              this.stream = null;
            }
            return { ok: true };
          });
        }
        case 'OFFSCREEN_RESUME': {
          events.resumeCount++;
          if (!this.alive || !this.stream) return { ok: true, needsStreamStart: true };
          this.paused = false;
          const state = this.stream;
          if (state.drainRemainingMs !== null && !state.drainTimer) {
            const remaining = state.drainRemainingMs;
            state.drainRemainingMs = null;
            state.pendingMs = remaining;
            this.startDrain(state);
          }
          return { ok: true };
        }
        case 'OFFSCREEN_STOP': {
          if (this.stream) {
            this.settle(this.stream, { ok: false, error: '播放任务已停止，缓冲区已清空。' });
            this.stream = null;
          }
          this.paused = false;
          return { ok: true };
        }
        case 'OFFSCREEN_SET_VOLUME':
          return { ok: true };
        default:
          return { ok: true };
      }
    }
  };

  let messageListener = null;
  let commandListener = null;
  const navigationListeners = [];
  const tabRemovedListeners = [];
  const tabReplacedListeners = [];

  const chrome = {
    runtime: {
      async sendMessage(message) { return offscreen.handle(message); },
      async getContexts() { return offscreen.alive ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : []; },
      getURL: file => `chrome-extension://test/${file}`,
      onMessage: { addListener(fn) { messageListener = fn; } },
      onInstalled: { addListener() {} }
    },
    storage: {
      local: makeStorageArea(local, hooks),
      session: makeStorageArea(session)
    },
    tabs: {
      async sendMessage(tabId, message) {
        if (message.type === 'MIMO_EXTRACT') {
          return {
            ok: true,
            data: {
              title: 'test',
              url: 'https://example.com/',
              paragraphs,
              selectedParagraphIndex: options.selectedParagraphIndex ?? -1,
              selectedOffset: options.selectedOffset ?? 0,
              selectedText: ''
            }
          };
        }
        return { ok: true };
      },
      async query() { return [{ id: 1 }]; },
      async create() {},
      onRemoved: { addListener(fn) { tabRemovedListeners.push(fn); } },
      onReplaced: { addListener(fn) { tabReplacedListeners.push(fn); } }
    },
    scripting: { async executeScript() {} },
    offscreen: { async createDocument() { offscreen.alive = true; } },
    contextMenus: {
      removeAll(callback) { if (callback) callback(); },
      create() {},
      onClicked: { addListener() {} }
    },
    commands: { onCommand: { addListener(fn) { commandListener = fn; } } },
    webNavigation: { onBeforeNavigate: { addListener(fn) { navigationListeners.push(fn); } } }
  };

  const sandbox = {
    chrome,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    performance,
    TextDecoder,
    TextEncoder,
    AbortController,
    AbortSignal,
    fetch: async (url, init) => {
      if (init.body === undefined) return { ok: false, status: 400, headers: { get: () => null }, body: null, async text() { return ''; } };
      const body = JSON.parse(init.body);
      const text = body.messages[body.messages.length - 1].content;
      requests.push({ url, text, voice: body.audio?.voice, model: body.model, prompt: body.messages.length > 1 ? body.messages[0].content : '' });

      if (httpStatus !== 200) {
        return { ok: false, status: httpStatus, headers: { get: () => null }, body: null, async text() { return httpBody; } };
      }

      const signal = init.signal;
      const abortError = () => {
        const error = new Error('The user aborted a request.');
        error.name = 'AbortError';
        return error;
      };
      let sent = 0;
      let cancelled = false;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: {
          getReader() {
            return {
              read() {
                // 已中止或已取消的流不得再产出音频块。
                if (cancelled || signal?.aborted) return Promise.reject(abortError());
                if (sent >= chunksPerSegment) return Promise.resolve({ done: true, value: undefined });
                return new Promise((resolve, reject) => {
                  const onAbort = () => {
                    clearTimeout(timer);
                    signal.removeEventListener('abort', onAbort);
                    reject(abortError());
                  };
                  const timer = setTimeout(() => {
                    if (cancelled || signal?.aborted) { reject(abortError()); return; }
                    sent++;
                    const payload = `data: ${JSON.stringify({ choices: [{ delta: { audio: { data: PCM_BASE64 } } }] })}\n\n`;
                    resolve({ done: false, value: new TextEncoder().encode(payload) });
                  }, chunkDelayMs);
                  signal?.addEventListener('abort', onAbort, { once: true });
                });
              },
              async cancel() {
                cancelled = true;
              }
            };
          }
        },
        async text() { return ''; }
      };
    }
  };

  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(BACKGROUND_PATH, 'utf8'), sandbox, { filename: 'background.js' });

  const send = (message, sender = {}) => new Promise(resolve => {
    const keepsChannelOpen = messageListener(message, sender, resolve);
    if (keepsChannelOpen !== true) setTimeout(() => resolve(undefined), 0);
  });

  const waitFor = async (predicate, timeoutMs = 4000, label = 'condition') => {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      if (predicate()) return true;
      await delay(10);
    }
    throw new Error(`等待超时：${label}`);
  };

  return {
    send,
    waitFor,
    fireCommand: name => commandListener(name),
    fireNavigation: details => navigationListeners.forEach(fn => fn(details)),
    fireTabRemoved: tabId => tabRemovedListeners.forEach(fn => fn(tabId)),
    fireTabReplaced: (added, removed) => tabReplacedListeners.forEach(fn => fn(added, removed)),
    requests,
    offscreenMessages,
    events,
    offscreen,
    hooks,
    local,
    session,
    sandbox,
    async logs() { return (await chrome.storage.local.get('logs')).logs || []; },
    async logMessages() { return (await this.logs()).map(entry => entry.message); },
    async status() { return (await chrome.storage.local.get('lastStatus')).lastStatus; },
    async isReading() { return !!(await chrome.storage.local.get('isReading')).isReading; },
    async isPaused() { return !!(await chrome.storage.local.get('isPaused')).isPaused; }
  };
}

module.exports = { createHarness, PCM_BASE64 };