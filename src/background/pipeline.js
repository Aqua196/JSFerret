// 分析流水线：一个脚本从"被收集到"到"结果写入标签页状态"的全过程。
//
//   内联脚本  ─────────────────────────────┐
//   已加载脚本 → [闸门] → loadedLane → 下载 ─┼→ 提取引擎 → 合并到标签页 → 角标/持久化
//                                           │        │
//                                           │        ├→ webpack 运行时 / JS 引用 → [闸门] → activeLane → chunk（递归）
//                                           │        └→ sourceMappingURL → [闸门] → activeLane → .map → 逐个源码提取
//
// 关键约束：
//   - 所有网络请求都先过 checkFetch()（core/fetch-policy.js）；
//   - 主动拉取（chunk / sourcemap）只在 tab.scope.active（命中白名单）时发生，且受每页次数上限与请求间隔约束；
//   - 内联 data: sourcemap 不需要网络请求，只要开启了 sourcemap 解析就处理；
//   - URL 去重限定在当前标签页的同源上下文。

import { checkFetch } from '../core/fetch-policy.js';
import { evaluateFrameScope } from '../core/scope.js';
import { mergeFindings } from '../core/findings.js';
import { analyzeWebpack, resolvePublicPath, expandTemplate, resolveJsRef, serializeParts, deserializeParts } from '../core/webpack.js';
import {
  findSourceMapRef, isDataUri, decodeDataUri, resolveSourceMapUrl, guessSourceMapUrl, parseSourceMap, shouldSkipSource,
} from '../core/sourcemap.js';
import { Lane, fetchText } from './fetcher.js';
import { schedulePersist, MAX_FILES_PER_TAB, MAX_FINDINGS_PER_TAB, MAX_SOURCES_PER_FINDING } from './tab-state.js';
import { updateBadge } from './badge.js';

const MB = 1024 * 1024;
const ANALYZE_BUDGET_MS = 15000; // 单个文件的分析时间上限
const SOURCEMAP_BUDGET_MS = 30000; // 单个 sourcemap（所有源码合计）的分析时间上限
const MAX_SOURCEMAP_PATHS = 2000; // 文件记录里最多保留多少个源码路径
const MAX_URL_CHARS = 4096;
const MAX_INLINE_FILES = 500;
const MAX_INLINE_FILE_CHARS = 2_000_000;
const MAX_INLINE_CHARS = 16_000_000;
const MAX_CHUNK_TEMPLATES = 40;
const MAX_CHUNK_IDS = 2000;
const KEEPALIVE_MS = 20000;

const yieldToEventLoop = () => new Promise((r) => setTimeout(r, 0));

