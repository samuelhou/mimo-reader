(() => {
  if (window.__mimoReaderInstalled) return;
  window.__mimoReaderInstalled = true;

  const cleanText = s => (s || "").replace(/\u00a0/g, " ").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  let readingNodes = [];
  let currentHighlighted = null;
  let highlightStyleAdded = false;
  let savedContextSelection = null;

  // theme.js 正常会先注入并覆盖这份样式；这里保留一份与原始悬浮栏一致的内置兜底，
  // 避免扩展清单尚未刷新时 MimoTheme 不存在、悬浮栏退化成浏览器默认按钮。
  const FALLBACK_TOOLBAR_CSS = `
    :host{all:initial} .bar{display:flex;align-items:center;gap:5px;padding:6px;border:1px solid rgba(0,0,0,.10);border-radius:14px;background:rgba(255,255,255,.96);box-shadow:0 5px 24px rgba(0,0,0,.20);backdrop-filter:blur(12px);font:13px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;color:#202124;}
    button{display:grid;place-items:center;min-width:36px;height:34px;padding:0 9px;border:0;border-radius:9px;background:#d0d8e2;color:#1f2937;font:600 19px/1 "Segoe UI Symbol","Noto Sans Symbols 2",system-ui,sans-serif;cursor:pointer}
    .glyph{display:block;font:inherit;line-height:1;transform:translateY(-1px)}
    .glyph[data-glyph=play],.glyph[data-glyph=stop]{font-size:16px;transform:translateY(1px)}
    button:hover{background:#bcc8d6}button[data-action=toggle]{min-width:40px;background:#1769aa;color:#fff}button[data-action=toggle]:hover{background:#0f5b98}button[data-action=stop]{color:#b3261e;background:#fce8e6}button:disabled{opacity:.55;cursor:default}
    @media(prefers-color-scheme:dark){.bar{background:rgba(38,40,44,.96);border-color:rgba(255,255,255,.14);color:#eee}button{background:#454950;color:#eee}button:hover{background:#555b64}button[data-action=stop]{background:#542f30;color:#ffb4ab}}
  `;

  document.addEventListener("contextmenu", () => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) { savedContextSelection = null; return; }
    try {
      const range = selection.getRangeAt(0).cloneRange();
      savedContextSelection = { range, text: selection.toString(), savedAt: Date.now() };
    } catch { savedContextSelection = null; }
  }, true);

  function ensureHighlightStyle() {
    if (highlightStyleAdded) return;
    const style = document.createElement("style");
    style.id = "mimo-reader-highlight-style";
    style.textContent = `
      .mimo-reader-current-position {
        background: rgba(255, 220, 90, .38) !important;
        outline: 2px solid rgba(224, 157, 20, .82) !important;
        outline-offset: 3px !important;
        border-radius: 3px !important;
        scroll-margin-block: 30vh !important;
        transition: background-color .18s ease, outline-color .18s ease !important;
      }
      @media (prefers-color-scheme: dark) {
        .mimo-reader-current-position {
          background: #ffe9a8 !important;
          outline: 3px solid #f59e0b !important;
          outline-offset: 2px !important;
          color: #111827 !important;
          -webkit-text-fill-color: #111827 !important;
          box-shadow: 0 0 0 3px rgba(245, 158, 11, .28) !important;
        }
      }
    `;
    (document.head || document.documentElement).appendChild(style);
    highlightStyleAdded = true;
  }
  function clearHighlight() {
    if (currentHighlighted) currentHighlighted.classList.remove("mimo-reader-current-position");
    currentHighlighted = null;
  }
  function highlightParagraph(index) {
    clearHighlight();
    const node = readingNodes[index];
    if (!node?.isConnected) return;
    ensureHighlightStyle();
    currentHighlighted = node;
    node.classList.add("mimo-reader-current-position");
    node.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
  }

  function extract(options = {}) {
    const selectors = [
      "article", "[role='main']", "main", ".article-content", ".article__content",
      ".chapter-content", ".read-content", ".reader-content", "#content", "#chaptercontent", ".content"
    ];
    let best = null, bestScore = 0;
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (!el.isConnected || el.closest("nav,header,footer,aside,form")) continue;
        const txt = cleanText(el.innerText || el.textContent);
        const pCount = el.querySelectorAll("p").length;
        const score = txt.length + pCount * 100;
        if (txt.length > 250 && score > bestScore) { best = el; bestScore = score; }
      }
    }
    if (!best) {
      for (const el of document.querySelectorAll("body div,body section")) {
        if (el.closest("nav,header,footer,aside,form")) continue;
        const txt = cleanText(el.innerText || el.textContent);
        const pCount = el.querySelectorAll("p").length;
        const score = txt.length + pCount * 120;
        if (txt.length > 300 && score > bestScore) { best = el; bestScore = score; }
      }
    }
    const source = best || document.body;
    let nodes = [...source.querySelectorAll("p")].filter(p => cleanText(p.innerText || p.textContent).length > 0);
    let paragraphs = nodes.map(p => cleanText(p.innerText || p.textContent));
    if (paragraphs.join("").length < 250) {
      paragraphs = cleanText(source.innerText || source.textContent).split(/\n+/).map(cleanText).filter(t => t.length > 0);
      nodes = paragraphs.map(() => source);
    }
    readingNodes = nodes;
    if (!options.preserveHighlight) clearHighlight();

    // 尽可能识别网页当前选区所在的正文段落，并计算段落内字符偏移。
    let selectedParagraphIndex = -1;
    let selectedOffset = 0;
    let selectedText = "";
    let selectionRange = null;
    if (!options.ignoreSelection) {
      const liveSelection = window.getSelection();
      if (liveSelection && liveSelection.rangeCount && !liveSelection.isCollapsed) {
        try { selectionRange = liveSelection.getRangeAt(0).cloneRange(); selectedText = liveSelection.toString(); } catch {}
      } else if (savedContextSelection && Date.now() - savedContextSelection.savedAt < 120000) {
        selectionRange = savedContextSelection.range;
        selectedText = savedContextSelection.text || "";
      }
    }
    // 右键菜单触发后只消费一次快照，避免旧选区被误认为用户刚刚重新选择。
    savedContextSelection = null;
    if (selectionRange) {
      // 使用 Range 的有序起点，而不是 Selection.anchor：反向拖选时 anchor 可能是选区末端。
      const startNode = selectionRange.startContainer;
      const element = startNode?.nodeType === Node.ELEMENT_NODE ? startNode : startNode?.parentElement;
      const paragraphNode = element?.closest("p");
      if (paragraphNode) {
        selectedParagraphIndex = nodes.indexOf(paragraphNode);
        if (selectedParagraphIndex >= 0) {
          try {
            const prefixRange = document.createRange();
            prefixRange.selectNodeContents(paragraphNode);
            prefixRange.setEnd(selectionRange.startContainer, selectionRange.startOffset);
            selectedOffset = Math.max(0, cleanText(prefixRange.toString() + "\u0000").length - 1);
          } catch { selectedOffset = 0; }
        }
      }
      if (selectedParagraphIndex < 0 && selectedText) {
        const normalized = cleanText(selectedText);
        selectedParagraphIndex = paragraphs.findIndex(p => p.includes(normalized));
        if (selectedParagraphIndex >= 0) selectedOffset = paragraphs[selectedParagraphIndex].indexOf(normalized);
      }
    } else if (!options.ignoreSelection && options.selectionText) {
      const normalized = cleanText(options.selectionText);
      if (normalized) {
        selectedParagraphIndex = paragraphs.findIndex(p => p.includes(normalized));
        if (selectedParagraphIndex >= 0) { selectedOffset = paragraphs[selectedParagraphIndex].indexOf(normalized); selectedText = normalized; }
      }
    }
    return { title: document.title, url: location.href, paragraphs, text: paragraphs.join("\n\n"), selectedParagraphIndex, selectedOffset, selectedText };
  }

  // 朗读开始后在网页内显示轻量悬浮控制栏，避免用户必须重新打开扩展弹窗。
  let toolbarHost = null;
  let toolbarShadow = null;
  let toolbarState = { isReading: false, isPaused: false };
  let toolbarBusy = false;

  function updateToolbar() {
    if (!toolbarHost) return;
    // Explicit display control is reliable even with Shadow DOM :host reset styles.
    toolbarHost.style.display = toolbarState.isReading ? "block" : "none";
    const toggle = toolbarShadow?.querySelector("[data-action='toggle']");
    if (toggle) {
      const glyph = toggle.querySelector(".glyph");
      if (glyph) {
        glyph.textContent = toolbarState.isPaused ? "▶" : "⏸";
        glyph.dataset.glyph = toolbarState.isPaused ? "play" : "pause";
      }
      toggle.title = toolbarState.isPaused ? "继续朗读" : "暂停朗读";
      toggle.setAttribute("aria-label", toggle.title);
    }
    for (const button of toolbarShadow?.querySelectorAll("button") || []) button.disabled = toolbarBusy;
  }

  function ensureToolbar() {
    if (toolbarHost || !document.documentElement) return;
    toolbarHost = document.createElement("div");
    toolbarHost.id = "mimo-reader-floating-controls";
    toolbarHost.style.cssText = "position:fixed;right:22px;bottom:22px;z-index:2147483647;";
    toolbarShadow = toolbarHost.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = globalThis.MimoTheme?.toolbarCss?.() || FALLBACK_TOOLBAR_CSS;
    const bar = document.createElement("div");
    bar.className = "bar";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", "MiMo Reader 朗读控制");
    const defs = [
      ["previous", "⏮", "上一段"],
      ["toggle", "⏸", "暂停朗读"],
      ["next", "⏭", "下一段"],
      ["stop", "⏹", "停止朗读"]
    ];
    for (const [action, glyph, title] of defs) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.action = action;
      const glyphSpan = document.createElement("span");
      glyphSpan.className = "glyph";
      glyphSpan.textContent = glyph;
      glyphSpan.dataset.glyph = action === "toggle" ? "pause" : action;
      button.appendChild(glyphSpan);
      button.title = title;
      button.setAttribute("aria-label", title);
      button.addEventListener("click", async () => {
        if (toolbarBusy) return;
        toolbarBusy = true;
        updateToolbar();
        try {
          if (action === "toggle") {
            await chrome.runtime.sendMessage({ type: "MIMO_PRIMARY_ACTION" });
          } else if (action === "previous" || action === "next") {
            await chrome.runtime.sendMessage({ type: "MIMO_NAVIGATE", delta: action === "previous" ? -1 : 1 });
          } else if (action === "stop") {
            await chrome.runtime.sendMessage({ type: "MIMO_STOP" });
          }
        } catch (error) {
          console.warn("MiMo Reader floating control failed:", error);
        } finally {
          toolbarBusy = false;
          await refreshToolbarState();
        }
      });
      bar.appendChild(button);
    }
    toolbarShadow.append(style, bar);
    document.documentElement.appendChild(toolbarHost);
    updateToolbar();
  }

  async function refreshToolbarState() {
    try {
      const state = await chrome.runtime.sendMessage({ type: "MIMO_GET_UI_STATE" });
      if (!state?.ok) return;
      toolbarState = { isReading: !!state.isReading, isPaused: !!state.isPaused };
      if (toolbarState.isReading) ensureToolbar();
      updateToolbar();
    } catch { /* The extension may be reloading. */ }
  }

  refreshToolbarState();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && (changes.isReading || changes.isPaused || changes.activeTabId)) refreshToolbarState();
  });

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type === "MIMO_EXTRACT") {
      try { sendResponse({ ok: true, data: extract({ ignoreSelection: !!msg.ignoreSelection, selectionText: msg.selectionText || "", preserveHighlight: !!msg.preserveHighlight }) }); }
      catch (e) { sendResponse({ ok: false, error: String(e) }); }
      return false;
    }
    if (msg?.type === "MIMO_HIGHLIGHT") {
      highlightParagraph(Number(msg.paragraphIndex));
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.type === "MIMO_CLEAR_HIGHLIGHT") {
      clearHighlight();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });
})();
