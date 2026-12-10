const fs = require('fs');
const vm = require('vm');
const source = fs.readFileSync(require('path').join(__dirname, '..', 'background.js'), 'utf8');
const stopStart = source.indexOf('async function stopForPageLifecycle(');
const stopEnd = source.indexOf('\n}\n', stopStart) + 3;
const listenerStart = source.indexOf('chrome.webNavigation.onBeforeNavigate.addListener(details =>');
const listenerEnd = source.indexOf('\n});', source.indexOf('chrome.tabs.onReplaced.addListener', listenerStart)) + 4;
if (stopStart < 0 || stopEnd < 3 || listenerStart < 0 || listenerEnd < 4) throw new Error('Could not locate lifecycle implementation');
const stopCode = source.slice(stopStart, stopEnd);
const listenerCode = source.slice(listenerStart, listenerEnd);

async function scenario(name, setup, event, afterDispatch, expectedStops) {
  let releaseHydration;
  const hydrationGate = new Promise(resolve => { releaseHydration = resolve; });
  const state = {
    taskGeneration: 0, currentJob: 1, activeSettings: null, stopped: true,
    activeTaskTabId: null, activeController: null, activeParts: null,
    activePartIndex: -1, pendingNavigation: null, isPaused: false,
    pauseRecoveryRequested: false, pausedPartIndex: -1,
    activePartPlaybackComplete: false, activeStartSelectionSignature: null,
    workerRestoredTask: false, stops: 0, hydrationGate, releaseHydration
  };
  const chrome = {
    webNavigation: { onBeforeNavigate: { addListener(fn) { state.nav = fn; } } },
    tabs: {
      onRemoved: { addListener(fn) { state.removed = fn; } },
      onReplaced: { addListener(fn) { state.replaced = fn; } },
      sendMessage: async () => {},
    },
    storage: { local: { set: async () => {} } },
  };
  Object.assign(state, setup(state));
  const sandbox = {
    state, chrome,
    requestAudioInterrupt: async () => { state.stops++; }, wakePauseWaiters() {}, cancelRetryDelay() {},
    setStatus: async () => {}, addLog: async () => {}, clearPersistedTask: async () => {},
    ensureTaskHydrated: async () => state.hydrationGate,
    console, Promise, Number, String, Error,
  };
  vm.createContext(sandbox);
  vm.runInContext(`
    let taskGeneration=state.taskGeneration, currentJob=state.currentJob,
      activeSettings=state.activeSettings, stopped=state.stopped,
      activeTaskTabId=state.activeTaskTabId, activeController=state.activeController,
      activeParts=state.activeParts, activePartIndex=state.activePartIndex,
      pendingNavigation=state.pendingNavigation, isPaused=state.isPaused,
      pauseRecoveryRequested=state.pauseRecoveryRequested, pausedPartIndex=state.pausedPartIndex,
      activePartPlaybackComplete=state.activePartPlaybackComplete,
      activeStartSelectionSignature=state.activeStartSelectionSignature,
      workerRestoredTask=state.workerRestoredTask;
    ${stopCode}
  `, sandbox);
  vm.runInContext(listenerCode, sandbox);
  // Reflect mutable lexical bindings through a small bridge for each test action.
  vm.runInContext(`
    Object.defineProperty(state,'taskGeneration',{get:()=>taskGeneration,set:v=>taskGeneration=v});
    Object.defineProperty(state,'currentJob',{get:()=>currentJob,set:v=>currentJob=v});
    Object.defineProperty(state,'activeSettings',{get:()=>activeSettings,set:v=>activeSettings=v});
    Object.defineProperty(state,'stopped',{get:()=>stopped,set:v=>stopped=v});
    Object.defineProperty(state,'activeTaskTabId',{get:()=>activeTaskTabId,set:v=>activeTaskTabId=v});
  `, sandbox);
  event(state);
  await afterDispatch(state, sandbox);
  state.releaseHydration();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  if (state.stops !== expectedStops) throw new Error(`${name}: expected ${expectedStops} stop(s), got ${state.stops}`);
  console.log(`PASS ${name}`);
}

(async () => {
  await scenario('hydrated old navigation cannot stop subsequently launched task',
    () => ({taskGeneration:0,currentJob:3,activeSettings:{},stopped:false,activeTaskTabId:10}),
    s => s.nav({frameId:0,tabId:10}),
    async s => { s.taskGeneration++; s.activeTaskTabId=20; s.activeSettings={new:true}; s.stopped=false; }, 0);

  await scenario('cold-start hydration keeps matching navigation effective despite currentJob rebuild',
    () => ({}),
    s => s.nav({frameId:0,tabId:10}),
    async s => { s.activeSettings={restored:true}; s.activeTaskTabId=10; s.stopped=false; s.currentJob++; }, 1);

  await scenario('old tab removal cannot stop new task after replacement/start',
    () => ({taskGeneration:4,currentJob:7,activeSettings:{},stopped:false,activeTaskTabId:10}),
    s => s.removed(10),
    async s => { s.taskGeneration++; s.activeTaskTabId=20; s.activeSettings={new:true}; s.stopped=false; }, 0);

  await scenario('stale event for an already-ended task has no effect',
    () => ({taskGeneration:2,currentJob:5,activeSettings:null,stopped:true,activeTaskTabId:null}),
    s => s.replaced(99,10),
    async () => {}, 0);
})().catch(error => { console.error(error); process.exitCode=1; });
