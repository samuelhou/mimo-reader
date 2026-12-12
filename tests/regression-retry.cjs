const fs = require('fs');
const vm = require('vm');
const path = require('path');
const source = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
const start = source.indexOf('async function synthesizeWithRetry(');
const end = source.indexOf('\nasync function runReading(', start);
if (start < 0 || end < 0) throw new Error('Could not locate synthesizeWithRetry');
const helper = source.slice(start, end);

async function scenario(name, streamResults, configure = {}) {
  const calls = [];
  const logs = [];
  const state = { stopped: false, currentJob: 7, pendingNavigation: null, interruptCount: 0, delayCount: 0 };
  const sandbox = {
    state,
    STREAM_RESULT: { COMPLETED: 'COMPLETED', NAVIGATE: 'NAVIGATE', RESTART: 'RESTART', PAUSE_RESTART: 'PAUSE_RESTART', CANCELLED: 'CANCELLED' },
    WAIT_RESULT: { RESUMED: 'RESUMED', SETTINGS: 'SETTINGS', PAUSE_RESTART: 'PAUSE_RESTART', CANCELLED: 'CANCELLED' },
    TTS_RETRY: { maxRetries: 2, delaysMs: [1000, 2000] },
    stopped: false,
    currentJob: 7,
    pendingNavigation: null,
    isPaused: false,
    liveSettingsRevision: 0,
    waitUntilResumed: async () => 'RESUMED',
    streamSynthesize: async segment => {
      calls.push(segment);
      const next = streamResults.shift();
      if (next instanceof Error) throw next;
      if (next === 'RESTART') return sandbox.STREAM_RESULT.RESTART;
      return next;
    },
    isRetryableTtsError: error => error?.ttsCode === 'EMPTY_AUDIO' || error?.ttsCode === 'NETWORK',
    addLog: async message => logs.push(message),
    requestAudioInterrupt: async () => { state.interruptCount++; },
    retryDelay: async () => {
      state.delayCount++;
      if (configure.onDelay) configure.onDelay(sandbox, state);
      return true;
    },
    Error, Promise,
  };
  vm.createContext(sandbox);
  vm.runInContext(`${helper}\nglobalThis.runRetry = synthesizeWithRetry;`, sandbox);
  // Keep the helper's lexical state connected to the test state.
  vm.runInContext(`
    let stopped = state.stopped, currentJob = state.currentJob, pendingNavigation = state.pendingNavigation;
    Object.defineProperty(state, 'stopped', { get: () => stopped, set: v => stopped = v });
    Object.defineProperty(state, 'currentJob', { get: () => currentJob, set: v => currentJob = v });
    Object.defineProperty(state, 'pendingNavigation', { get: () => pendingNavigation, set: v => pendingNavigation = v });
    globalThis.setPendingNavigation = v => pendingNavigation = v;
    globalThis.setStopped = v => stopped = v;
  `, sandbox);
  // The VM helper resolves these names lexically; bridge them through global properties.
  Object.defineProperties(sandbox, {
    stopped: { get: () => state.stopped, set: v => { state.stopped = v; }, configurable: true },
    currentJob: { get: () => state.currentJob, set: v => { state.currentJob = v; }, configurable: true },
    pendingNavigation: { get: () => state.pendingNavigation, set: v => { state.pendingNavigation = v; }, configurable: true },
  });
  const segment = { text: 'same segment' };
  let result;
  let error;
  try { result = await sandbox.runRetry(segment, {}, 7, 1, 2, 10); }
  catch (e) { error = e; }
  return { name, calls, logs, state, result, error, segment };
}

(async () => {
  let r = await scenario('EMPTY_AUDIO retries the exact current segment and waits for success', [
    Object.assign(new Error('empty'), { ttsCode: 'EMPTY_AUDIO' }), 'COMPLETED'
  ]);
  if (r.error || r.calls.length !== 2 || r.calls.some(x => x !== r.segment)) throw new Error('EMPTY_AUDIO did not retry the same segment');
  if (!r.logs.some(x => x.includes('第 1/2 次重试'))) throw new Error('retry log missing');
  console.log('PASS EMPTY_AUDIO retries the exact current segment and does not resolve early');

  r = await scenario('two failures use the full retry budget', [
    Object.assign(new Error('empty 1'), { ttsCode: 'EMPTY_AUDIO' }),
    Object.assign(new Error('empty 2'), { ttsCode: 'EMPTY_AUDIO' }),
    'COMPLETED'
  ]);
  if (r.error || r.calls.length !== 3 || r.state.delayCount !== 2) throw new Error('two-retry budget was not honored');
  console.log('PASS two consecutive failures are retried before the segment resolves');

  r = await scenario('navigation during retry wait cancels retry', [
    Object.assign(new Error('empty'), { ttsCode: 'EMPTY_AUDIO' }), 'COMPLETED'
  ], { onDelay: (_sandbox, state) => { state.pendingNavigation = 4; } });
  if (r.error || r.result !== 'NAVIGATE' || r.calls.length !== 1) throw new Error('navigation did not cancel retry');
  console.log('PASS navigation during retry delay takes priority');

  r = await scenario('pause recovery restart is not counted as a failure', ['RESTART', 'COMPLETED']);
  if (r.error || r.calls.length !== 2 || r.state.delayCount !== 0) throw new Error('restart result was not retried cleanly');
  console.log('PASS pause/settings restart does not consume automatic retry budget');

  r = await scenario('retry exhaustion rejects instead of resolving the segment', [
    Object.assign(new Error('empty 1'), { ttsCode: 'EMPTY_AUDIO' }),
    Object.assign(new Error('empty 2'), { ttsCode: 'EMPTY_AUDIO' }),
    Object.assign(new Error('empty 3'), { ttsCode: 'EMPTY_AUDIO' })
  ]);
  if (!r.error || r.calls.length !== 3) throw new Error('retry exhaustion incorrectly resolved');
  console.log('PASS retry exhaustion rejects and cannot mark the segment complete');
})().catch(error => { console.error(error); process.exitCode = 1; });
