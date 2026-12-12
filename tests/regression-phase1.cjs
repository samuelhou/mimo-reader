// 第一阶段修复的回归测试。
//
// 这些测试加载真实的 background.js，通过真实的消息入口驱动完整流程，
// 断言基于可观察行为：发往 TTS 的请求正文/音色、发往播放器的消息、日志与存储状态。
// 不切片源码、不复制被测实现；需要时只对单个协作函数做最小注入。

const { createHarness } = require('./helpers/background-harness.cjs');

const unhandled = [];
process.on('unhandledRejection', reason => unhandled.push(reason));

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitForReadingEnd(harness, timeoutMs = 8000) {
  await harness.waitFor(() => harness.local.isReading === false, timeoutMs, '朗读结束');
}

async function scenario(name, fn) {
  await fn();
  console.log(`PASS ${name}`);
}

// 1) finish 已成功回包、runReading 还没处理结果时点击“下一段”。
//    这里不复用 INTERRUPT 让 finish 失败的路径，而是把导航插进
//    “本条 TTS 音频已播放结束”这条完成日志的写入窗口里。
async function testNavigateAfterFinishResolved() {
  const hooks = {};
  const h = createHarness({ chunksPerSegment: 2, chunkDelayMs: 40, chunkAudioMs: 5, hooks });
  let navigateFired = false;
  let finishResolvedAtNavigation = 0;
  hooks.onLocalSet = async patch => {
    const last = Array.isArray(patch.logs) ? patch.logs[patch.logs.length - 1] : null;
    if (navigateFired || !last?.message?.startsWith('本条 TTS 音频已播放结束（第 1/')) return;
    navigateFired = true;
    finishResolvedAtNavigation = h.events.finishResolved;
    h.send({ type: 'MIMO_NAVIGATE', delta: 1 });
    await sleep(120);
    hooks.onLocalSet = null;
  };

  await h.send({ type: 'MIMO_PRIMARY_ACTION', tabId: 1 });
  await h.waitFor(() => navigateFired, 6000, '进入 finish 回包之后的窗口');
  assert(finishResolvedAtNavigation >= 1, '导航必须发生在 finish 已经成功回包之后');
  await sleep(300);

  const logs = await h.logMessages();
  assert(!logs.some(line => /Assignment to constant variable/.test(line)), '不应出现 const 重赋值错误');
  assert((await h.status()) !== '朗读失败', `状态不应变成朗读失败：${await h.status()}`);

  await h.waitFor(() => h.requests.some(item => item.text === '第二段正文内容。'), 4000, '导航后重新请求第二段');
  await waitForReadingEnd(h);
  const texts = h.requests.map(item => item.text);
  assert(texts.includes('第三段正文内容。'), '导航后应继续读完剩余段落');
  assert((await h.status()) === '朗读完成', '任务应正常完成');
}

// 2) 播放中修改音色（RESTART）：当前片段用新音色重新生成，不跳段、不退出。
async function testSettingsChangeDuringPlaybackRegeneratesCurrentSegment() {
  const h = createHarness({ chunksPerSegment: 6, chunkDelayMs: 25, chunkAudioMs: 20 });
  await h.send({ type: 'MIMO_PRIMARY_ACTION', tabId: 1 });
  await h.waitFor(() => h.requests.length >= 1, 3000, '首个 TTS 请求');

  await h.send({ type: 'MIMO_UPDATE_SETTINGS', settings: { voice: 'Mia', prompt: '' } });
  await h.waitFor(() => h.requests.some(item => item.voice === 'Mia'), 4000, '用新音色重新请求当前片段');
  await waitForReadingEnd(h);

  const firstWithNewVoice = h.requests.find(item => item.voice === 'Mia');
  assert(firstWithNewVoice.text === '第一段正文内容。', `应重新生成当前片段，实际请求：${firstWithNewVoice.text}`);
  const order = h.requests.map(item => item.text).filter((text, index, all) => all.indexOf(text) === index);
  assert(JSON.stringify(order) === JSON.stringify(['第一段正文内容。', '第二段正文内容。', '第三段正文内容。']),
    `段落顺序不应被打乱或跳过：${JSON.stringify(order)}`);
}

