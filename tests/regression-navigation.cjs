const fs = require('fs');
const vm = require('vm');
const path = require('path');
const source = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
const navStart = source.indexOf('function findNavigationTarget(');
const navEnd = source.indexOf('\nasync function streamSynthesize', navStart);
const waitStart = source.indexOf('async function waitUntilResumed(');
const waitEnd = source.indexOf('\n}\n', waitStart) + 3;
if (navStart < 0 || navEnd < 0 || waitStart < 0 || waitEnd < 3) throw new Error('Could not locate navigation implementation');

async function testNavigationAccumulation() {
  const state = {
    activeParts: [
      { paragraphIndex: 0 }, { paragraphIndex: 0 },
      { paragraphIndex: 1 }, { paragraphIndex: 2 },
      { paragraphIndex: 3 }, { paragraphIndex: 3 }
    ],
    stopped: false, pendingNavigation: null, targetPartIndex: 0,
    activePartIndex: 0, pausedPartIndex: 0, activePartPlaybackComplete: false,
    activeTaskTabId: 42, activeController: { aborted: 0, abort() { this.aborted++; } },
    highlights: [], persisted: 0, logs: [], interrupts: 0,
    isPaused: true, pauseWaiters: [], currentJob: 1,
    pauseRecoveryRequested: false, liveSettingsRevision: 0
  };
  const sandbox = {
    state,
    highlight: async (tabId, paragraphIndex) => state.highlights.push([tabId, paragraphIndex]),
    persistActiveTask: async () => { state.persisted++; },
    addLog: async message => state.logs.push(message),
    wakePauseWaiters: () => state.pauseWaiters.splice(0).forEach(resolve => resolve()),
    requestAudioInterrupt: () => { state.interrupts++; return Promise.resolve(); },
    cancelRetryDelay: () => {},
    Promise, Number, Array, String, Error, console
  };
  vm.createContext(sandbox);
  vm.runInContext(`
    let activeParts=state.activeParts, stopped=state.stopped,
      pendingNavigation=state.pendingNavigation, targetPartIndex=state.targetPartIndex,
      activePartIndex=state.activePartIndex, pausedPartIndex=state.pausedPartIndex,
      activePartPlaybackComplete=state.activePartPlaybackComplete,
      activeTaskTabId=state.activeTaskTabId, activeController=state.activeController,
      isPaused=state.isPaused, pauseWaiters=state.pauseWaiters,
      currentJob=state.currentJob, pauseRecoveryRequested=state.pauseRecoveryRequested,
      liveSettingsRevision=state.liveSettingsRevision;
    ${source.slice(navStart, navEnd)}
    Object.defineProperties(state, {
      pendingNavigation:{get:()=>pendingNavigation}, targetPartIndex:{get:()=>targetPartIndex},
      activePartIndex:{get:()=>activePartIndex}, pausedPartIndex:{get:()=>pausedPartIndex}
    });
  `, sandbox);

  let result = await vm.runInContext('navigateReading(1)', sandbox);
  if (!result.ok || state.targetPartIndex !== 2 || state.pendingNavigation !== 2) throw new Error('first next did not target paragraph 2');
  result = await vm.runInContext('navigateReading(1)', sandbox);
  if (!result.ok || state.targetPartIndex !== 3 || state.pendingNavigation !== 3) throw new Error('second next did not accumulate to paragraph 3');
  result = await vm.runInContext('navigateReading(1)', sandbox);
  if (!result.ok || state.targetPartIndex !== 4 || state.pendingNavigation !== 4) throw new Error('third next did not accumulate to paragraph 4');
  result = await vm.runInContext('navigateReading(1)', sandbox);
  if (result.ok || state.targetPartIndex !== 4) throw new Error('next at final paragraph should clamp');
  result = await vm.runInContext('navigateReading(-1)', sandbox);
  if (!result.ok || state.targetPartIndex !== 3) throw new Error('previous did not use latest target');
  const expected = JSON.stringify([[42, 1], [42, 2], [42, 3], [42, 2]]);
  if (JSON.stringify(state.highlights) !== expected) throw new Error(`immediate highlights mismatch: ${JSON.stringify(state.highlights)}`);
  if (state.persisted !== 4) throw new Error(`expected 4 checkpoint writes, got ${state.persisted}`);
  console.log('PASS repeated paused navigation accumulates, highlights, and persists the latest target');
}

async function testPauseWaitDoesNotExitOnNavigation() {
  const state = { isPaused: true, stopped: false, currentJob: 9,
    pauseRecoveryRequested: false, liveSettingsRevision: 2, pauseWaiters: [] };
  const sandbox = { state, Promise, WAIT_RESULT: { RESUMED: 'RESUMED', SETTINGS: 'SETTINGS', PAUSE_RESTART: 'PAUSE_RESTART', CANCELLED: 'CANCELLED' } };
  vm.createContext(sandbox);
  vm.runInContext(`
    let isPaused=state.isPaused, stopped=state.stopped, currentJob=state.currentJob,
      pauseRecoveryRequested=state.pauseRecoveryRequested,
      liveSettingsRevision=state.liveSettingsRevision, pauseWaiters=state.pauseWaiters;
    ${source.slice(waitStart, waitEnd)}
    globalThis.wait = () => waitUntilResumed(9, 2);
    globalThis.wake = () => pauseWaiters.splice(0).forEach(resolve => resolve());
    globalThis.resume = () => { isPaused=false; wake(); };
  `, sandbox);
  let settled = false;
  const waiting = vm.runInContext('wait()', sandbox).then(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  // A navigation wake-up while paused must simply re-enter the wait, not terminate runReading.
  vm.runInContext('wake()', sandbox);
  await new Promise(resolve => setImmediate(resolve));
  if (settled) throw new Error('paused wait unexpectedly resolved on navigation wake-up');
  vm.runInContext('resume()', sandbox);
  await waiting;
  if (!settled) throw new Error('paused wait did not resolve after resume');
  console.log('PASS navigation while paused keeps the reading loop waiting until explicit resume');
}

(async () => {
  await testNavigationAccumulation();
  await testPauseWaitDoesNotExitOnNavigation();
})().catch(error => { console.error(error); process.exitCode = 1; });
