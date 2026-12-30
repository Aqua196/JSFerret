// Content script：在页面里收集脚本，交给 service worker 分析。
//
// 只做"收集"：
//   - 内联 <script> 的文本（包括 type="application/json" 的状态数据，如 __NEXT_DATA__）
//   - 外链脚本的 URL：可信的脚本 load 事件和带成功状态的 Resource Timing。
//   - SPA 后续动态插入的脚本（MutationObserver）
// 不做：分析（在 service worker 里做，不占页面主线程）、任何网络请求。
//
// 为什么 run_at 是 document_start：PerformanceObserver 要尽早注册；
// 内联脚本则等 DOMContentLoaded 后再统一读取，因为解析器插入 <script> 时文本可能还没写完整。
//
// 这是普通脚本（MV3 的静态 content script 不支持 ES 模块），所以常量是 src/shared/messages.js 的副本。

(() => {
  'use strict';

  // 防止重复注入（弹窗"重新扫描"时可能用 scripting.executeScript 再注入一次）
  if (globalThis.__jsferretCollector) return;
  globalThis.__jsferretCollector = true;

  const MSG = { PAGE_INIT: 'jsf:page-init', SCRIPTS: 'jsf:scripts', RESEND: 'jsf:resend' };
  const MAX_INLINE_CHARS = 2_000_000; // 单个内联脚本上限
  const MAX_BATCH_CHARS = 8_000_000; // 单条消息上限（runtime 消息有 64MB 限制，留足余量）
  const MAX_EXTERNAL = 2000;
  const MAX_INLINE = 500;
  const MAX_INLINE_TOTAL = 16_000_000;
  const MAX_URL_CHARS = 4096;
  const MIN_INLINE_CHARS = 16;
  const FLUSH_DELAY_MS = 600;

  let token = newToken();
  let active = false;
  let options = { analyzeInline: true, analyzeExternal: true };
  let domReady = document.readyState !== 'loading';
  const sentUrls = new Set();
  const loadedUrls = new Set();
  const sentInline = new Set();
  let inlineChars = 0;
  let pendingInline = [];
  let pendingExternal = [];
  let flushTimer = 0;
  let perfObserver = null;
  let mutationObserver = null;

  function newToken() {
    try {
      return crypto.randomUUID();
    } catch {
      return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    }
  }

  // FNV-1a 32 位哈希 + 长度：只用于去重，不需要密码学强度
  function hashText(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16) + ':' + s.length;
  }

  function absolutize(u) {
    try {
      return new URL(u, document.baseURI).href;
    } catch {
      return null;
    }
  }

  function addExternal(raw) {
    if (!raw || raw.length > MAX_URL_CHARS) return;
    const abs = absolutize(raw);
    if (!abs || !/^https?:/i.test(abs)) return;
    const url = abs.split('#')[0];
    if (!loadedUrls.has(url)) {
      if (loadedUrls.size >= MAX_EXTERNAL) return;
      loadedUrls.add(url);
    }
    if (!active || !options.analyzeExternal || sentUrls.has(url)) return;
    sentUrls.add(url);
    pendingExternal.push(url);
    scheduleFlush();
  }

  function addInline(el) {
    if (!active || !options.analyzeInline || el.src || sentInline.size >= MAX_INLINE || inlineChars >= MAX_INLINE_TOTAL) return;
    let text = el.textContent || '';
    if (text.trim().length < MIN_INLINE_CHARS) return;
    if (text.length > MAX_INLINE_CHARS) text = text.slice(0, MAX_INLINE_CHARS);
    if (inlineChars + text.length > MAX_INLINE_TOTAL) return;
    const hash = hashText(text);
    if (sentInline.has(hash)) return;
    sentInline.add(hash);
    inlineChars += text.length;
    pendingInline.push({ hash, text, type: (el.type || '').toLowerCase() });
    scheduleFlush();
  }

  function scanDom() {
    for (const s of document.scripts) addInline(s);
  }

  function isScriptEntry(e) {
    if (e.responseStatus < 200 || e.responseStatus >= 300 || !e.responseStatus) return false;
    if (e.initiatorType === 'script') return true;
    const path = String(e.name).split(/[?#]/)[0];
    return /\.m?js$/i.test(path);
  }

  function scanPerformance() {
    try {
      for (const e of performance.getEntriesByType('resource')) if (isScriptEntry(e)) addExternal(e.name);
    } catch {
      /* 某些页面禁用了 performance */
    }
  }

  function scheduleFlush() {
    if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_DELAY_MS);
  }

  function flush() {
    flushTimer = 0;
    if (!active) return;
    while (pendingInline.length || pendingExternal.length) {
      const inline = [];
      let size = 0;
      while (pendingInline.length && (inline.length === 0 || size + pendingInline[0].text.length <= MAX_BATCH_CHARS)) {
        const item = pendingInline.shift();
        size += item.text.length;
        inline.push(item);
      }
      const external = pendingExternal.splice(0, 128);
      send({ type: MSG.SCRIPTS, token, inline, external });
    }
  }

  function send(message) {
    try {
      return chrome.runtime.sendMessage(message).catch(() => stop());
    } catch {
      // 扩展被重新加载后，旧页面里的 content script 会失去连接
      stop();
      return Promise.resolve(null);
    }
  }

  function start() {
    active = true;
    if (options.analyzeExternal) {
      for (const url of loadedUrls) addExternal(url);
      scanPerformance();
      try {
        perfObserver = new PerformanceObserver((list) => {
          for (const e of list.getEntries()) if (isScriptEntry(e)) addExternal(e.name);
        });
        perfObserver.observe({ type: 'resource', buffered: true });
      } catch {
        /* 不支持 PerformanceObserver */
      }
    }
    mutationObserver = new MutationObserver((records) => {
      // DOMContentLoaded 之前交给 scanDom 统一处理（避免读到写了一半的内联脚本）
      if (!domReady) return;
      for (const r of records) {
        for (const node of r.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.nodeName === 'SCRIPT') addInline(node);
          else if (node.getElementsByTagName) {
            for (const s of node.getElementsByTagName('script')) addInline(s);
          }
        }
      }
    });
    mutationObserver.observe(document, { childList: true, subtree: true });
    if (domReady) scanDom();
  }

  function stop() {
    active = false;
    if (perfObserver) perfObserver.disconnect();
    if (mutationObserver) mutationObserver.disconnect();
    perfObserver = null;
    mutationObserver = null;
    clearTimeout(flushTimer);
    flushTimer = 0;
    pendingInline = [];
    pendingExternal = [];
  }

  async function init() {
    let res = null;
    try {
      res = await chrome.runtime.sendMessage({ type: MSG.PAGE_INIT, token });
    } catch {
      return;
    }
    if (!res || !res.enabled) return; // 不在作用域内：什么都不做，只保留下面的 RESEND 监听
    options = { analyzeInline: res.analyzeInline !== false, analyzeExternal: res.analyzeExternal !== false };
    start();
  }

  function restart() {
    stop();
    sentUrls.clear();
    sentInline.clear();
    inlineChars = 0;
    token = newToken();
    init();
  }

  // Cross-origin resource timing may hide the status. Capture browser load events early.
  document.addEventListener('load', (e) => {
    const node = e.target;
    if (e.isTrusted && node?.nodeName === 'SCRIPT' && node.src) addExternal(node.src);
  }, true);

  document.addEventListener(
    'DOMContentLoaded',
    () => {
      domReady = true;
      if (active) scanDom();
    },
    { once: true },
  );
  window.addEventListener(
    'load',
    () => {
      if (active) {
        scanDom();
        scanPerformance();
      }
    },
    { once: true },
  );
  // 从往返缓存（bfcache）恢复时，页面不会重新执行 content script，但后台已经切换到别的页面了
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) restart();
  });

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.type === MSG.RESEND) {
      restart();
      sendResponse({ ok: true });
    }
  });

  // 预渲染（Speculation Rules）的页面在用户真正打开之前不应该占用这个标签页的结果
  if (document.prerendering) {
    document.addEventListener('prerenderingchange', () => init(), { once: true });
  } else {
    init();
  }
})();
