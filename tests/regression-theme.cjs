const fs = require('fs');
const vm = require('vm');
const path = require('path');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function createThemeSandbox() {
  const sandbox = { console, Object, Array, String, JSON, globalThis: null };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('theme.js'), sandbox, { filename: 'theme.js' });
  return sandbox;
}

function createPopupDocument() {
  const styles = [];
  const doc = {
    currentScript: {},
    documentElement: { dataset: { mimoSurface: 'popup' } },
    head: { appendChild(node) { styles.push(node); } },
    getElementById(id) { return styles.find(node => node.id === id) || null; },
    createElement(tag) { return { tagName: tag.toUpperCase(), id: '', textContent: '' }; }
  };
  return { doc, styles };
}

function createFakeDom() {
  const makeClassList = () => {
    const values = new Set();
    return {
      add(...names) { names.forEach(name => values.add(name)); },
      remove(...names) { names.forEach(name => values.delete(name)); },
      contains(name) { return values.has(name); }
    };
  };
  const makeElement = tag => {
    const element = {
      tagName: tag.toUpperCase(), id: '', className: '', textContent: '', title: '', type: '',
      dataset: {}, attributes: {}, style: {}, children: [], listeners: {}, isConnected: true,
      classList: makeClassList(),
      appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
      append(...children) { children.forEach(child => this.appendChild(child)); },
      setAttribute(name, value) { this.attributes[name] = value; },
      addEventListener(type, listener) { this.listeners[type] = listener; },
      attachShadow() { const shadow = makeElement('shadow'); this.shadowRoot = shadow; return shadow; },
      querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
      querySelectorAll(selector) {
        const matches = [];
        const walk = node => {
          for (const child of node.children || []) {
            if (selector === 'button' && child.tagName === 'BUTTON') matches.push(child);
            if (selector === "[data-action='toggle']" && child.dataset?.action === 'toggle') matches.push(child);
            if (selector === '.glyph' && child.className === 'glyph') matches.push(child);
            walk(child);
          }
        };
        walk(this);
        return matches;
      },
      scrollIntoView() {},
      closest() { return null; }
    };
    return element;
  };
  const document = {
    documentElement: makeElement('html'), head: makeElement('head'), body: makeElement('body'),
    title: 'Test Page', currentScript: null, createElement: makeElement,
    addEventListener() {}, querySelectorAll() { return []; }
  };
  document.documentElement.appendChild(document.head);
  document.documentElement.appendChild(document.body);
  return { document };
}

