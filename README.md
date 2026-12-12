# MiMo Reader

用小米 MiMo TTS 朗读网页正文的 Chrome 扩展（Manifest V3）。

当前版本：**0.2.11.2**　·　[更新日志](CHANGELOG.md)　·　[下载安装包](https://github.com/samuelhou/mimo-reader/releases)

MiMo Reader 从当前网页中提取正文段落，按段落流式请求语音，边合成边播放；播放过程中高亮正在朗读的段落，并提供悬浮控制栏、弹窗控制、右键菜单和可自行分配的快捷键。

![MiMo Reader 扩展弹窗](assets/screenshot-popup.png)

> 扩展弹窗：API Key、音色、自然语言提示、音量和段落控制。

---

## 功能特性

- **正文提取**：用 `article`、`main`、`[role=main]`、常见阅读器容器和 `<p>` 标签做启发式提取，自动过滤 `nav` / `header` / `footer` / `aside` / `form` 区域。
- **段落高亮**：高亮当前朗读的源段落，并平滑滚动到可视区中部。
- **从选区开始**：检测到文字选区时，从选区所在段落的选区起点开始朗读；没有选区则从正文开头开始。选区只影响起始位置，前面的段落仍可「上一段」回退。
- **单一主按钮**：同一个按钮在「开始 → 暂停 → 继续」之间切换；暂停期间如果重新选择了文字，再次点击会从新选区重新开始。
- **段落导航**：上一段/下一段按源段落跳转，连续点击会从最近一次选中的目标继续累加；暂停状态下目标高亮立即更新，恢复播放时从新目标开始。
- **悬浮控制栏**：朗读开始在网页右下角显示紧凑控制栏（上一段 / 暂停·继续 / 下一段 / 停止），使用 Shadow DOM 隔离样式，支持深色模式。
- **右键菜单**：「开始朗读网页正文」「从选中文字开始朗读」。
- **键盘快捷键**：内置三个命令，**默认不占用任何按键**，可在 `chrome://extensions/shortcuts` 自行分配。
- **流式播放**：请求低延迟 PCM16 音频流，边收边播；音量调节实时生效，切换音色或提示词会在当前段落重新生成。
- **音频包络**：正常 TTS 流边界使用 18 ms 淡入 / 25 ms 淡出，并保留约 25 ms PCM 尾部；用户主动打断时对总输出做 18 ms 淡出，清空缓冲后静音 100 ms 再开始下一段。
- **任务恢复**：把朗读检查点写入 `chrome.storage.session`，Manifest V3 Service Worker 被回收重启后可以继续当前段落。
- **自动重试**：只对当前片段做有限次自动重试，不会跳过或重读前文（详见 [自动重试与超时](#自动重试与超时)）。
- **运行日志**：弹窗内可选显示带时间戳的诊断日志，记录响应头耗时、首块耗时、接收字节数、音频块数量等。

## 朗读效果

朗读时当前段落会在网页里高亮（半透明黄底 + 描边），并自动滚动到屏幕中部：

![朗读中的段落高亮](assets/screenshot-highlight.png)

网页右下角同时出现悬浮控制栏，提供上一段、暂停/继续、下一段、停止：

![网页右下角的悬浮控制栏](assets/screenshot-controls.png)

## 安装

### 从 Release 安装（推荐）

1. 打开 [Releases](https://github.com/samuelhou/mimo-reader/releases)，下载 `mimo-reader-0.2.11.2.zip`。
2. 解压，确认解压后的文件夹里直接能看到 `manifest.json`。
3. 打开 `chrome://extensions`，打开右上角「开发者模式」。
4. 点击「加载已解压的扩展程序」，选择该文件夹。
5. 打开扩展弹窗，填入 MiMo API Key。

### 从源码安装

```
git clone https://github.com/samuelhou/mimo-reader.git
```

然后按上面第 3～5 步加载仓库根目录（根目录就是扩展目录，不需要构建）。

## 配置

扩展弹窗里可以设置：

| 项目 | 说明 |
|---|---|
| MiMo API Key | 必填。保存在本机 `chrome.storage.local`，只用于 `api.xiaomimimo.com` 的请求头。 |
| 音色 | Chloe、Mia、Milo、Dean、冰糖、茉莉、苏打、白桦、mimo_default。 |
| 自然语言提示 | 可选。作为 `user` 消息发送，用来控制语气、语速、停顿等风格；正文作为 `assistant` 消息发送。受平台策略影响，自定义提示可能不生效。 |
| 音量 | 0–100，调节立即作用于正在播放的音频。 |

修改音色或提示词时，如果正在朗读，会取消当前请求并从当前段落重新生成；音量不会触发重新请求。

## 使用

1. 打开一篇以正文为主的网页（文章、专栏、小说章节等）。
2. 可选：选中一段文字，朗读会从选区所在段落的选区起点开始。
3. 点扩展图标，按「开始朗读」；或直接右键选择「开始朗读网页正文 / 从选中文字开始朗读」。
4. 朗读中可用悬浮控制栏、弹窗或快捷键切换段落、暂停、继续、停止。

细节行为：

- **暂停**：淡出并挂起音频输出，Service Worker 和播放器仍然存活时，继续播放会复用原有音频队列，不重新请求 TTS。
- **停止**：取消网络请求、清空待播音频、清除网页高亮，并清除 `storage.session` 中的朗读检查点。
- **页面离开**：整页导航、刷新、关闭标签页、标签页被替换时自动停止朗读；SPA 的 `history`/DOM 更新不会触发停止。
- **失败**：任务失败时会保留当前片段检查点并清除高亮，修好网络或 API 问题后可以从该片段继续。
- **长段落**：单条请求的正文有约 3000 字的软上限，按标点自适应切分，凑不够一半以上时按硬上限切分。该上限不可配置。

### 快捷键

在 `chrome://extensions/shortcuts`（或弹窗里的「快捷键设置」链接）分配，默认全部为空：

| 命令 | 建议用途 |
|---|---|
| `mimo-toggle-reading` | 开始 / 暂停 / 继续朗读 |
| `mimo-previous-paragraph` | 朗读上一段 |
| `mimo-next-paragraph` | 朗读下一段 |

默认不占用按键，是为了避免和常用阅读网站本身的快捷键冲突。

## 自动重试与超时

每个 TTS 片段独立计数，**最多重试 2 次**，等待 1 s、2 s；HTTP 429 优先遵循 `Retry-After`，等待上限 120 s。

会重试的错误：

- 空音频（HTTP 成功但流里没有任何音频块）
- 等待响应头超时（30 s）、等待首个音频块超时（45 s）、音频流中途无数据（30 s）、请求总耗时超时（120 s）
- 网络层 `fetch` 失败
- HTTP `408`、`429`、`500`、`502`、`503`、`504`

不会重试：`400`、`401`、`403` 等确定性 4xx 错误（例如 Key 无效或参数错误），以及用户主动取消。

其他约定：

- 重试循环使用显式 `while` 等待每次重试，**必须等本次重试真正结束后**才会标记该片段完成或推进到下一段。
- 失败片段的部分音频会在重试前清空，重试请求的仍是**同一个片段**，不会跳过或重读前文。
- 暂停、停止、切换段落、修改音色/提示词都会取消等待中的重试；暂停/设置变更导致的重启不消耗重试次数。
- 两次重试都失败后抛出错误：保留检查点、清除高亮，等待用户修复后恢复。

## 任务恢复

Manifest V3 的 Service Worker 可能被 Chrome 回收。MiMo Reader 的处理方式：

- 把当前任务的分段、当前片段、朗读目标、暂停状态和设置（**不含 API Key**）写入 `chrome.storage.session`。
- 检查点写入串行化，快速切换段落和任务清理不会让旧位置覆盖新位置。
- Service Worker 重启后恢复任务：重建播放器，只重新请求**当前未完成片段**；如果上一片段其实已经播完，则从下一片段继续。
- 长时间暂停导致 Offscreen 文档被回收时，恢复会重新创建播放器并重新请求当前片段。
- 普通暂停（Service Worker 和播放器都还在）继续播放不重新请求。

注意：`chrome.storage.session` 是内存存储，**浏览器重启、扩展重载或更新后检查点会被清空**，此时无法恢复。

## 隐私

- 扩展唯一的联网目标是 `https://api.xiaomimimo.com/v1/chat/completions`（`host_permissions` 也只声明了 `https://api.xiaomimimo.com/*`）。
- 发送给 MiMo 的内容：待朗读的正文片段、可选的风格提示、音色、音频格式，以及请求头里的 API Key。除此之外不上传任何数据。
- 没有统计、遥测、广告、远程配置，也没有 `eval` 或远程加载的脚本；所有代码都在仓库里。
- 本地保存（`chrome.storage.local`）：API Key、音色、音量、提示词、界面开关、最近状态，以及最多 2000 条运行日志。
- 运行日志为排障设计，会记录每次请求的**正文文本**和风格提示；这些都只存在本机扩展存储里，不会上传。API Key 不写入日志。
- 朗读检查点存在 `chrome.storage.session`，包含当前任务的分段正文，但不含 API Key；浏览器重启后清空。
- API Key 以明文形式保存在 Chrome 扩展本地存储中，任何能读取该扩展存储的人或程序都能拿到它。请使用可随时吊销的 Key。

## 兼容性

- 仅支持 Chrome，最低版本 **116**（`manifest.json` 中 `minimum_chrome_version: 116`）。
- 依赖 `chrome.offscreen`、`chrome.runtime.getContexts`、`chrome.storage.session`、`chrome.webNavigation`、`chrome.contextMenus` 等 MV3 API。
- **只在桌面版 Google Chrome 上开发和验证**。Edge 等 Chromium 浏览器理论上可以加载，但本项目没有测试过；Firefox、Safari 不支持该扩展模型。
- 当前没有发布到 Chrome Web Store，通过「加载已解压的扩展程序」安装。

## 已知限制

- 正文提取是启发式的，没有做站点适配。正文不在 `<p>` 里、或页面结构异常时，可能只抽到少量文字或抽到不理想的内容。
- 单条请求约 3000 字的软上限不可配置，章节特别长时会拆成多条请求。
- 快捷键默认不绑定按键，需要手动分配。
- **自然语言提示可能不生效**：受 MiMo 平台策略影响，服务端可能忽略或弱化自定义的语气、语速等风格指令。提示词会照常随请求发送，但实际效果不保证。
- 扩展更新/重载会让当前朗读任务丢失（检查点在 `storage.session` 中）。
- 只支持 MiMo TTS（模型 `mimo-v2.5-tts`），不支持替换为其他 TTS 服务。
- 没有真实浏览器端到端测试；自动化测试只覆盖后台状态机（见下）。

## 开发与测试

项目没有构建步骤，也没有运行时依赖：直接编辑仓库根目录的 JS/HTML/CSS，在 `chrome://extensions` 点「重新加载」即可。

```bash
# 回归测试（Node.js；前四组切片加载 background.js，后两组加载完整文件）
node tests/regression-lifecycle.cjs
node tests/regression-navigation.cjs
node tests/regression-retry.cjs
node tests/regression-selection-navigation.cjs
node tests/regression-phase1.cjs
node tests/regression-version.cjs

# 语法检查
node --check background.js
node --check content.js
node --check popup.js
node --check offscreen.js
```

测试覆盖：

| 文件 | 覆盖内容 |
|---|---|
| `tests/regression-lifecycle.cjs` | Service Worker 恢复期间、标签页替换/关闭、旧任务的过期事件不会误停新任务 |
| `tests/regression-navigation.cjs` | 暂停中连续切换段落、切段期间的朗读循环挂起与恢复 |
| `tests/regression-retry.cjs` | 空音频重试、连续失败、重试耗尽、重试期间切段、暂停/改设置不消耗重试预算 |
| `tests/regression-selection-navigation.cjs` | 从选区开始仍可回退前文、选区字符偏移只作用于首个片段 |
| `tests/regression-phase1.cjs` | 用完整后台环境驱动真实消息入口：finish 回包后的导航窗口、设置变更重生成、暂停恢复、改设置后的重试预算重置（暂停/未暂停两种）、快捷键导航、异常结果与各结束路径的检查点清理 |
| `tests/regression-version.cjs` | 弹窗版本号取自 `manifest.json`（换版本号后显示跟随）、界面无版本号硬编码、manifest / CHANGELOG / README / Issue 模板四处版本一致 |

GitHub Actions 会在每次 push 和 PR 时跑同样的命令（见 `.github/workflows/regression.yml`）。前四组测试直接读取、切分 `background.js` 的部分函数并在 `vm` 沙箱里执行；`tests/regression-phase1.cjs` 加载完整的 `background.js`，用最小的 `chrome.*` 模拟驱动真实消息入口；`tests/regression-version.cjs` 在最小 DOM 模拟里执行 `popup.js`，核对版本号来源与文档一致性。它们都**不是** Chrome 端到端测试。

### 文件结构

```
.
├── manifest.json
├── background.js          # Service Worker：任务状态机、TTS 流、重试、检查点
├── content.js             # 正文提取、段落高亮、网页悬浮控制栏
├── popup.html / .css / .js# 扩展弹窗
├── offscreen.html / .js   # Offscreen 文档：PCM16 解码与 WebAudio 播放
├── assets/                # README 截图
├── tests/                 # Node.js 回归测试
└── .github/               # Issue 模板与 CI
```

## 版本

- 当前稳定版本：**0.2.11.2**
- 变更记录：[CHANGELOG.md](CHANGELOG.md)
- 安装包与历史版本：[Releases](https://github.com/samuelhou/mimo-reader/releases)

## English summary

MiMo Reader is a Manifest V3 Chrome extension (Chrome 116+) that extracts article paragraphs from the current page and reads them aloud through Xiaomi MiMo TTS (`mimo-v2.5-tts`). It streams PCM16 audio, highlights the paragraph being spoken, and offers a floating control bar, popup controls, context-menu entries, and user-assigned shortcuts (none bound by default). Long paragraphs are split near punctuation with a ~3000-character soft limit; transient failures retry the same segment up to twice (1 s, 2 s, `Retry-After` honoured for 429) with explicit timeouts, and a session checkpoint lets playback resume after the service worker is recycled. The only network endpoint is `https://api.xiaomimimo.com/v1/chat/completions`; the API key and settings stay in local extension storage, and no analytics or remote code are included. There is no build step — load the repository root as an unpacked extension. Tests are Node.js state-machine regressions, not browser end-to-end tests.

## 许可证

[MIT](LICENSE)
