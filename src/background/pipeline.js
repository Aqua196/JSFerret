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
//   - 分析结果按 URL 缓存在内存（LRU），同一个 CDN 脚本在多个标签页之间只下载、分析一次。

import { checkFetch } from '../core/fetch-policy.js';
import { mergeFindings } from '../core/findings.js';
import { analyzeWebpack, resolvePublicPath, expandTemplate, resolveJsRef, serializeParts, deserializeParts } from '../core/webpack.js';
import {
  findSourceMapRef, isDataUri, decodeDataUri, resolveSourceMapUrl, guessSourceMapUrl, parseSourceMap, shouldSkipSource,
} from '../core/sourcemap.js';
import { Lane, fetchText } from './fetcher.js';
import { schedulePersist, MAX_FINDINGS_PER_TAB, MAX_SOURCES_PER_FINDING } from './tab-state.js';
import { updateBadge } from './badge.js';

const MB = 1024 * 1024;
const ANALYZE_BUDGET_MS = 15000; // 单个文件的分析时间上限
const SOURCEMAP_BUDGET_MS = 30000; // 单个 sourcemap（所有源码合计）的分析时间上限
const MAX_SOURCEMAP_PATHS = 2000; // 文件记录里最多保留多少个源码路径
const CACHE_LIMIT = 200; // 分析结果缓存条数
const KEEPALIVE_MS = 20000;

const yieldToEventLoop = () => new Promise((r) => setTimeout(r, 0));

