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

  const MSG = { PAGE_INIT: 'jsf:page-init', SCRIPTS: 'jsf:scripts', RESEND: 'jsf:resend', STOP: 'jsf:stop' };
  const MAX_INLINE_CHARS = 2_000_000; // 单个内联脚本上限
  const MAX_BATCH_CHARS = 8_000_000; // 单条消息上限（runtime 消息有 64MB 限制，留足余量）
  const MAX_EXTERNAL = 2000;
  const MAX_INLINE = 500;
  const MAX_INLINE_TOTAL = 16_000_000;
  const MAX_URL_CHARS = 4096;
  const MAX_TYPE_CHARS = 128;
  const MAX_DROPPED_FILES = MAX_EXTERNAL + MAX_INLINE;
  const MIN_INLINE_CHARS = 16;
  const FLUSH_DELAY_MS = 600;

  let token = null;
  let revision = 0;
  let options = { analyzeInline: true, analyzeExternal: true };
  let domReady = document.readyState !== 'loading';
  const sentUrls = new Set();
  const sentInline = new Set();
  const sentInlineSamples = new Set();
  const dropped = new Set();
  let pendingDropped = 0;
  let inlineChars = 0;
  let pendingInline = [];
  let pendingExternal = [];
  let flushTimer = 0;
  let perfObserver = null;
  let mutationObserver = null;

  // FNV-1a 32 位哈希 + 长度：只用于去重，不需要密码学强度
  function hashText(s) {
    const imul = Math.imul;
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16) + ':' + s.length;
  }

  // 超出预算后只对有限片段做去重，不保存遗漏的正文或 URL。样本相同或达到上限时计数为下界。
  function sampleKey(s) {
    if (s.length <= 384) return hashText(s);
    const middle = Math.floor(s.length / 2);
    const sample = s.slice(0, 128) + s.slice(middle - 64, middle + 64) + s.slice(-128);
    return s.length + ':' + hashText(sample);
  }

  function recordDrop(key) {
    if (dropped.size >= MAX_DROPPED_FILES || dropped.has(key)) return;
    dropped.add(key);
    pendingDropped++;
    scheduleFlush();
  }

  function absolutize(u) {
    try {
      return new URL(u, document.baseURI).href;
    } catch {
      return null;
    }
  }

  function addExternal(raw) {
    if (!token || !options.analyzeExternal || !raw) return;
    const oversized = raw.length > MAX_URL_CHARS;
    if ((oversized || sentUrls.size >= MAX_EXTERNAL) && dropped.size >= MAX_DROPPED_FILES) return;
    const abs = oversized ? raw : absolutize(raw);
    if (!abs || !/^https?:/i.test(abs)) return;
    // 超长 URL 也按去掉片段后的地址去重。多保留一个字符就能判断是否超限。
    const url = abs.slice(0, MAX_URL_CHARS + 1).split('#', 1)[0];
    if (sentUrls.has(url)) return;
    if (oversized || sentUrls.size >= MAX_EXTERNAL || url.length > MAX_URL_CHARS) {
      recordDrop('url:' + sampleKey(url));
      return;
    }
    sentUrls.add(url);
    pendingExternal.push(url);
    scheduleFlush();
  }

  function addInline(el) {
    if (!token || !options.analyzeInline || el.src) return;
    const full = sentInline.size >= MAX_INLINE || inlineChars + MIN_INLINE_CHARS > MAX_INLINE_TOTAL;
    if (full && dropped.size >= MAX_DROPPED_FILES) return;
    const raw = el.textContent || '';
    if (raw.length < MIN_INLINE_CHARS) return;
    const truncated = raw.length > MAX_INLINE_CHARS;
    const text = truncated ? raw.slice(0, MAX_INLINE_CHARS) : raw;
    const overBudget = full || inlineChars + text.length > MAX_INLINE_TOTAL;
    if (overBudget && dropped.size >= MAX_DROPPED_FILES) return;
    const key = sampleKey(text);
    const sample = (truncated ? 'partial:' : 'inline:') + key;
    if (overBudget && (sentInlineSamples.has(sample) || dropped.has(sample))) return;
    if (text.trim().length < MIN_INLINE_CHARS) {
      if (truncated) recordDrop(sample);
      return;
    }
    if (overBudget) {
      recordDrop(sample);
      return;
    }
    const hash = hashText(text);
    if (sentInline.has(hash)) {
      // 一个完整脚本与更长脚本的截断前缀相同，后者无法再作为独立文件发送。
      if (truncated && !sentInlineSamples.has(sample)) recordDrop(sample);
      return;
    }
    sentInline.add(hash);
    sentInlineSamples.add(sample);
    if (truncated) sentInlineSamples.add('inline:' + key);
    inlineChars += text.length;
    const type = (el.type || '').slice(0, MAX_TYPE_CHARS).toLowerCase().slice(0, MAX_TYPE_CHARS);
    const item = { hash, text, type };
    if (truncated) item.truncated = true;
    pendingInline.push(item);
    scheduleFlush();
  }

  function scanDom() {
    for (const s of document.scripts) addInline(s);
  }

  function isScriptEntry(e) {
    if (e.responseStatus < 200 || e.responseStatus >= 300 || !e.responseStatus) return false;
    if (e.initiatorType === 'script') return true;
    const path = String(e.name).split(/[?#]/, 1)[0];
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
    if (!token) return;
    while (pendingInline.length || pendingExternal.length || pendingDropped) {
      const inline = [];
      let size = 0;
      while (pendingInline.length && (inline.length === 0 || size + pendingInline[0].text.length <= MAX_BATCH_CHARS)) {
        const item = pendingInline.shift();
        size += item.text.length;
        inline.push(item);
      }
      const external = pendingExternal.splice(0, 128);
      const message = { type: MSG.SCRIPTS, token, inline, external };
      if (pendingDropped) {
        message.droppedFiles = pendingDropped;
        pendingDropped = 0;
      }
      send(message);
    }
  }

  async function send(message) {
    const current = revision;
    try {
      const res = await chrome.runtime.sendMessage(message);
      if (current === revision && !res?.ok) stop();
    } catch {
      // 扩展被重新加载后，旧页面里的 content script 会失去连接
      if (current === revision) stop();
    }
  }

  function onScriptLoad(e) {
    const node = e.target;
    if (e.isTrusted && node?.nodeName === 'SCRIPT' && node.src) addExternal(node.src);
  }

  function start() {
    const current = revision;
    if (options.analyzeExternal) {
      document.addEventListener('load', onScriptLoad, true);
      scanPerformance();
      try {
        perfObserver = new PerformanceObserver((list) => {
          if (current !== revision) return;
          for (const e of list.getEntries()) if (isScriptEntry(e)) addExternal(e.name);
        });
        perfObserver.observe({ type: 'resource', buffered: true });
      } catch {
        /* 不支持 PerformanceObserver */
      }
    }
    if (!options.analyzeInline) return;
    mutationObserver = new MutationObserver((records) => {
      // DOMContentLoaded 之前交给 scanDom 统一处理（避免读到写了一半的内联脚本）
      if (!domReady || current !== revision) return;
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
    revision++;
    token = null;
    document.removeEventListener('load', onScriptLoad, true);
    if (perfObserver) perfObserver.disconnect();
    if (mutationObserver) mutationObserver.disconnect();
    perfObserver = null;
    mutationObserver = null;
    clearTimeout(flushTimer);
    flushTimer = 0;
    pendingInline = [];
    pendingExternal = [];
    sentUrls.clear();
    sentInline.clear();
    sentInlineSamples.clear();
    dropped.clear();
    pendingDropped = 0;
    inlineChars = 0;
  }

  async function init() {
    stop();
    if (document.prerendering) return;
    const current = revision;
    let res = null;
    try {
      res = await chrome.runtime.sendMessage({ type: MSG.PAGE_INIT });
    } catch {
      return;
    }
    if (current !== revision || !res?.enabled || !res.token) return;
    token = res.token;
    options = { analyzeInline: res.analyzeInline !== false, analyzeExternal: res.analyzeExternal !== false };
    start();
  }

  document.addEventListener(
    'DOMContentLoaded',
    () => {
      domReady = true;
      if (token && options.analyzeInline) scanDom();
    },
    { once: true },
  );
  window.addEventListener(
    'load',
    () => {
      if (token && options.analyzeInline) scanDom();
      if (token && options.analyzeExternal) scanPerformance();
    },
    { once: true },
  );
  // 从往返缓存（bfcache）恢复时，页面不会重新执行 content script，但后台已经切换到别的页面了
  window.addEventListener('pagehide', stop);
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) init();
  });

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return;
    if (msg?.type === MSG.STOP) {
      if (!token || token === msg.token) stop();
      sendResponse({ ok: true });
    } else if (msg?.type === MSG.RESEND) {
      init();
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
