// 版本号一致性测试：
// 1. 弹窗显示的是 chrome.runtime.getManifest().version，而不是写死的字符串（换一个清单版本，显示必须跟着变）。
// 2. 界面与脚本里不再残留产品版本号的硬编码副本。
// 3. manifest / CHANGELOG / README / Issue 模板四处的当前版本互相对得上。

const fs = require('fs');
const vm = require('vm');
const path = require('path');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const manifest = JSON.parse(read('manifest.json'));
const version = manifest.version;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

// 最小 DOM：只提供 popup.js 在加载阶段真正用到的字段。
function createPopupSandbox(manifestVersion) {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) {
      nodes.set(id, {
        id, value: "", textContent: "", checked: false, hidden: false,
        scrollTop: 0, scrollHeight: 0,
        addEventListener() {},
      });
    }
    return nodes.get(id);
  };
  const sandbox = {
    document: { getElementById: id => node(id) },
    chrome: {
      runtime: {
        getManifest: () => ({ version: manifestVersion }),
        sendMessage: async () => ({ ok: true }),
      },
      storage: {
        local: { get: async () => ({}), set: async () => {} },
        onChanged: { addListener() {} },
      },
      tabs: { query: async () => [], create: async () => {} },
    },
    setTimeout, clearTimeout, console, Promise, Error, Number, Math, JSON,
  };
  vm.createContext(sandbox);
  vm.runInContext(read('popup.js'), sandbox, { filename: 'popup.js' });
  return { sandbox, nodes, node };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 20));

(async () => {
  // 1) 显示值必须等于当前清单版本。
  let popup = createPopupSandbox(version);
  await tick();
  assert(popup.node('appVersion').textContent === version,
    `弹窗版本号应为清单版本 ${version}，实际显示 “${popup.node('appVersion').textContent}”`);
  console.log(`PASS 弹窗版本号取自清单：显示 ${popup.node('appVersion').textContent}`);

  // 2) 换成另一个清单版本后显示必须跟着变——证明不是写死的。
  popup = createPopupSandbox('9.9.9-test');
  await tick();
  assert(popup.node('appVersion').textContent === '9.9.9-test',
    `清单版本变化时弹窗未跟随，实际显示 “${popup.node('appVersion').textContent}”`);
  console.log('PASS 清单版本变化时弹窗显示同步变化');

  // 3) 结构检查：弹窗留了显示位，且界面与脚本里没有产品版本号的副本。
  const popupHtml = read('popup.html');
  assert(/id="appVersion"/.test(popupHtml), 'popup.html 需要有 id="appVersion" 的版本显示位');
  const scanned = ['popup.html', 'popup.js', 'content.js', 'background.js', 'offscreen.js'];
  const offenders = scanned.filter(file => read(file).includes(version));
  assert(offenders.length === 0, `以下文件仍写死了产品版本号 ${version}：${offenders.join(', ')}`);
  console.log(`PASS 界面与脚本无版本号硬编码（检查 ${scanned.length} 个文件）`);

  // 4) 文档一致性：清单、CHANGELOG、README、Issue 模板指向同一个当前版本。
  const changelog = read('CHANGELOG.md');
  assert(changelog.includes(`## [${version}]`), `CHANGELOG.md 缺少 ${version} 的条目`);
  const changelogVersions = [...changelog.matchAll(/^## \[([^\]]+)\]/gm)].map(match => match[1]);
  assert(changelogVersions[0] === version, `CHANGELOG.md 最新条目应为 ${version}，实际为 ${changelogVersions[0]}`);
  assert(read('README.md').includes(`**${version}**`), `README.md 未标注当前版本 ${version}`);
  assert(read('.github/ISSUE_TEMPLATE/bug_report.yml').includes(`当前为 ${version}`), `Issue 模板未标注当前版本 ${version}`);
  console.log(`PASS 文档版本一致：manifest / CHANGELOG / README / Issue 模板均为 ${version}`);
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});