// 3) 暂停中播放器被回收（PAUSE_RESTART）：恢复后重取当前片段，不跳段。
async function testPauseRestartReclaimsCurrentSegment() {
  const h = createHarness({ chunksPerSegment: 10, chunkDelayMs: 25, chunkAudioMs: 20 });
  await h.send({ type: 'MIMO_PRIMARY_ACTION', tabId: 1 });
  await h.waitFor(() => h.requests.length >= 1, 3000, '首个 TTS 请求');
  await h.send({ type: 'MIMO_TOGGLE_PAUSE' });
  await h.waitFor(() => h.local.isPaused === true, 3000, '进入暂停');

  h.offscreen.alive = false;                       // 模拟 Chrome 回收 Offscreen 文档
  h.offscreen.stream = null;
  await h.send({ type: 'MIMO_TOGGLE_PAUSE' });     // 继续
  await h.waitFor(() => h.requests.length >= 2, 4000, '恢复后重新请求当前片段');

  assert(h.requests[1].text === h.requests[0].text, '恢复后应重新请求同一个片段，而不是跳过它');
  await waitForReadingEnd(h);
}

// 4) 暂停在段落边界时修改音色：任务不得提前退出，恢复后应用新设置重新生成当前段落。
async function testSettingsChangeWhilePausedAtBoundary() {
  const hooks = {};
  const h = createHarness({ chunksPerSegment: 4, chunkDelayMs: 15, chunkAudioMs: 10, hooks });
  let pauseFired = false;
  hooks.onLocalSet = async patch => {
    // 第一段播完的瞬间（runReading 正要推进到下一段）插入暂停，把测试稳定地停在段落边界。
    if (!pauseFired && typeof patch.lastStatus === 'string' && patch.lastStatus.startsWith('正在播放 1/')) {
      pauseFired = true;
      h.send({ type: 'MIMO_TOGGLE_PAUSE' });
      await sleep(120);
    }
  };

  await h.send({ type: 'MIMO_PRIMARY_ACTION', tabId: 1 });
  await h.waitFor(() => h.local.isPaused === true, 5000, '在段落边界进入暂停');
  hooks.onLocalSet = null;
  await sleep(250);   // 等朗读循环真正停在“暂停等待”上
  const requestsBefore = h.requests.length;
  assert(requestsBefore === 1, `暂停应发生在第一段播完之后、第二段请求之前，实际已请求 ${requestsBefore} 次`);
  assert(h.session.mimoActiveTask?.activePartIndex === 0, '检查点应停在第 1 个片段');

  await h.send({ type: 'MIMO_UPDATE_SETTINGS', settings: { voice: 'Mia', prompt: '语速稍慢' } });
  await sleep(200);
  assert(h.local.isReading === true, '暂停中修改音色不应结束朗读任务');
  assert((await h.status()) !== '朗读失败', '暂停中修改音色不应产生失败状态');

  await h.send({ type: 'MIMO_PRIMARY_ACTION', tabId: 1 });   // 继续
  await h.waitFor(() => h.requests.slice(requestsBefore).some(item => item.voice === 'Mia'), 5000, '恢复后用新音色重新生成');

  const resumed = h.requests.slice(requestsBefore).find(item => item.voice === 'Mia');
  assert(resumed.text === '第二段正文内容。', `恢复后应从当前段落继续，实际请求：${resumed.text}`);
  assert(resumed.prompt === '语速稍慢', '恢复后应带上最新的自然语言提示');

  await waitForReadingEnd(h);
  const texts = h.requests.map(item => item.text);
  assert(texts.includes('第二段正文内容。') && texts.includes('第三段正文内容。'), '恢复后不得跳过后续段落');
}

// 5) 重试预算：暂停期间修改设置后，新设置下必须重新拥有完整预算（2 次重试 = 3 次尝试）。
async function testRetryBudgetResetAfterSettingsChange() {
  const h = createHarness({ httpStatus: 429, httpBody: 'rate limited', chunksPerSegment: 2 });
  await h.send({ type: 'MIMO_PRIMARY_ACTION', tabId: 1 });
  await h.waitFor(() => h.requests.length === 1, 3000, '首次请求');
  await h.waitFor(() => h.local.logs?.some(entry => entry.message.includes('TTS 请求失败')), 3000, '首次失败进入重试等待');

  await h.send({ type: 'MIMO_TOGGLE_PAUSE' });                 // 在重试等待期间暂停
  await h.waitFor(() => h.local.isPaused === true, 3000, '暂停成功');
  await h.send({ type: 'MIMO_UPDATE_SETTINGS', settings: { voice: 'Mia', prompt: '' } });
  await sleep(120);
  assert(h.local.isReading === true, '暂停中修改设置不应结束任务（否则用户再点一次只是重建任务，掩盖了预算问题）');
  await h.send({ type: 'MIMO_PRIMARY_ACTION', tabId: 1 });      // 继续

  await h.waitFor(() => h.requests.length >= 4, 12000, '新设置下用满 3 次尝试');
  await sleep(400);

  assert(h.requests.length === 4, `设置变更后应重新拥有完整重试预算，实际总请求 ${h.requests.length} 次`);
  const afterChange = h.requests.slice(1);
  assert(afterChange.every(item => item.voice === 'Mia'), '设置变更后的所有尝试都应使用新音色');
  assert(afterChange.every(item => item.text === '第一段正文内容。'), '设置变更后应仍在原片段上重试，不得跳到下一段');
  assert((await h.status()) === '朗读失败', '预算耗尽后应进入失败状态');
}