export function createPipeline({ getSettings, getEngine }) {
  const cache = new Map(); // key → 分析结果（LRU：读取时移到末尾）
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
      if (busy === 0 && loadedLane.size === 0 && activeLane.size === 0) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
      }
    }
  }

  function cacheGet(key) {
    const v = cache.get(key);
    if (v) {
      cache.delete(key);
      cache.set(key, v);
    }
    return v;
  }
  function cacheSet(key, v) {
    cache.set(key, v);
    while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  }

  const alive = (tab, gen) => tab.generation === gen;
  const tagOf = (tab, gen) => `${tab.tabId}:${gen}`;

  function changed(tab, settings) {
    schedulePersist(tab);
    updateBadge(tab, settings);
  }

  function finish(tab, rec, status, reason, settings) {
    rec.status = status;
    if (reason) rec.reason = reason;
    changed(tab, settings);
  }

  /** 分析一段文本（带缓存）。返回 { findings, jsRefs, truncated, webpack, mapRef, headerMapRef, bytes, file, cached? } */
  async function analyzeText(key, text, file, extra = {}) {
    const hit = cacheGet(key);
    if (hit) return { ...hit, cached: true };
    const engine = await getEngine();
    const r = engine.analyze(text, { file, deadline: Date.now() + ANALYZE_BUDGET_MS });
    const result = {
      findings: r.findings,
      jsRefs: r.jsRefs,
      truncated: r.truncated,
      webpack: analyzeWebpack(text),
      mapRef: findSourceMapRef(text),
      headerMapRef: extra.headerMapRef || null,
      bytes: text.length,
      file,
    };
    cacheSet(key, result);
    return result;
  }

  /** 缓存命中时，结果里的来源文件名可能是别的页面的（例如内联脚本），换成当前记录的。 */
  function relabel(findings, from, to) {
    return findings.map((f) => ({ ...f, sources: (f.sources || []).map((s) => (s.file === from ? { ...s, file: to } : s)) }));
  }

  async function applyResult(tab, rec, result, { scriptUrl, depth }, settings) {
    const findings = result.file && result.file !== rec.url ? relabel(result.findings, result.file, rec.url) : result.findings;
    const r = mergeFindings(tab.findings, findings, { maxSources: MAX_SOURCES_PER_FINDING, maxFindings: MAX_FINDINGS_PER_TAB });
    tab.stats.droppedFindings += r.dropped;
    rec.status = result.cached ? 'cached' : 'ok';
    rec.findings = findings.length;
    if (!rec.bytes) rec.bytes = result.bytes;
    if (result.truncated) rec.truncated = true;
    changed(tab, settings);
    discoverChunks(tab, rec, result, scriptUrl, depth, settings);
    await discoverSourcemap(tab, rec, result, scriptUrl, settings);
  }

  // —— 增强 1：webpack chunk 与 JS 引用 ——
  function discoverChunks(tab, rec, result, scriptUrl, depth, settings) {
    if (!settings.fetchChunks || !tab.scope.active) return;
    if (depth + 1 > settings.chunkDepth) return;
    let changedTemplates = false;
    for (const t of result.webpack.templates) {
      const baseUrl = resolvePublicPath(t.publicPath, { scriptUrl, pageUrl: tab.pageUrl });
      if (!baseUrl) continue;
      const parts = serializeParts(t.parts);
      const key = `${JSON.stringify(parts)}@${baseUrl}`;
      if (tab.chunkTemplates.some((x) => x.key === key)) continue;
      tab.chunkTemplates.push({ parts, baseUrl, key, from: rec.url });
      changedTemplates = true;
    }
    let changedIds = false;
    for (const id of result.webpack.chunkIds) {
      if (!tab.chunkIds.has(id)) {
        tab.chunkIds.add(id);
        changedIds = true;
      }
    }
    if (changedTemplates || changedIds) {
      const ids = [...tab.chunkIds];
      for (const t of tab.chunkTemplates) {
        for (const url of expandTemplate({ parts: deserializeParts(t.parts), baseUrl: t.baseUrl }, ids)) {
          enqueueActive(tab, [url], 'chunk', { from: t.from, depth: depth + 1, priority: 0, via: 'webpack 运行时' }, settings);
        }
      }
    }
    for (const ref of result.jsRefs) {
      const urls = resolveJsRef(ref, { scriptUrl, pageUrl: tab.pageUrl });
      if (urls.length) enqueueActive(tab, urls, 'chunk', { from: rec.url, depth: depth + 1, priority: 2, via: `代码引用 "${ref}"` }, settings);
    }
  }

  // —— 增强 2：sourcemap ——
  async function discoverSourcemap(tab, rec, result, scriptUrl, settings) {
    if (!settings.parseSourcemap) return;
    const ref = result.mapRef || result.headerMapRef;
    if (ref && isDataUri(ref)) {
      // 内联 map：不发网络请求，所以不要求白名单
      const id = `${rec.id}#inline-map`;
      if (tab.seen.has(id)) return;
      tab.seen.add(id);
      const mapRec = tab.addFile({ id, url: `${rec.url}#inline-sourcemap`, kind: 'sourcemap', status: 'running', from: rec.url });
      const text = decodeDataUri(ref);
      if (!text) return finish(tab, mapRec, 'error', 'data: URI 解码失败', settings);
      await processSourcemap(tab, tab.generation, mapRec, text, settings);
      return;
    }
    if (!tab.scope.active) return;
    if (ref) {
      const url = resolveSourceMapUrl(ref, scriptUrl);
      if (url) enqueueActive(tab, [url], 'sourcemap', { from: rec.url, depth: 0, priority: 1 }, settings);
    } else if (settings.guessSourcemap && rec.kind !== 'inline') {
      const url = guessSourceMapUrl(scriptUrl);
      if (url) enqueueActive(tab, [url], 'sourcemap', { from: rec.url, depth: 0, priority: 3, guessed: true }, settings);
    }
  }

  async function processSourcemap(tab, gen, rec, text, settings) {
    const key = `map:${rec.url}`;
    let entry = cacheGet(key);
    if (!entry) {
      let map;
      try {
        map = parseSourceMap(text);
      } catch (e) {
        return finish(tab, rec, 'error', `sourcemap 解析失败：${e.message}`, settings);
      }
      const engine = await getEngine();
      const deadline = Date.now() + SOURCEMAP_BUDGET_MS;
      const found = new Map();
      let truncated = false;
      let analyzed = 0;
      for (const s of map.sources) {
        if (!s.content || shouldSkipSource(s.path, { includeNodeModules: settings.sourcemapNodeModules })) continue;
        if (Date.now() > deadline) {
          truncated = true;
          break;
        }
        const r = engine.analyze(s.content, { file: s.path, via: rec.url, deadline });
        if (r.truncated) truncated = true;
        mergeFindings(found, r.findings, { maxSources: MAX_SOURCES_PER_FINDING, maxFindings: MAX_FINDINGS_PER_TAB });
        analyzed++;
        if (analyzed % 20 === 0) {
          await yieldToEventLoop();
          if (!alive(tab, gen)) return;
        }
      }
      entry = {
        findings: [...found.values()],
        sources: map.sources.slice(0, MAX_SOURCEMAP_PATHS).map((s) => s.path),
        sourcesTotal: map.sources.length,
        sourcesWithContent: map.sources.filter((s) => s.content).length,
        analyzedSources: analyzed,
        truncated,
      };
      cacheSet(key, entry);
    } else {
      rec.status = 'cached';
    }
    if (!alive(tab, gen)) return;
    const r = mergeFindings(tab.findings, entry.findings, { maxSources: MAX_SOURCES_PER_FINDING, maxFindings: MAX_FINDINGS_PER_TAB });
    tab.stats.droppedFindings += r.dropped;
    if (rec.status !== 'cached') rec.status = 'ok';
    rec.findings = entry.findings.length;
    rec.sources = entry.sources;
    rec.sourcesTotal = entry.sourcesTotal;
    rec.sourcesWithContent = entry.sourcesWithContent;
    rec.analyzedSources = entry.analyzedSources;
    if (entry.truncated) rec.truncated = true;
    if (!entry.sourcesWithContent) rec.reason = 'map 中没有 sourcesContent，只能拿到源码文件路径';
    changed(tab, settings);
  }

  // —— 排队 ——
  function enqueueActive(tab, urls, kind, opts, settings) {
    // 同一个引用的候选地址只要有一个处理过，就不再请求（避免同一个 chunk 被两种拼法重复拉取）
    if (urls.some((u) => tab.seen.has(u))) return;
    for (const u of urls) tab.seen.add(u);
    const candidates = [];
    let blockedReason = '';
    for (const u of urls) {
      const gate = checkFetch({ url: u, kind, pageUrl: tab.pageUrl, referrerUrl: opts.from, whitelist: settings.whitelist });
      if (gate.ok) candidates.push({ url: u, credentials: gate.credentials });
      else if (!blockedReason) blockedReason = gate.reason;
    }
    const rec = tab.addFile({
      id: urls[0], url: urls[0], kind, status: 'queued', from: opts.from, depth: opts.depth, via: opts.via, guessed: opts.guessed || undefined,
    });
    if (!candidates.length) return finish(tab, rec, 'blocked', blockedReason, settings);
    if (tab.stats.active >= settings.maxActiveFetches) {
      return finish(tab, rec, 'skipped', `已达每页主动拉取上限（${settings.maxActiveFetches}），可在设置中调整`, settings);
    }
    const gen = tab.generation;
    tab.stats.pending++;
    activeLane.push(() => runFetchJob(tab, gen, rec, candidates, kind, opts), { priority: opts.priority || 0, tag: tagOf(tab, gen) });
    changed(tab, settings);
  }

  function enqueueLoaded(tab, url, frameUrl, settings) {
    if (tab.seen.has(url)) return;
    tab.seen.add(url);
    const rec = tab.addFile({ id: url, url, kind: 'loaded', status: 'queued', frame: frameUrl && frameUrl !== tab.pageUrl ? frameUrl : undefined });
    const gate = checkFetch({ url, kind: 'loaded', pageUrl: tab.pageUrl });
    if (!gate.ok) return finish(tab, rec, 'skipped', gate.reason, settings);
    const gen = tab.generation;
    if (!cache.has(url)) {
      if (tab.stats.loaded >= settings.maxLoadedScripts) {
        return finish(tab, rec, 'skipped', `已达每页已加载脚本上限（${settings.maxLoadedScripts}）`, settings);
      }
      tab.stats.loaded++;
    }
    tab.stats.pending++;
    loadedLane.push(() => runFetchJob(tab, gen, rec, [{ url, credentials: gate.credentials }], 'loaded', { depth: 0 }), { tag: tagOf(tab, gen) });
  }

  async function runFetchJob(tab, gen, rec, candidates, kind, opts) {
    return track(async () => {
      try {
        if (!alive(tab, gen)) return;
        const settings = await getSettings();
        currentSettings = settings;
        rec.status = 'running';
        changed(tab, settings);
        let lastReason = '';
        let attempted = 0;
        for (const c of candidates) {
          if (!alive(tab, gen)) return;
          // 1. 缓存命中：不发请求、不占预算
          if (kind === 'sourcemap' ? cache.has(`map:${c.url}`) : cache.has(c.url)) {
            rec.url = c.url;
            if (kind === 'sourcemap') await processSourcemap(tab, gen, rec, null, settings);
            else await applyResult(tab, rec, { ...cacheGet(c.url), cached: true }, { scriptUrl: c.url, depth: opts.depth }, settings);
            return;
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
          const res = await fetchText(c.url, { credentials: c.credentials, maxBytes });
          if (!alive(tab, gen)) return;
          if (!res.ok) {
            lastReason = res.reason;
            continue;
          }
          rec.url = c.url;
          rec.bytes = res.bytes;
          if (kind === 'sourcemap') {
            await processSourcemap(tab, gen, rec, res.text, settings);
          } else {
            const result = await analyzeText(c.url, res.text, c.url, { headerMapRef: res.sourcemapHeader });
            if (!alive(tab, gen)) return;
            await applyResult(tab, rec, result, { scriptUrl: res.finalUrl || c.url, depth: opts.depth }, settings);
          }
          return;
        }
        // 所有候选地址都失败了
        let reason = lastReason || '请求失败';
        if (candidates.length > 1) reason += `（共尝试 ${attempted} 个候选地址）`;
        if (opts.guessed) finish(tab, rec, 'skipped', `猜测的 .map 不存在：${reason}`, settings);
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
  async function handleScripts(tab, { inline = [], external = [], frameUrl = '' }) {
    const settings = await getSettings();
    currentSettings = settings;
    const gen = tab.generation;
    if (settings.analyzeExternal) {
      for (const url of external) if (typeof url === 'string') enqueueLoaded(tab, url, frameUrl, settings);
    }
    if (settings.analyzeInline) {
      for (const s of inline) {
        if (!alive(tab, gen)) return;
        if (s && typeof s.text === 'string' && typeof s.hash === 'string') await track(() => processInline(tab, s, frameUrl, settings));
      }
    }
    changed(tab, settings);
  }

  async function processInline(tab, s, frameUrl, settings) {
    const id = `inline:${s.hash}`;
    if (tab.seen.has(id)) return;
    tab.seen.add(id);
    const n = ++tab.inlineCount;
    const base = frameUrl || tab.pageUrl;
    const label = `${base.split('#')[0]}#inline-${n}`;
    const rec = tab.addFile({
      id, url: label, kind: 'inline', status: 'running', bytes: s.text.length,
      frame: frameUrl && frameUrl !== tab.pageUrl ? frameUrl : undefined, scriptType: s.type || undefined,
    });
    const gen = tab.generation;
    const result = await analyzeText(id, s.text, label);
    if (!alive(tab, gen)) return;
    await applyResult(tab, rec, result, { scriptUrl: base, depth: 0 }, settings);
    await yieldToEventLoop();
  }

  /** 丢弃某个标签页尚未开始的任务（页面跳转、重新扫描、关闭时）。 */
  function cancelTab(tabId) {
    const match = (tag) => typeof tag === 'string' && tag.startsWith(`${tabId}:`);
    loadedLane.drop(match);
    activeLane.drop(match);
  }

  function clearCache() {
    cache.clear();
  }

  return { handleScripts, cancelTab, clearCache };
}