async function testToolbarUsesSharedTheme() {
  const { document } = createFakeDom();
  const runtimeState = { ok: true, isReading: true, isPaused: false };
  const sandbox = {
    window: { __mimoReaderInstalled: false, getSelection: () => null, location: { href: 'https://example.com/' } },
    document, Node: { ELEMENT_NODE: 1 }, console, Promise, setTimeout, clearTimeout,
    chrome: {
      runtime: {
        sendMessage: async message => message.type === 'MIMO_GET_UI_STATE' ? runtimeState : { ok: true },
        onMessage: { addListener() {} }
      },
      storage: { onChanged: { addListener(fn) { sandbox.__mimoStorageChanged = fn; } } }
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(read('theme.js'), sandbox, { filename: 'theme.js' });
  vm.runInContext(read('content.js'), sandbox, { filename: 'content.js' });
  await new Promise(resolve => setTimeout(resolve, 20));
  const host = document.documentElement.children.find(node => node.id === 'mimo-reader-floating-controls');
  assert(host && host.shadowRoot, '朗读开始后应创建悬浮控制栏 Shadow DOM');
  const style = host.shadowRoot.children.find(node => node.tagName === 'STYLE');
  assert(style && style.textContent.includes('@media(prefers-color-scheme:dark)'),
    '悬浮栏样式必须包含系统深色模式媒体查询');
  assert(style.textContent.includes('--mimo-accent:#1769aa'), '悬浮栏深色主题应复用共享色板');
  assert(host.style.display === 'block', '朗读中悬浮栏应显示');
  const bar = host.shadowRoot.children.find(node => node.className === 'bar');
  assert(bar && bar.children.length === 4, '悬浮栏应包含四个控制按钮');
  const toggle = bar.children.find(node => node.dataset?.action === 'toggle');
  assert(toggle && toggle.title === '暂停朗读', '悬浮栏主按钮初始标题应为暂停朗读');
  runtimeState.isPaused = true;
  const onChanged = sandbox.__mimoStorageChanged;
  assert(typeof onChanged === 'function', '内容脚本应注册 storage.onChanged 监听器');
  onChanged({ isPaused: { newValue: true } }, 'local');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert(toggle.title === '继续朗读', `暂停状态刷新后按钮标题应更新，实际为 ${toggle.title}`);
  console.log('PASS 悬浮栏实际使用共享主题并响应系统深色模式');
  const highlightSource = read('content.js');
  assert(highlightSource.includes('@media (prefers-color-scheme: dark)') &&
    highlightSource.includes('background: transparent !important') &&
    highlightSource.includes('outline: 2px solid #fbbf24 !important') &&
    highlightSource.includes('box-shadow: none !important'),
    '深色模式正文高亮应只保留琥珀色描边，不改动背景和文字颜色');
  assert(!highlightSource.includes('background: rgba(255, 220, 90, .34) !important'), '浅色高亮不应继续使用过淡的旧透明度');
  assert(!highlightSource.includes('color: #f8fafc !important') && !highlightSource.includes('-webkit-text-fill-color: #f8fafc !important'), '深色高亮不应覆盖网页正文文字颜色');
  console.log('PASS 深色模式正文高亮具备清晰舒适的对比度');
}

(async () => {
  const themeSandbox = createThemeSandbox();
  const api = themeSandbox.MimoTheme;
  assert(api && api.TOKENS && typeof api.isPopupDocument === 'function' && typeof api.popupThemeCss === 'function' && typeof api.toolbarCss === 'function',
    'theme.js 应暴露共享主题 API');
  console.log('PASS theme.js 暴露共享主题 API');

  const lightKeys = Object.keys(api.TOKENS.light).sort();
  const darkKeys = Object.keys(api.TOKENS.dark).sort();
  assert(JSON.stringify(lightKeys) === JSON.stringify(darkKeys), '浅色与深色主题必须定义完全一致的语义变量');
  assert(lightKeys.includes('--mimo-bg') && lightKeys.includes('--mimo-accent') && lightKeys.includes('--mimo-danger-bg'),
    '共享色板缺少基础语义变量');
  assert(lightKeys.every(key => !/(font|radius|padding|gap|size)/.test(key)), '共享主题变量只应包含颜色，不应包含布局或排版属性');
  for (const key of ['--mimo-bg', '--mimo-surface', '--mimo-border', '--mimo-text']) {
    assert(api.TOKENS.light[key] !== api.TOKENS.dark[key], `关键浅色 / 深色变量 ${key} 应随模式变化`);
  }
  console.log(`PASS 浅色 / 深色主题共享 ${lightKeys.length} 个颜色变量`);

  const popupCss = api.popupThemeCss();
  assert(popupCss.includes('color-scheme:light dark'), '弹窗主题必须声明 color-scheme');
  assert(popupCss.includes('@media(prefers-color-scheme:dark)'), '弹窗主题必须响应系统深色模式');
  assert(popupCss.includes(`--mimo-bg:${api.TOKENS.dark['--mimo-bg']}`), '弹窗深色模式未使用共享深色变量');
  const popupCssFile = read('popup.css');
  assert(popupCssFile.includes('var(--mimo-bg') && popupCssFile.includes('var(--mimo-text') && popupCssFile.includes('var(--mimo-accent'),
    'popup.css 应通过共享变量着色，而不是保留独立硬编码色板');
  console.log('PASS 设置面板使用共享颜色变量并自动响应系统模式');
  assert(popupCssFile.includes('button.secondary{background:var(--mimo-secondary-bg') && popupCssFile.includes('color:var(--mimo-control-text'),
    '上一段 / 下一段按钮必须使用深色可读的次级按钮变量');
  assert(popupCssFile.includes('.log-panel{border:1px solid var(--mimo-log-border') && popupCssFile.includes('background:var(--mimo-log-bg'),
    '日志展示区必须使用主题日志背景变量');
  assert(api.TOKENS.dark['--mimo-secondary-bg'] !== '#ffffff' && api.TOKENS.dark['--mimo-control-text'] !== '#ffffff',
    '深色模式次级按钮不应使用纯白背景或纯白文字');
  assert(api.TOKENS.dark['--mimo-log-bg'] !== '#ffffff' && api.TOKENS.dark['--mimo-log-bg'] !== api.TOKENS.dark['--mimo-surface'],
    '深色模式日志区应有独立的深色背景');
  console.log('PASS 深色设置面板的次级按钮与日志区颜色符合预期');
  const lightSecondary = api.TOKENS.light['--mimo-secondary-bg'];
  const lightToolbar = api.TOKENS.light['--mimo-control-bg'];
  assert(lightSecondary === lightToolbar, '浅色设置面板与悬浮栏次级按钮应使用同一填充色');
  const luminance = hex => {
    const value = parseInt(hex.slice(1), 16);
    const channels = [value >> 16, (value >> 8) & 255, value & 255].map(channel => {
      const normalized = channel / 255;
      return normalized <= .03928 ? normalized / 12.92 : ((normalized + .055) / 1.055) ** 2.4;
    });
    return .2126 * channels[0] + .7152 * channels[1] + .0722 * channels[2];
  };
  const contrast = (a, b) => (Math.max(luminance(a), luminance(b)) + .05) / (Math.min(luminance(a), luminance(b)) + .05);
  assert(contrast(lightSecondary, '#ffffff') >= 1.24,
    `浅色次级按钮与背景对比度不足：${contrast(lightSecondary, '#ffffff').toFixed(2)}`);
  assert(contrast(api.TOKENS.light['--mimo-toolbar-border'], '#ffffff') >= 1.8,
    '浅色悬浮栏边框与白色背景对比度不足');
  assert(contrast(api.TOKENS.light['--mimo-control-text'], lightSecondary) >= 7,
    '浅色次级按钮文字与填充对比度不足');
  console.log('PASS 浅色次级按钮与悬浮栏边缘对比度符合成熟配色基线');

  const toolbarCss = api.toolbarCss();
  assert(toolbarCss.includes('@media(prefers-color-scheme:dark)'), '悬浮栏必须响应系统深色模式');
  assert(!toolbarCss.includes('box-shadow:inset 0 0 0 1px'), '悬浮栏普通按钮不应使用内描边');
  assert(!popupCssFile.includes('box-shadow:inset 0 0 0 1px'), '设置面板次级按钮不应使用内描边');
  assert(toolbarCss.includes('var(--mimo-accent)') && toolbarCss.includes('var(--mimo-danger-bg)') && toolbarCss.includes('var(--mimo-control-bg)'),
    '悬浮栏应复用与设置面板相同的颜色变量');
  const normalizeToolbar = css => css
    .replace(/\$\{[^}]*\}/g, '')
    .replace(/:host\{[^}]*\}/, ':host{COLOR}')
    .replace(/var\(--[^)]+\)/g, 'COLOR')
    .replace(/rgba\([^)]*\)/g, 'COLOR')
    .replace(/@media\(prefers-color-scheme:dark\)\{[\s\S]*?\}\s*$/, '')
    .replace(/\}\s*/g, '} ')
    .replace(/\s+/g, ' ')
    .trim();
  const expectedToolbarStructure = ':host{COLOR} .bar{display:flex;align-items:center;gap:5px;padding:6px;border:1px solid COLOR;border-radius:14px;background:COLOR;box-shadow:0 5px 24px COLOR;backdrop-filter:blur(12px);font:13px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;color:COLOR} button{display:grid;place-items:center;min-width:36px;height:34px;padding:0 9px;border:0;border-radius:9px;background:COLOR;color:COLOR;font:600 19px/1 "Segoe UI Symbol","Noto Sans Symbols 2",system-ui,sans-serif;cursor:pointer} .glyph{display:block;font:inherit;line-height:1;transform:translateY(-1px)} .glyph[data-glyph=play],.glyph[data-glyph=stop]{font-size:16px;transform:translateY(1px)} button:hover{background:COLOR} button[data-action=toggle]{min-width:40px;background:COLOR;color:COLOR} button[data-action=toggle]:hover{background:COLOR} button[data-action=stop]{color:COLOR;background:COLOR} button:disabled{opacity:.55;cursor:default}';
  assert(normalizeToolbar(toolbarCss) === expectedToolbarStructure,
    `悬浮栏结构样式与原始设计不一致：\n${normalizeToolbar(toolbarCss)}`);
  for (const token of ['--mimo-accent', '--mimo-danger-bg', '--mimo-control-bg', '--mimo-toolbar-bg', '--mimo-text']) {
    assert(popupCss.includes(`${token}:`) && toolbarCss.includes(token), `弹窗与悬浮栏应共享 ${token}`);
  }
  assert(toolbarCss.includes('font-size:16px'), '悬浮栏应保留 play/stop 的 16px 字号微调');
  assert(toolbarCss.includes('font:13px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif'),
    '悬浮栏必须保留原字体与字号');
  assert(toolbarCss.includes('transform:translateY(-1px)') && toolbarCss.includes('transform:translateY(1px)'),
    '悬浮栏必须保留原图标垂直微调');
  assert(!/transition:|focus-visible|prefers-reduced-motion/.test(toolbarCss),
    '悬浮栏不应新增会改变交互或布局表现的样式');
  for (const legacyRule of [
    'gap:5px', 'padding:6px', 'border-radius:14px', 'min-width:36px', 'height:34px',
    'padding:0 9px', 'border-radius:9px', 'font:600 19px/1', 'min-width:40px'
  ]) {
    assert(toolbarCss.includes(legacyRule), `悬浮栏原始样式 ${legacyRule} 不应被改动`);
  }
  const darkBlock = toolbarCss.match(/@media\(prefers-color-scheme:dark\)\{([\s\S]*?)\}\s*$/)?.[1] || '';
  assert(darkBlock.includes('--mimo-toolbar-bg') && !/display:|font:|padding:|border-radius:|transform:/.test(darkBlock),
    '深色模式只能覆盖颜色变量，不能改变布局、字体或图标微调');
  const contentJs = read('content.js');
  assert(contentJs.includes('MimoTheme?.toolbarCss?.()'), '悬浮栏应从共享主题模块获取样式');
  assert(contentJs.includes('FALLBACK_TOOLBAR_CSS'), 'content.js 应保留 MimoTheme 缺失时的原始悬浮栏兜底样式');
  assert(contentJs.includes('globalThis.MimoTheme?.toolbarCss?.() || FALLBACK_TOOLBAR_CSS'), '悬浮栏应优先使用共享主题，缺失时回退到兜底样式');
  console.log('PASS 悬浮控制栏与设置面板复用颜色变量，且深色模式不改变结构样式');

  const { doc, styles } = createPopupDocument();
  api.installPopupTheme(doc);
  assert(styles.length === 1 && styles[0].id === 'mimo-reader-theme' && styles[0].textContent === popupCss,
    'popup.html 应注入共享主题样式');
  api.installPopupTheme(doc);
  assert(styles.length === 1, '重复初始化不应注入重复主题样式');
  assert(/<script src="theme\.js"><\/script>/.test(read('popup.html')), 'popup.html 必须加载 theme.js');
  assert(/<html[^>]*data-mimo-surface="popup"/.test(read('popup.html')), 'popup.html 必须标记弹窗表面');
  const popupScript = read('theme.js');
  const popupDoc = createPopupDocument();
  const popupSandbox = { console, Object, Array, String, JSON, document: popupDoc.doc };
  popupSandbox.globalThis = popupSandbox;
  vm.createContext(popupSandbox);
  vm.runInContext(popupScript, popupSandbox, { filename: 'theme.js' });
  assert(popupDoc.styles.length === 1 && popupDoc.styles[0].id === 'mimo-reader-theme',
    'theme.js 在弹窗加载时应自动注入主题样式');
  const pageDoc = createPopupDocument();
  pageDoc.doc.documentElement.dataset.mimoSurface = 'popup';
  pageDoc.doc.currentScript = null;
  const pageSandbox = { console, Object, Array, String, JSON, document: pageDoc.doc };
  pageSandbox.globalThis = pageSandbox;
  vm.createContext(pageSandbox);
  vm.runInContext(popupScript, pageSandbox, { filename: 'theme.js' });
  assert(pageDoc.styles.length === 0, 'theme.js 不应向普通网页注入弹窗 :root 主题');
  console.log('PASS 弹窗按幂等方式注入主题样式');
  const popupJs = read('popup.js');
  const popupHtml = read('popup.html');
  assert(popupJs.includes('loadSettings()') && popupHtml.includes('<script src="popup.js"></script>'),
    '弹窗初始化顺序应保持先加载主题脚本，再执行设置与版本渲染');
  assert(popupHtml.indexOf('<script src="theme.js"></script>') < popupHtml.indexOf('<link rel="stylesheet" href="popup.css">'),
    'theme.js 必须在样式表之前加载，避免首屏主题闪烁');
  assert(popupHtml.indexOf('<script src="theme.js"></script>') < popupHtml.indexOf('<script src="popup.js"></script>'),
    'theme.js 必须在 popup.js 之前加载');

  const manifest = JSON.parse(read('manifest.json'));
  assert(manifest.content_scripts?.[0]?.js?.includes('theme.js'), 'manifest 必须先把 theme.js 注入内容脚本');
  assert(manifest.content_scripts[0].js.indexOf('theme.js') < manifest.content_scripts[0].js.indexOf('content.js'),
    'theme.js 必须在 content.js 之前加载');
  console.log('PASS 扩展清单按顺序加载共享主题脚本');
  await testToolbarUsesSharedTheme();
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