// 5b) 同上，但全程不暂停：重试等待期间直接改音色，旧请求的预算同样作废。
async function testRetryBudgetResetWithoutPause() {
  const h = createHarness({ httpStatus: 429, httpBody: 'rate limited', chunksPerSegment: 2 });
  await h.send({ type: 'MIMO_PRIMARY_ACTION', tabId: 1 });
  await h.waitFor(() => h.requests.length === 1, 3000, '首次请求');
  await h.waitFor(() => h.local.logs?.some(entry => entry.message.includes('TTS 请求失败')), 3000, '首次失败进入重试等待');

  await h.send({ type: 'MIMO_UPDATE_SETTINGS', settings: { voice: 'Mia', prompt: '' } });   // 不暂停，直接改音色
  await sleep(150);
  assert(h.local.isReading === true, '播放中修改设置不应结束任务');
  assert(!h.local.isPaused, '本用例不应进入暂停状态');

  await h.waitFor(() => h.requests.length >= 4, 12000, '新音色用满 3 次尝试');
  await sleep(400);

  assert(h.requests.length === 4, `新设置下应重新拥有完整重试预算，实际总请求 ${h.requests.length} 次`);
  const afterChange = h.requests.slice(1);
  assert(afterChange.every(item => item.voice === 'Mia'), `设置变更后的所有尝试都应使用新音色：${afterChange.map(item => item.voice).join(',')}`);
  assert(afterChange.every(item => item.text === '第一段正文内容。'), '应仍在原片段上重试，不得跳到下一段');
  assert((await h.status()) === '朗读失败', '预算耗尽后应进入失败状态');
}

// 6) 快捷键导航：正常跳段、边界错误都必须记录真实信息，不出现 undefined，也不产生未处理拒绝。
async function testShortcutNavigation() {
  const h = createHarness({ chunksPerSegment: 8, chunkDelayMs: 20, chunkAudioMs: 20 });
  await h.send({ type: 'MIMO_PRIMARY_ACTION', tabId: 1 });
  await h.waitFor(() => h.requests.length >= 1, 3000, '首个 TTS 请求');

  await h.fireCommand('mimo-previous-paragraph');       // 第一段时回退：边界错误
  await h.waitFor(() => h.local.logs?.some(entry => entry.message === '已经是开头段落。'), 3000, '边界错误日志');
  const logs = await h.logMessages();
  assert(!logs.includes('undefined'), '快捷键错误日志不应变成 undefined');
  assert(!logs.some(line => typeof line !== 'string' || line.length === 0), '日志不应为空');

  await h.fireCommand('mimo-next-paragraph');           // 正常跳段
  await h.waitFor(() => h.requests.some(item => item.text === '第二段正文内容。'), 5000, '快捷键跳转到下一段');
  await waitForReadingEnd(h);
  assert((await h.status()) === '朗读完成', '快捷键导航后任务应正常完成');
}

// 7) 结束路径的状态清理：正常完成 / 停止 / 失败 / 页面生命周期各自保持原有语义。
async function testCompletionClearsCheckpoint() {
  const h = createHarness({ chunksPerSegment: 2, chunkDelayMs: 5, chunkAudioMs: 5 });
  await h.send({ type: 'MIMO_PRIMARY_ACTION', tabId: 1 });
  await waitForReadingEnd(h);
  assert(h.session.mimoActiveTask === undefined, '正常完成后应清除朗读检查点');
  assert((await h.status()) === '朗读完成', '正常完成状态');
}

async function testStopClearsCheckpoint() {
  const h = createHarness({ chunksPerSegment: 12, chunkDelayMs: 25, chunkAudioMs: 20 });
  await h.send({ type: 'MIMO_PRIMARY_ACTION', tabId: 1 });
  await h.waitFor(() => h.session.mimoActiveTask !== undefined, 3000, '写入检查点');
  await h.send({ type: 'MIMO_STOP' });
  await sleep(100);
  assert(h.session.mimoActiveTask === undefined, '用户停止后应清除检查点');
  assert(h.local.isReading === false, '用户停止后 isReading 应为 false');
  const requestsAfterStop = h.requests.length;
  await sleep(300);
  assert(h.requests.length === requestsAfterStop, '停止后不应继续发起 TTS 请求');
}

