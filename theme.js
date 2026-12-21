(() => {
  "use strict";

  // 仅共享颜色 token；字体、字号、间距、圆角和图标位移都保留在各组件原样 CSS 中。
  // 深色模式只覆盖颜色变量，不改变任何布局或排版规则。
  const LIGHT_TOKENS = Object.freeze({
    "--mimo-bg": "#ffffff",
    "--mimo-surface": "#ffffff",
    "--mimo-text": "#202124",
    "--mimo-text-muted": "#777777",
    "--mimo-label": "#555555",
    "--mimo-subtle": "#888888",
    "--mimo-input-text": "#222222",
    "--mimo-border": "#c6d0dc",
    "--mimo-accent": "#1769aa",
    "--mimo-accent-hover": "#0f5b98",
    "--mimo-accent-text": "#ffffff",
    "--mimo-danger-bg": "#fce8e6",
    "--mimo-danger-text": "#b3261e",
    "--mimo-success-bg": "#eaf5ed",
    "--mimo-success-text": "#287b43",
    "--mimo-log-bg": "#fafbfc",
    "--mimo-log-border": "#e1e4e8",
    "--mimo-log-text": "#41464b",
    "--mimo-secondary-bg": "#d0d8e2",
    "--mimo-control-bg": "#d0d8e2",
    "--mimo-control-hover": "#bcc8d6",
    "--mimo-control-text": "#1f2937",
    "--mimo-toolbar-bg": "rgba(255, 255, 255, .96)",
    "--mimo-toolbar-border": "#9aabba"
  });

  const DARK_TOKENS = Object.freeze({
    "--mimo-bg": "#1f2124",
    "--mimo-surface": "#26282c",
    "--mimo-text": "#eeeeee",
    "--mimo-text-muted": "#aeb6c2",
    "--mimo-label": "#aeb6c2",
    "--mimo-subtle": "#8f98a6",
    "--mimo-input-text": "#eeeeee",
    "--mimo-border": "#484b50",
    "--mimo-accent": "#1769aa",
    "--mimo-accent-hover": "#0f5b98",
    "--mimo-accent-text": "#ffffff",
    "--mimo-danger-bg": "#542f30",
    "--mimo-danger-text": "#ffb4ab",
    "--mimo-success-bg": "#203b2a",
    "--mimo-success-text": "#9ed6b0",
    "--mimo-log-bg": "#17191d",
    "--mimo-log-border": "#484b50",
    "--mimo-log-text": "#e6e9ee",
    "--mimo-secondary-bg": "#353a42",
    "--mimo-control-bg": "#454950",
    "--mimo-control-hover": "#555b64",
    "--mimo-control-text": "#eeeeee",
    "--mimo-toolbar-bg": "rgba(38, 40, 44, .96)",
    "--mimo-toolbar-border": "rgba(255, 255, 255, .14)"
  });

  const TOKENS = Object.freeze({
    light: LIGHT_TOKENS,
    dark: DARK_TOKENS
  });

  function cssDeclarations(tokens) {
    return Object.entries(tokens).map(([name, value]) => `${name}:${value};`).join("");
  }

  function isPopupDocument(doc) {
    // currentScript 在扩展内容脚本环境中为 null；弹窗普通脚本中非空。
    return doc?.documentElement?.dataset?.mimoSurface === "popup" && !!doc.currentScript;
  }

  function popupThemeCss() {
    return [
      `:root{color-scheme:light dark;${cssDeclarations(TOKENS.light)}}`,
      `@media(prefers-color-scheme:dark){:root{${cssDeclarations(TOKENS.dark)}}}`
    ].join("\n");
  }

  function toolbarCss() {
    // 悬浮栏沿用原始设计：字体、字号、间距、圆角、阴影和图标位移全部保持原样；
    // 深色模式只通过 :host 颜色变量覆盖配色。
    return `
      :host{all:initial;${cssDeclarations(TOKENS.light)}}
      .bar{display:flex;align-items:center;gap:5px;padding:6px;border:1px solid var(--mimo-toolbar-border);border-radius:14px;background:var(--mimo-toolbar-bg);box-shadow:0 5px 24px rgba(0,0,0,.20);backdrop-filter:blur(12px);font:13px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--mimo-text)}
      button{display:grid;place-items:center;min-width:36px;height:34px;padding:0 9px;border:0;border-radius:9px;background:var(--mimo-control-bg);color:var(--mimo-control-text);font:600 19px/1 "Segoe UI Symbol","Noto Sans Symbols 2",system-ui,sans-serif;cursor:pointer}
      .glyph{display:block;font:inherit;line-height:1;transform:translateY(-1px)}
      .glyph[data-glyph=play],.glyph[data-glyph=stop]{font-size:16px;transform:translateY(1px)}
      button:hover{background:var(--mimo-control-hover)}
      button[data-action=toggle]{min-width:40px;background:var(--mimo-accent);color:var(--mimo-accent-text)}
      button[data-action=toggle]:hover{background:var(--mimo-accent-hover)}
      button[data-action=stop]{color:var(--mimo-danger-text);background:var(--mimo-danger-bg)}
      button:disabled{opacity:.55;cursor:default}
      @media(prefers-color-scheme:dark){:host{all:initial;${cssDeclarations(TOKENS.dark)}}}
    `;
  }

  function installPopupTheme(doc) {
    if (!doc?.head || doc.getElementById("mimo-reader-theme")) return;
    const style = doc.createElement("style");
    style.id = "mimo-reader-theme";
    style.textContent = popupThemeCss();
    doc.head.appendChild(style);
  }

  // 仅 popup.html 会同时带 data-mimo-surface="popup" 和普通脚本上下文；
  // 内容脚本的 currentScript 为 null，不会把弹窗 :root 变量注入宿主页面。
  if (typeof document !== "undefined" && isPopupDocument(document)) {
    installPopupTheme(document);
  }

  globalThis.MimoTheme = Object.freeze({
    TOKENS,
    isPopupDocument,
    popupThemeCss,
    toolbarCss,
    installPopupTheme
  });
})();