export function createPipeline({ getSettings, getEngine, isCurrentDocument }) {
  const requests = new Set();
  let currentSettings = null;
  const loadedLane = new Lane({ concurrency: 4 });
  const activeLane = new Lane({ concurrency: 1, interval: () => (currentSettings ? currentSettings.requestIntervalMs : 300) });

  // —— 让 service worker 在处理期间保持存活 ——
  // MV3 的 service worker 在 30 秒内没有事件或扩展 API 调用就会被回收；
  // 长时间分析大文件时定期调用一个无副作用的 API 续命，空闲后停止。
  let busy = 0;
  let keepAliveTimer = null;
  async function track(fn) {
    busy++;
    if (!keepAliveTimer) {
      keepAliveTimer = setInterval(() => chrome.runtime.getPlatformInfo().catch(() => {}), KEEPALIVE_MS);
    }
    try {
      return await fn();
    } finally {
      busy--;
      if (busy === 0) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
      }
    }
  }

  const alive = (tab, gen) => tab.generation === gen;
  const tagOf = (tab, gen) => `${tab.tabId}:${gen}`;
  const canAddFile = (tab) => tab.files.length < MAX_FILES_PER_TAB;
  const fileKey = (url, context) => `${new URL(context.frameUrl).origin} ${url}`;

  function changed(tab, settings) {
    schedulePersist(tab);
    updateBadge(tab, settings);
  }

  function finish(tab, rec, status, reason, settings) {
    rec.status = status;
    if (reason) rec.reason = reason;
    changed(tab, settings);
  }

  async function analyzeText(text, file, settings, extra = {}) {
    const engine = await getEngine();
    const r = engine.analyze(text, { file, deadline: Date.now() + ANALYZE_BUDGET_MS });
    return {
      findings: r.findings,
      jsRefs: r.jsRefs,
      truncated: r.truncated,
      webpack: settings.fetchChunks ? analyzeWebpack(text, { maxTemplates: MAX_CHUNK_TEMPLATES, maxIds: MAX_CHUNK_IDS }) : null,
      mapRef: settings.parseSourcemap ? findSourceMapRef(text) : null,
      headerMapRef: extra.headerMapRef || null,
      bytes: text.length,
    };
  }

  async function applyResult(tab, rec, result, { scriptUrl, depth, context }, settings) {
    const { findings } = result;
    const r = mergeFindings(tab.findings, findings, { maxSources: MAX_SOURCES_PER_FINDING, maxFindings: MAX_FINDINGS_PER_TAB });
    tab.stats.droppedFindings += r.dropped;
    rec.status = 'ok';
    rec.findings = findings.length;
    if (!rec.bytes) rec.bytes = result.bytes;
    if (result.truncated) rec.truncated = true;
    changed(tab, settings);
    discoverChunks(tab, rec, result, scriptUrl, depth, context, settings);
    await discoverSourcemap(tab, rec, result, scriptUrl, context, settings);
  }

  // —— 增强 1：webpack chunk 与 JS 引用 ——
  function discoverChunks(tab, rec, result, scriptUrl, depth, context, settings) {
    if (!result.webpack || !evaluateFrameScope(tab.pageUrl, context.frameUrl, settings).active) return;
    if (depth + 1 > settings.chunkDepth) return;
    if (!canAddFile(tab) || tab.stats.active >= settings.maxActiveFetches) return;
    // Only combine templates and IDs from the same frame document.
    const group = context.documentId;
    let changedTemplates = false;
    for (const t of result.webpack.templates) {
      if (tab.chunkTemplates.length >= MAX_CHUNK_TEMPLATES) break;
      const baseUrl = resolvePublicPath(t.publicPath, { scriptUrl, pageUrl: context.frameUrl });
      if (!baseUrl) continue;
      const parts = serializeParts(t.parts);
      const key = `${group}:${JSON.stringify(parts)}@${baseUrl}`;
      if (tab.chunkTemplates.some((x) => x.key === key)) continue;
      tab.chunkTemplates.push({ parts, baseUrl, group, key, from: rec.url });
      changedTemplates = true;
    }
    let changedIds = false;
    for (const id of result.webpack.chunkIds) {
      if (tab.chunkIds.size >= MAX_CHUNK_IDS) break;
      const key = `${group}:${id}`;
      if (!tab.chunkIds.has(key)) {
        tab.chunkIds.add(key);
        changedIds = true;
      }
    }
    if (changedTemplates || changedIds) {
      const prefix = `${group}:`;
      const ids = [...tab.chunkIds].filter((id) => id.startsWith(prefix)).map((id) => id.slice(prefix.length));
      for (const t of tab.chunkTemplates) {
        if (t.group !== group) continue;
        for (const url of expandTemplate({ parts: deserializeParts(t.parts), baseUrl: t.baseUrl }, ids)) {
          if (!canAddFile(tab)) return;
          enqueueActive(tab, [url], 'chunk', { from: t.from, depth: depth + 1, priority: 0, via: 'webpack 运行时', context }, settings);
        }
      }
    }
    for (const ref of result.jsRefs) {
      if (!canAddFile(tab)) return;
      const urls = resolveJsRef(ref, { scriptUrl, pageUrl: context.frameUrl });
      if (urls.length) enqueueActive(tab, urls, 'chunk', { from: rec.url, depth: depth + 1, priority: 2, via: `代码引用 "${ref}"`, context }, settings);
    }
  }

  // —— 增强 2：sourcemap ——
  async function discoverSourcemap(tab, rec, result, scriptUrl, context, settings) {
    if (!settings.parseSourcemap || !canAddFile(tab)) return;
    const ref = result.mapRef || result.headerMapRef;
    if (ref && isDataUri(ref)) {
      // 内联 map：不发网络请求，所以不要求白名单
      const id = `${rec.id}#inline-map`;
      if (tab.seen.has(id)) return;
      tab.seen.add(id);
      const mapRec = tab.addFile({ id, url: `${rec.url}#inline-sourcemap`, kind: 'sourcemap', status: 'running', from: rec.url });
      const text = decodeDataUri(ref);
      if (!text) return finish(tab, mapRec, 'error', 'data: URI 解码失败', settings);
      if (text.length > settings.maxSourcemapSizeMB * MB) return finish(tab, mapRec, 'skipped', '内联 sourcemap 超过大小上限', settings);
      await processSourcemap(tab, tab.generation, mapRec, text, settings);
      return;
    }
    if (!evaluateFrameScope(tab.pageUrl, context.frameUrl, settings).active) return;
    if (ref) {
      const url = resolveSourceMapUrl(ref, scriptUrl);
      if (url) enqueueActive(tab, [url], 'sourcemap', { from: rec.url, depth: 0, priority: 1, context }, settings);
    } else if (settings.guessSourcemap && rec.kind !== 'inline') {
      const url = guessSourceMapUrl(scriptUrl);
      if (url) enqueueActive(tab, [url], 'sourcemap', { from: rec.url, depth: 0, priority: 3, guessed: true, context }, settings);
    }
  }

  async function processSourcemap(tab, gen, rec, text, settings) {
    let map;
    try {
      map = parseSourceMap(text);
    } catch (e) {
      return finish(tab, rec, 'error', `sourcemap 解析失败：${e.message}`, settings);
    }
    const engine = await getEngine();
    if (!alive(tab, gen)) return;
    const deadline = Date.now() + SOURCEMAP_BUDGET_MS;
    const found = new Map();
    let truncated = false;
    let analyzed = 0;
    for (const s of map.sources) {
      if (Date.now() > deadline) {
        truncated = true;
        break;
      }
      if (!s.content || shouldSkipSource(s.path, { includeNodeModules: settings.sourcemapNodeModules })) continue;
      const r = engine.analyze(s.content, { file: s.path, via: rec.url, deadline });
      const merged = mergeFindings(found, r.findings, { maxSources: MAX_SOURCES_PER_FINDING, maxFindings: MAX_FINDINGS_PER_TAB });
      if (r.truncated || merged.dropped) truncated = true;
      analyzed++;
      if (analyzed % 20 === 0) {
        await yieldToEventLoop();
        if (!alive(tab, gen)) return;
      }
    }
    const r = mergeFindings(tab.findings, [...found.values()], { maxSources: MAX_SOURCES_PER_FINDING, maxFindings: MAX_FINDINGS_PER_TAB });
    tab.stats.droppedFindings += r.dropped;
    rec.status = 'ok';
    rec.findings = found.size;
    rec.sources = map.sources.slice(0, MAX_SOURCEMAP_PATHS).map((s) => s.path.slice(0, MAX_URL_CHARS));
    rec.sourcesTotal = map.sources.length;
    rec.sourcesWithContent = map.sources.reduce((count, s) => count + Number(!!s.content), 0);
    rec.analyzedSources = analyzed;
    if (truncated) rec.truncated = true;
    if (!rec.sourcesWithContent) rec.reason = 'map 中没有 sourcesContent，只能拿到源码文件路径';
    changed(tab, settings);
  }

  // —— 排队 ——
  function checkTarget(tab, url, kind, context, settings) {
    const scope = evaluateFrameScope(tab.pageUrl, context.frameUrl, settings);
    const enabled = { loaded: settings.analyzeExternal, chunk: settings.fetchChunks, sourcemap: settings.parseSourcemap }[kind];
    if (!enabled || !scope.enabled || (kind !== 'loaded' && !scope.active)) {
      return { ok: false, reason: '当前设置不允许该请求' };
    }
    return checkFetch({ url, kind, pageUrl: tab.pageUrl, frameUrl: context.frameUrl, whitelist: settings.whitelist, blacklist: settings.blacklist });
  }

  function queueJob(lane, tab, rec, candidates, kind, opts, settings) {
    const gen = tab.generation;
    if (!lane.push(() => runFetchJob(tab, gen, rec, candidates, kind, opts), { priority: opts.priority, tag: tagOf(tab, gen) })) {
      return finish(tab, rec, 'skipped', '后台队列已满', settings);
    }
    tab.stats.pending++;
  }

  function enqueueActive(tab, urls, kind, opts, settings) {
    urls = urls.filter((u) => u.length <= MAX_URL_CHARS);
    if (!urls.length || !canAddFile(tab)) return;
    // 同一个引用的候选地址只要有一个处理过，就不再请求（避免同一个 chunk 被两种拼法重复拉取）
    const keys = urls.map((u) => fileKey(u, opts.context));
    if (keys.some((key) => tab.seen.has(key))) return;
    for (const key of keys) tab.seen.add(key);
    const candidates = [];
    let blockedReason = '';
    for (const u of urls) {
      const gate = checkTarget(tab, u, kind, opts.context, settings);
      if (gate.ok) candidates.push(u);
      else if (!blockedReason) blockedReason = gate.reason;
    }
    const rec = tab.addFile({
      id: keys[0], url: urls[0], kind, status: 'queued', from: opts.from, depth: opts.depth, via: opts.via, guessed: opts.guessed || undefined,
    });
    if (!candidates.length) return finish(tab, rec, 'blocked', blockedReason, settings);
    if (tab.stats.active >= settings.maxActiveFetches) {
      return finish(tab, rec, 'skipped', `已达每页主动拉取上限（${settings.maxActiveFetches}），可在设置中调整`, settings);
    }
    queueJob(activeLane, tab, rec, candidates, kind, opts, settings);
    changed(tab, settings);
  }

  function enqueueLoaded(tab, url, context, settings) {
    if (!canAddFile(tab) || url.length > MAX_URL_CHARS) return;
    const id = fileKey(url, context);
    if (tab.seen.has(id)) return;
    tab.seen.add(id);
    const rec = tab.addFile({ id, url, kind: 'loaded', status: 'queued', frame: context.frameUrl !== tab.pageUrl ? context.frameUrl : undefined });
    const gate = checkTarget(tab, url, 'loaded', context, settings);
    if (!gate.ok) return finish(tab, rec, 'skipped', gate.reason, settings);
    if (tab.stats.loaded >= settings.maxLoadedScripts) {
      return finish(tab, rec, 'skipped', `已达每页已加载脚本上限（${settings.maxLoadedScripts}）`, settings);
    }
    tab.stats.loaded++;
    queueJob(loadedLane, tab, rec, [url], 'loaded', { depth: 0, context }, settings);
  }

  async function runFetchJob(tab, gen, rec, candidates, kind, opts) {
    return track(async () => {
      let settings;
      const { context } = opts;
      try {
        if (!alive(tab, gen)) return;
        settings = await getSettings();
        if (!alive(tab, gen)) return;
        currentSettings = settings;
        rec.status = 'running';
        changed(tab, settings);
        let lastReason = '';
        let attempted = 0;
        for (const url of candidates) {
          const current = await isCurrentDocument(tab.tabId, context);
          settings = await getSettings();
          if (!alive(tab, gen)) return;
          if (!current) return finish(tab, rec, 'blocked', '来源文档已离开', settings);
          const gate = checkTarget(tab, url, kind, context, settings);
          if (!gate.ok) {
            lastReason = gate.reason;
            continue;
          }
          // 2. 主动拉取占用每页预算
          if (kind !== 'loaded') {
            if (tab.stats.active >= settings.maxActiveFetches) {
              lastReason = `已达每页主动拉取上限（${settings.maxActiveFetches}）`;
              break;
            }
            tab.stats.active++;
          }
          attempted++;
          const maxBytes = (kind === 'sourcemap' ? settings.maxSourcemapSizeMB : settings.maxFileSizeMB) * MB;
          const request = { tabId: tab.tabId, context, controller: new AbortController() };
          requests.add(request);
          let res;
          try {
            res = await fetchText(url, { credentials: gate.credentials, maxBytes, signal: request.controller.signal });
          } finally {
            requests.delete(request);
          }
          if (!alive(tab, gen)) return;
          if (request.controller.signal.aborted) return finish(tab, rec, 'blocked', '请求已取消', settings);
          if (!res.ok) {
            lastReason = res.reason;
            continue;
          }
          rec.url = url;
          rec.bytes = res.bytes;
          if (kind === 'sourcemap') {
            await processSourcemap(tab, gen, rec, res.text, settings);
          } else {
            const result = await analyzeText(res.text, url, settings, { headerMapRef: res.sourcemapHeader });
            if (!alive(tab, gen)) return;
            await applyResult(tab, rec, result, { scriptUrl: url, depth: opts.depth, context }, settings);
          }
          return;
        }
        // 所有候选地址都失败了
        let reason = lastReason || '请求失败';
        if (candidates.length > 1) reason += `（共尝试 ${attempted} 个候选地址）`;
        if (!attempted && !/上限/.test(reason)) finish(tab, rec, 'blocked', reason, settings);
        else if (opts.guessed) finish(tab, rec, 'skipped', `猜测的 .map 不存在：${reason}`, settings);
        else finish(tab, rec, /上限/.test(reason) ? 'skipped' : 'error', reason, settings);
      } finally {
        if (alive(tab, gen)) {
          tab.stats.pending = Math.max(0, tab.stats.pending - 1);
          schedulePersist(tab);
        }
      }
    });
  }

  // —— 对外接口 ——

  /** 处理 content script 发来的一批脚本。 */
  async function handleScripts(tab, { inline = [], external = [], context }) {
    const gen = tab.generation;
    const settings = await getSettings();
    if (!alive(tab, gen) || !evaluateFrameScope(tab.pageUrl, context.frameUrl, settings).enabled) return;
    currentSettings = settings;
    if (settings.analyzeExternal) {
      for (const url of external.slice(0, 128)) if (typeof url === 'string') enqueueLoaded(tab, url, context, settings);
    }
    if (settings.analyzeInline) {
      for (const s of inline.slice(0, 500)) {
        if (!alive(tab, gen)) return;
        if (!canAddFile(tab) || tab.inlineCount >= MAX_INLINE_FILES || tab.inlineChars >= MAX_INLINE_CHARS) break;
        const latest = await getSettings();
        if (!alive(tab, gen) || !latest.analyzeInline || !evaluateFrameScope(tab.pageUrl, context.frameUrl, latest).enabled) return;
        if (s && typeof s.text === 'string' && typeof s.hash === 'string') await track(() => processInline(tab, s, context, latest));
      }
    }
    changed(tab, settings);
  }

  async function processInline(tab, s, context, settings) {
    if (!canAddFile(tab) || tab.inlineCount >= MAX_INLINE_FILES || s.hash.length > 32 || s.text.length > MAX_INLINE_FILE_CHARS || tab.inlineChars + s.text.length > MAX_INLINE_CHARS) return;
    const { frameUrl } = context;
    const id = `inline:${context.documentId}:${s.hash}`;
    if (tab.seen.has(id)) return;
    tab.seen.add(id);
    tab.inlineChars += s.text.length;
    const n = ++tab.inlineCount;
    const base = frameUrl || tab.pageUrl;
    const label = `${base.split('#')[0]}#inline-${n}`;
    const rec = tab.addFile({
      id, url: label, kind: 'inline', status: 'running', bytes: s.text.length,
      frame: frameUrl && frameUrl !== tab.pageUrl ? frameUrl : undefined, scriptType: s.type || undefined,
    });
    const gen = tab.generation;
    const result = await analyzeText(s.text, label, settings);
    if (!alive(tab, gen)) return;
    await applyResult(tab, rec, result, { scriptUrl: base, depth: 0, context }, settings);
    await yieldToEventLoop();
  }

  /** 丢弃某个标签页尚未开始的任务（页面跳转、重新扫描、关闭时）。 */
  function cancelTab(tabId) {
    const match = (tag) => typeof tag === 'string' && tag.startsWith(`${tabId}:`);
    loadedLane.drop(match);
    activeLane.drop(match);
    abortRequests((request) => request.tabId === tabId);
  }

  function abortRequests(predicate) {
    for (const request of requests) {
      if (predicate(request)) request.controller.abort();
    }
  }

  return { handleScripts, cancelTab, abortRequests };
}