async function testFailureKeepsCheckpoint() {
  const h = createHarness({ httpStatus: 400, httpBody: 'bad request: invalid api key' });
  await h.send({ type: 'MIMO_PRIMARY_ACTION', tabId: 1 });
  await h.waitFor(() => h.local.lastStatus === '朗读失败', 5000, '任务失败');
  assert(h.session.mimoActiveTask !== undefined, '失败时应保留检查点以便恢复');
  assert(h.local.isReading === false, '失败后 isReading 应为 false');
  assert(!h.local.isPaused, '失败后不应残留暂停状态');
}

async function testPageLifecycleClearsCheckpoint() {
  const h = createHarness({ chunksPerSegment: 12, chunkDelayMs: 25, chunkAudioMs: 20 });
  await h.send({ type: 'MIMO_PRIMARY_ACTION', tabId: 1 });
  await h.waitFor(() => h.session.mimoActiveTask !== undefined, 3000, '写入检查点');
  h.fireNavigation({ frameId: 0, tabId: 1 });
  await h.waitFor(() => h.session.mimoActiveTask === undefined, 3000, '页面离开后清除检查点');
  assert(h.local.isReading === false, '页面离开后 isReading 应为 false');
}

// 8) 任务仍然有效时出现异常结果：必须进入失败处理，不能静默退出留下僵尸任务。
//    只替换 synthesizeWithRetry 这一个协作函数，runReading 与清理路径都是真实实现。
async function testUnexpectedResultFailsCleanly() {
  const h = createHarness({ chunksPerSegment: 2, chunkAudioMs: 5 });
  assert(typeof h.sandbox.synthesizeWithRetry === 'function', '测试环境应能注入 synthesizeWithRetry');
  h.sandbox.synthesizeWithRetry = async () => 'SOMETHING_UNEXPECTED';

  await h.send({ type: 'MIMO_PRIMARY_ACTION', tabId: 1 });
  await h.waitFor(() => h.local.lastStatus === '朗读失败', 5000, '未知结果进入失败状态');
  assert(h.local.isReading === false, '失败后不应遗留 isReading=true');
  assert(!h.local.isPaused, '失败后不应遗留暂停状态');
  assert(h.session.mimoActiveTask !== undefined, '失败时应保留检查点');
  const logs = await h.logMessages();
  assert(logs.some(line => line.includes('未知结果')), `应记录真实原因，实际日志：${logs.slice(-3).join(' | ')}`);
}

async function testCancelledWhileTaskValidFailsCleanly() {
  const h = createHarness({ chunksPerSegment: 2, chunkAudioMs: 5 });
  h.sandbox.synthesizeWithRetry = async () => 'CANCELLED';   // 与 STREAM_RESULT.CANCELLED 同值

  await h.send({ type: 'MIMO_PRIMARY_ACTION', tabId: 1 });
  await h.waitFor(() => h.local.lastStatus === '朗读失败', 5000, '任务有效时的取消进入失败状态');
  assert(h.local.isReading === false, '失败后不应遗留 isReading=true');
  assert(!h.local.isPaused, '失败后不应遗留暂停状态');
  const logs = await h.logMessages();
  assert(logs.some(line => line.includes('取消结果')), '应记录“任务仍然有效时收到取消结果”');
}

(async () => {
  await scenario('finish 已成功回包后立即导航不再抛 TypeError，并正确跳到下一段', testNavigateAfterFinishResolved);
  await scenario('播放中修改音色会重新生成当前片段且不跳段', testSettingsChangeDuringPlaybackRegeneratesCurrentSegment);
  await scenario('暂停中播放器被回收后恢复会重取当前片段', testPauseRestartReclaimsCurrentSegment);
  await scenario('暂停在段落边界修改音色不会退出任务，恢复后按新设置继续', testSettingsChangeWhilePausedAtBoundary);
  await scenario('暂停期间修改设置后重新拥有完整重试预算', testRetryBudgetResetAfterSettingsChange);
  await scenario('未暂停时在重试等待期间修改音色也重新拥有完整预算', testRetryBudgetResetWithoutPause);
  await scenario('快捷键导航正确处理正常跳段与边界错误', testShortcutNavigation);
  await scenario('正常完成清除检查点', testCompletionClearsCheckpoint);
  await scenario('用户停止清除检查点且不再请求', testStopClearsCheckpoint);
  await scenario('任务失败保留检查点', testFailureKeepsCheckpoint);
  await scenario('页面生命周期终止清除检查点', testPageLifecycleClearsCheckpoint);
  await scenario('未知结果进入失败处理而不是静默退出', testUnexpectedResultFailsCleanly);
  await scenario('任务有效时的取消也进入失败处理', testCancelledWhileTaskValidFailsCleanly);

  await sleep(100);
  assert(unhandled.length === 0, `存在未处理的 Promise 拒绝：${unhandled.map(String).join('; ')}`);
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});