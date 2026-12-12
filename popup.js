const $ = id => document.getElementById(id);
let lastSavedVoice = "Chloe";
let lastSavedPrompt = "";
let promptUpdateTimer = null;
let paused = false;
let isReading = false;

async function loadSettings() {
  const s = await chrome.storage.local.get(["apiKey", "voice", "volume", "prompt", "lastStatus", "showLogs", "logs", "isPaused", "isReading"]);
  $("apiKey").value = s.apiKey || "";
  $("voice").value = s.voice || "Chloe";
  $("volume").value = s.volume ?? 80;
  $("prompt").value = s.prompt || "";
  lastSavedVoice = $("voice").value;
  lastSavedPrompt = $("prompt").value.trim();
  $("volumeValue").textContent = `${Number($("volume").value)}%`;
  if (s.lastStatus) status(s.lastStatus);
  paused = !!s.isPaused;
  isReading = !!s.isReading;
  updatePrimaryButton();
  $("showLogs").checked = !!s.showLogs;
  $("logPanel").hidden = !s.showLogs;
  renderLogs(s.logs || []);
}
function status(s) { $("status").textContent = s; }
// 版本号只维护在 manifest.json 里，弹窗直接读扩展清单，避免两处不一致。
function renderVersion() {
  $("appVersion").textContent = chrome.runtime.getManifest().version;
}
function updatePrimaryButton() {
  $("play").textContent = !isReading ? "开始朗读" : paused ? "继续 / 从选区开始" : "暂停";
}
function renderLogs(items) {
  const lines = (items || []).map(item => `${item.time || "--:--:--"}  ${item.message || ""}`);
  $("logs").textContent = lines.length ? lines.join("\n") : "暂无日志。开始朗读后，这里会记录任务全过程。";
  $("logs").scrollTop = $("logs").scrollHeight;
}
async function saveSettings() {
  const data = {
    apiKey: $("apiKey").value.trim(),
    voice: $("voice").value,
    volume: Math.max(0, Math.min(100, Number($("volume").value))),
    prompt: $("prompt").value.trim()
  };
  await chrome.storage.local.set(data);
  return data;
}
async function notifyLiveVoiceSettings(data) {
  const changed = data.voice !== lastSavedVoice || data.prompt !== lastSavedPrompt;
  lastSavedVoice = data.voice;
  lastSavedPrompt = data.prompt;
  if (changed) await chrome.runtime.sendMessage({ type: "MIMO_UPDATE_SETTINGS", settings: { voice: data.voice, prompt: data.prompt } }).catch(() => null);
}
$("showLogs").addEventListener("change", async () => {
  const show = $("showLogs").checked;
  $("logPanel").hidden = !show;
  await chrome.storage.local.set({ showLogs: show });
});
$("apiKey").addEventListener("change", saveSettings);
$("voice").addEventListener("change", async () => notifyLiveVoiceSettings(await saveSettings()));
$("prompt").addEventListener("input", () => {
  clearTimeout(promptUpdateTimer);
  promptUpdateTimer = setTimeout(async () => notifyLiveVoiceSettings(await saveSettings()), 450);
});
$("prompt").addEventListener("change", async () => {
  clearTimeout(promptUpdateTimer);
  await notifyLiveVoiceSettings(await saveSettings());
});
$("volume").addEventListener("input", async () => {
  const value = Number($("volume").value);
  $("volumeValue").textContent = `${value}%`;
  await chrome.storage.local.set({ volume: value });
  chrome.runtime.sendMessage({ type: "MIMO_SET_VOLUME", volume: value / 100 }).catch(() => {});
});
async function getTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error("无法取得当前标签页");
  return tab;
}
$("play").addEventListener("click", async () => {
  try {
    await saveSettings();
    const tab = await getTab();
    const result = await chrome.runtime.sendMessage({ type: "MIMO_PRIMARY_ACTION", tabId: tab.id });
    if (!result?.ok) throw new Error(result?.error || "操作失败");
    if (result.action === "paused") { paused = true; isReading = true; status("已暂停"); }
    else if (result.action === "resumed") { paused = false; isReading = true; status("继续播放"); }
    else if (result.action === "restarted") { paused = false; isReading = true; status("从新选区开始"); }
    else if (result.action === "started") { paused = false; isReading = true; status(result.fromSelection ? "从选区开始" : "正在启动"); }
    updatePrimaryButton();
  } catch (e) {
    status("操作失败");
    chrome.runtime.sendMessage({ type: "MIMO_CLIENT_LOG", message: `主按钮操作失败：${e.message}` }).catch(() => {});
    console.error("MiMo Reader:", e);
  }
});
$("previous").addEventListener("click", async () => {
  const result = await chrome.runtime.sendMessage({ type: "MIMO_NAVIGATE", delta: -1 }).catch(() => null);
  if (result?.ok) status("正在跳转上一段");
  else if (result?.error) status(result.error);
});
$("next").addEventListener("click", async () => {
  const result = await chrome.runtime.sendMessage({ type: "MIMO_NAVIGATE", delta: 1 }).catch(() => null);
  if (result?.ok) status("正在跳转下一段");
  else if (result?.error) status(result.error);
});
$("stop").addEventListener("click", async () => {
  const tab = await getTab().catch(() => null);
  await chrome.runtime.sendMessage({ type: "MIMO_STOP", tabId: tab?.id });
  paused = false;
  isReading = false;
  updatePrimaryButton();
  status("已停止");
});
$("shortcutSettings").addEventListener("click", async event => {
  event.preventDefault();
  try { await chrome.tabs.create({ url: "chrome://extensions/shortcuts" }); }
  catch (error) {
    status("无法打开快捷键设置");
    chrome.runtime.sendMessage({ type: "MIMO_CLIENT_LOG", message: `打开快捷键设置失败：${error?.message || error}` }).catch(() => {});
  }
});
renderVersion();
loadSettings();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.lastStatus?.newValue) status(changes.lastStatus.newValue);
  if (changes.logs) renderLogs(changes.logs.newValue || []);
  if (changes.showLogs) {
    $("showLogs").checked = !!changes.showLogs.newValue;
    $("logPanel").hidden = !changes.showLogs.newValue;
  }
  if (changes.isPaused) {
    paused = !!changes.isPaused.newValue;
    updatePrimaryButton();
  }
  if (changes.isReading) {
    isReading = !!changes.isReading.newValue;
    updatePrimaryButton();
  }
});
