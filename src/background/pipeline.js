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
import { evaluateFrameScope, hostMatchesList } from '../core/scope.js';
import { expiresAt, isExpired } from '../core/retention.js';
import { mergeFindings } from '../core/findings.js';
import { analyzeWebpack, resolvePublicPath, expandTemplate, resolveJsRef, serializeParts, deserializeParts } from '../core/webpack.js';
import {
  findSourceMapRef, isDataUri, decodeDataUri, resolveSourceMapUrl, guessSourceMapUrl, parseSourceMap, shouldSkipSource,
} from '../core/sourcemap.js';
import { Lane, fetchText } from './fetcher.js';
import { expireIfDue, schedulePersist, MAX_FILES_PER_TAB, MAX_FINDINGS_PER_TAB, MAX_SOURCES_PER_FINDING } from './tab-state.js';
import { updateBadge } from './badge.js';

const MB = 1024 * 1024;
const ANALYZE_BUDGET_MS = 15000; // 单个文件的分析时间上限
const SOURCEMAP_BUDGET_MS = 30000; // 单个 sourcemap（所有源码合计）的分析时间上限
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

  function alive(tab, gen, settings) {
    if (tab.generation !== gen) return false;
    if (settings && isExpired(tab, settings)) tab.deadline = expiresAt(tab, settings);
    if (!expireIfDue(tab)) return true;
    schedulePersist(tab);
    return false;
  }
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

  async function analyzeText(tab, gen, text, file, settings, signal, headerMapRef) {
    const engine = await getEngine();
    if (!alive(tab, gen) || signal.aborted) return;
    const deadline = Math.min(Date.now() + ANALYZE_BUDGET_MS, tab.deadline || Infinity);
    const r = engine.analyze(text, { file, deadline });
    if (!alive(tab, gen)) return;
    return {
      findings: r.findings,
      jsRefs: r.jsRefs,
      truncated: r.truncated,
      privacyLimited: r.privacyLimited,
      droppedFindings: r.stats?.droppedFindings,
      webpack: settings.fetchChunks && !settings.localOnly ? analyzeWebpack(text, { maxTemplates: MAX_CHUNK_TEMPLATES, maxIds: MAX_CHUNK_IDS }) : null,
      mapRef: settings.parseSourcemap ? findSourceMapRef(text) : null,
      headerMapRef,
      bytes: text.length,
    };
  }

  function accountForLoss(tab, result, merged) {
    tab.stats.droppedFindings += merged.dropped + (result.droppedFindings || 0);
    if (result.privacyLimited || merged.droppedPrivate) tab.privacyLimited = true;
  }

  async function applyResult(tab, gen, rec, result, { scriptUrl, depth, context, signal }, initial) {
    const settings = await getSettings();
    if (!alive(tab, gen, settings)) return;
    if (signal.aborted || !evaluateFrameScope(tab.pageUrl, context.frameUrl, settings).enabled ||
        (rec.kind === 'inline' ? !settings.analyzeInline : !checkTarget(tab, rec.url, rec.kind, context, settings).ok)) {
      return finish(tab, rec, 'blocked', '来源文档或授权已改变', settings);
    }
    const { findings } = result;
    const r = mergeFindings(tab.findings, findings, { maxSources: MAX_SOURCES_PER_FINDING, maxFindings: MAX_FINDINGS_PER_TAB });
    accountForLoss(tab, result, r);
    rec.status = 'ok';
    rec.findings = findings.length;
    if (!rec.bytes) rec.bytes = result.bytes;
    if (result.truncated || r.dropped) rec.truncated = true;
    changed(tab, settings);
    if (settings.fetchChunks && !settings.localOnly) discoverChunks(tab, rec, result, scriptUrl, depth, context, settings);
    if (initial.parseSourcemap) await discoverSourcemap(tab, rec, result, scriptUrl, context, settings, signal);
  }

  // —— 增强 1：webpack chunk 与 JS 引用 ——
  function discoverChunks(tab, rec, result, scriptUrl, depth, context, settings) {
    if (!result.webpack || !evaluateFrameScope(tab.pageUrl, context.frameUrl, settings).active) return;
    if (depth + 1 > settings.chunkDepth) return;
    if (!canAddFile(tab) || tab.stats.active >= settings.maxActiveFetches) {
      if (result.jsRefs.length || result.webpack.templates.length || result.webpack.chunkIds.length) rec.truncated = true;
      return;
    }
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
          if (!canAddFile(tab)) {
            tab.stats.droppedFiles++;
            return;
          }
          enqueueActive(tab, [url], 'chunk', { from: t.from, depth: depth + 1, priority: 0, via: 'webpack 运行时', context }, settings);
        }
      }
    }
    for (const ref of result.jsRefs) {
      if (!canAddFile(tab)) {
        tab.stats.droppedFiles++;
        return;
      }
      const urls = resolveJsRef(ref, { scriptUrl, pageUrl: context.frameUrl });
      if (urls.length) enqueueActive(tab, urls, 'chunk', { from: rec.url, depth: depth + 1, priority: 2, via: `代码引用 "${ref}"`, context }, settings);
    }
  }

  // —— 增强 2：sourcemap ——
  async function discoverSourcemap(tab, rec, result, scriptUrl, context, settings, signal) {
    if (!settings.parseSourcemap) return;
    const ref = result.mapRef || result.headerMapRef;
    if (ref && isDataUri(ref)) {
      // 内联 map：不发网络请求，所以不要求白名单
      const id = `${rec.id}#inline-map`;
      if (tab.seen.has(id)) return;
      if (!canAddFile(tab)) {
        tab.stats.droppedFiles++;
        return;
      }
      tab.seen.add(id);
      const mapRec = tab.addFile({ id, url: `${rec.url}#inline-sourcemap`, kind: 'sourcemap', inlineMap: true, status: 'running', from: rec.url });
      let text;
      try {
        text = decodeDataUri(ref, { maxBytes: settings.maxSourcemapSizeMB * MB });
      } catch {
        mapRec.truncated = true;
        return finish(tab, mapRec, 'skipped', '内联 sourcemap 超过大小上限', settings);
      }
      if (!text) return finish(tab, mapRec, 'error', 'data: URI 解码失败', settings);
      const gen = tab.generation;
      try {
        await processSourcemap(tab, gen, mapRec, text, settings, context, signal);
      } catch {
        if (alive(tab, gen)) finish(tab, mapRec, 'error', '内联 sourcemap 处理失败', settings);
      }
      return;
    }
    if (settings.localOnly || !evaluateFrameScope(tab.pageUrl, context.frameUrl, settings).active) return;
    if (ref) {
      const url = resolveSourceMapUrl(ref, scriptUrl);
      if (url) enqueueActive(tab, [url], 'sourcemap', { from: rec.url, depth: 0, priority: 1, context }, settings);
    } else if (settings.guessSourcemap && rec.kind !== 'inline') {
      const url = guessSourceMapUrl(scriptUrl);
      if (url) enqueueActive(tab, [url], 'sourcemap', { from: rec.url, depth: 0, priority: 3, guessed: true, context }, settings);
    }
  }

  async function processSourcemap(tab, gen, rec, text, settings, context, signal) {
    rec.includesModules = settings.sourcemapNodeModules;
    async function canContinue() {
      if (!alive(tab, gen)) return false;
      const current = !signal.aborted && await isCurrentDocument(tab.tabId, context);
      const latest = await getSettings();
      if (!alive(tab, gen, latest)) return false;
      if (!current || signal.aborted || !latest.parseSourcemap ||
          (rec.guessed && !latest.guessSourcemap) ||
          (rec.includesModules && !latest.sourcemapNodeModules) ||
          (!settings.localOnly && latest.localOnly) ||
          latest.maxSourcemapSizeMB < settings.maxSourcemapSizeMB ||
          !evaluateFrameScope(tab.pageUrl, context.frameUrl, latest).enabled ||
          (!rec.inlineMap && !checkTarget(tab, rec.url, rec.kind, context, latest).ok)) {
        finish(tab, rec, 'blocked', '来源文档或授权已改变', latest);
        return false;
      }
      return true;
    }

    const engine = await getEngine();
    if (!await canContinue()) return;
    let map;
    try {
      map = parseSourceMap(text, { maxBytes: settings.maxSourcemapSizeMB * MB });
    } catch (e) {
      if (e instanceof RangeError) rec.truncated = true;
      return finish(tab, rec, 'error', 'sourcemap 解析失败', settings);
    }
    const deadline = Math.min(Date.now() + SOURCEMAP_BUDGET_MS, tab.deadline || Infinity);
    const found = new Map();
    const losses = { droppedFindings: 0, privacyLimited: false };
    let truncated = map.truncated;
    let analyzed = 0;
    for (const s of map.sources) {
      if (!alive(tab, gen)) return;
      if (Date.now() > deadline) {
        truncated = true;
        break;
      }
      if (!s.content || shouldSkipSource(s.path, { includeNodeModules: settings.sourcemapNodeModules })) continue;
      const r = engine.analyze(s.content, { file: s.path, via: rec.url, deadline });
      const merged = mergeFindings(found, r.findings, { maxSources: MAX_SOURCES_PER_FINDING, maxFindings: MAX_FINDINGS_PER_TAB });
      losses.droppedFindings += (r.stats?.droppedFindings || 0) + merged.dropped;
      if (r.privacyLimited || merged.droppedPrivate) losses.privacyLimited = true;
      if (r.truncated || merged.dropped) truncated = true;
      analyzed++;
      if (analyzed % 20 === 0) {
        await yieldToEventLoop();
        if (!await canContinue()) return;
      }
    }
    if (!await canContinue()) return;
    const r = mergeFindings(tab.findings, [...found.values()], { maxSources: MAX_SOURCES_PER_FINDING, maxFindings: MAX_FINDINGS_PER_TAB });
    accountForLoss(tab, losses, r);
    rec.status = 'ok';
    rec.findings = found.size;
    rec.sources = map.sources.map((s) => s.path);
    rec.sourcesTotal = map.sourcesTotal;
    rec.sourcesWithContent = map.sourcesWithContent;
    rec.analyzedSources = analyzed;
    if (truncated || r.dropped) rec.truncated = true;
    if (!rec.sourcesWithContent) rec.reason = 'map 中没有 sourcesContent，只能拿到源码文件路径';
    changed(tab, settings);
  }

  // —— 排队 ——
  function checkTarget(tab, url, kind, context, settings) {
    if (settings.localOnly || isExpired(tab, settings)) return { ok: false, reason: '当前会话不允许联网' };
    const scope = evaluateFrameScope(tab.pageUrl, context.frameUrl, settings);
    const enabled = { loaded: settings.analyzeExternal, chunk: settings.fetchChunks, sourcemap: settings.parseSourcemap }[kind];
    if (!enabled || !scope.enabled || (kind !== 'loaded' && !scope.active)) {
      return { ok: false, reason: '当前设置不允许该请求' };
    }
    return checkFetch({ url, kind, pageUrl: tab.pageUrl, frameUrl: context.frameUrl, whitelist: settings.whitelist, blacklist: settings.blacklist });
  }

  function trackRequest(tab, context) {
    const request = { tabId: tab.tabId, context, controller: new AbortController() };
    requests.add(request);
    return request;
  }

  function queueJob(lane, tab, rec, candidates, kind, opts, settings) {
    const gen = tab.generation;
    // 入队时就登记，覆盖任务从队列移出到首个微任务运行之间的空隙。
    const request = trackRequest(tab, opts.context);
    request.drop = () => {
      requests.delete(request);
      if (!alive(tab, gen)) return;
      tab.stats.pending--;
      finish(tab, rec, 'blocked', '来源文档已离开', settings);
    };
    const run = () => runFetchJob(tab, gen, rec, candidates, kind, opts, request);
    if (!lane.push(run, { priority: opts.priority, tag: request })) {
      requests.delete(request);
      return finish(tab, rec, 'skipped', '后台队列已满', settings);
    }
    tab.stats.pending++;
  }

  function enqueueActive(tab, urls, kind, opts, settings) {
    urls = urls.filter((u) => u.length <= MAX_URL_CHARS);
    if (!urls.length || !canAddFile(tab)) {
      tab.stats.droppedFiles++;
      return;
    }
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
    if (!canAddFile(tab) || url.length > MAX_URL_CHARS) {
      tab.stats.droppedFiles++;
      return;
    }
    const id = fileKey(url, context);
    if (tab.seen.has(id)) return;
    tab.seen.add(id);
    const rec = tab.addFile({ id, url, kind: 'loaded', status: 'queued', frame: context.frameUrl !== tab.pageUrl ? context.frameUrl : undefined });
    const gate = checkTarget(tab, url, 'loaded', context, settings);
    if (!gate.ok) return finish(tab, rec, 'skipped', gate.reason, settings);
    // 后台重启后也能核对原本依赖显式授权的脚本。URL 含敏感项时只保留可公开的来源。
    rec.granted = hostMatchesList(new URL(url).hostname, settings.whitelist);
    if (tab.stats.loaded >= settings.maxLoadedScripts) {
      return finish(tab, rec, 'skipped', `已达每页已加载脚本上限（${settings.maxLoadedScripts}）`, settings);
    }
    tab.stats.loaded++;
    queueJob(loadedLane, tab, rec, [url], 'loaded', { depth: 0, context }, settings);
  }

  async function runFetchJob(tab, gen, rec, candidates, kind, opts, request) {
    return track(async () => {
      let settings;
      const { context } = opts;
      const { signal } = request.controller;
      try {
        if (!alive(tab, gen)) return;
        settings = await getSettings();
        if (!alive(tab, gen, settings)) return;
        if (signal.aborted) return finish(tab, rec, 'blocked', '来源文档已离开', settings);
        currentSettings = settings;
        rec.status = 'running';
        changed(tab, settings);
        let lastReason = '';
        let attempted = 0;
        for (const url of candidates) {
          const current = await isCurrentDocument(tab.tabId, context);
          settings = await getSettings();
          if (!alive(tab, gen, settings)) return;
          if (!current || signal.aborted) return finish(tab, rec, 'blocked', '来源文档已离开', settings);
          if (opts.guessed && !settings.guessSourcemap) return finish(tab, rec, 'blocked', '当前设置不允许该请求', settings);
          const gate = checkTarget(tab, url, kind, context, settings);
          if (!gate.ok) {
            lastReason = gate.reason;
            continue;
          }
          if (kind === 'loaded') rec.granted = hostMatchesList(new URL(url).hostname, settings.whitelist);
          // 2. 主动拉取占用每页预算
          if (kind !== 'loaded') {
            if (tab.stats.active >= settings.maxActiveFetches) {
              lastReason = `已达每页主动拉取上限（${settings.maxActiveFetches}）`;
              break;
            }
            tab.stats.active++;
            tab.activeOrigins.add(new URL(url).origin);
          }
          attempted++;
          const maxBytes = (kind === 'sourcemap' ? settings.maxSourcemapSizeMB : settings.maxFileSizeMB) * MB;
          const res = await fetchText(url, { credentials: gate.credentials, maxBytes, signal });
          if (!alive(tab, gen)) return;
          if (signal.aborted) return finish(tab, rec, 'blocked', '请求已取消', settings);
          if (!res.ok) {
            lastReason = res.reason;
            continue;
          }
          rec.url = url;
          rec.bytes = res.bytes;
          if (kind === 'sourcemap') {
            await processSourcemap(tab, gen, rec, res.text, settings, context, signal);
          } else {
            const result = await analyzeText(tab, gen, res.text, url, settings, signal, res.sourcemapHeader);
            if (!alive(tab, gen)) return;
            await applyResult(tab, gen, rec, result, { scriptUrl: url, depth: opts.depth, context, signal }, settings);
          }
          return;
        }
        // 所有候选地址都失败了
        let reason = lastReason || '请求失败';
        if (candidates.length > 1) reason += `（共尝试 ${attempted} 个候选地址）`;
        if (!attempted && !/上限/.test(reason)) finish(tab, rec, 'blocked', reason, settings);
        else if (opts.guessed) finish(tab, rec, 'skipped', `猜测的 .map 不存在：${reason}`, settings);
        else finish(tab, rec, /上限/.test(reason) ? 'skipped' : 'error', reason, settings);
      } catch {
        if (alive(tab, gen)) finish(tab, rec, 'error', '文件处理失败', settings || currentSettings);
      } finally {
        requests.delete(request);
        if (alive(tab, gen)) {
          tab.stats.pending = Math.max(0, tab.stats.pending - 1);
          schedulePersist(tab);
        }
      }
    });
  }

  // —— 对外接口 ——

  /** 处理 content script 发来的一批脚本。 */
  async function handleScripts(tab, batch) {
    const request = trackRequest(tab, batch.context);
    try {
      await processBatch(tab, batch, request.controller.signal);
    } finally {
      requests.delete(request);
    }
  }

  async function processBatch(tab, { inline = [], external = [], droppedFiles = 0, context }, signal) {
    const gen = tab.generation;
    const settings = await getSettings();
    if (signal.aborted || tab.generation !== gen) return;
    tab.deadline = expiresAt(tab, settings);
    if (!alive(tab, gen) || !evaluateFrameScope(tab.pageUrl, context.frameUrl, settings).enabled) return;
    currentSettings = settings;
    if (Number.isSafeInteger(droppedFiles) && droppedFiles > 0) tab.stats.droppedFiles += Math.min(2500, droppedFiles);
    if (settings.analyzeExternal && !settings.localOnly) {
      tab.stats.droppedFiles += Math.max(0, external.length - 128);
      for (const url of external.slice(0, 128)) if (typeof url === 'string') enqueueLoaded(tab, url, context, settings);
    }
    if (settings.analyzeInline) {
      tab.stats.droppedFiles += Math.max(0, inline.length - MAX_INLINE_FILES);
      const batch = inline.slice(0, MAX_INLINE_FILES);
      for (const [index, s] of batch.entries()) {
        if (!alive(tab, gen) || signal.aborted) return;
        if (!canAddFile(tab) || tab.inlineCount >= MAX_INLINE_FILES || tab.inlineChars >= MAX_INLINE_CHARS) {
          tab.stats.droppedFiles += batch.length - index;
          break;
        }
        const latest = await getSettings();
        if (!alive(tab, gen, latest) || signal.aborted || !latest.analyzeInline || !evaluateFrameScope(tab.pageUrl, context.frameUrl, latest).enabled) return;
        if (s && typeof s.text === 'string' && typeof s.hash === 'string') await track(() => processInline(tab, s, context, latest, signal));
      }
    }
    if (alive(tab, gen)) changed(tab, settings);
  }

  async function processInline(tab, s, context, settings, signal) {
    if (!canAddFile(tab) || tab.inlineCount >= MAX_INLINE_FILES || s.hash.length > 32 || s.text.length > MAX_INLINE_FILE_CHARS || tab.inlineChars + s.text.length > MAX_INLINE_CHARS) {
      tab.stats.droppedFiles++;
      return;
    }
    const { frameUrl } = context;
    const id = `inline:${context.documentId}:${s.hash}`;
    if (tab.seen.has(id)) return;
    tab.seen.add(id);
    tab.inlineChars += s.text.length;
    const n = ++tab.inlineCount;
    const base = frameUrl || tab.pageUrl;
    const label = `${new URL(base).origin}/#inline-${n}`;
    const rec = tab.addFile({
      id, url: label, kind: 'inline', status: 'running', bytes: s.text.length, truncated: s.truncated === true,
      frame: frameUrl && frameUrl !== tab.pageUrl ? frameUrl : undefined, scriptType: s.type || undefined,
    });
    const gen = tab.generation;
    try {
      const result = await analyzeText(tab, gen, s.text, label, settings, signal);
      if (!alive(tab, gen)) return;
      await applyResult(tab, gen, rec, result, { scriptUrl: base, depth: 0, context, signal }, settings);
    } catch {
      if (alive(tab, gen)) finish(tab, rec, 'error', '内联脚本处理失败', settings);
    }
    await yieldToEventLoop();
  }

  /** 丢弃某个标签页尚未开始的任务（页面跳转、重新扫描、关闭时）。 */
  function cancelTab(tabId) {
    abortRequests((request) => request.tabId === tabId);
  }

  function abortRequests(predicate) {
    for (const request of requests) {
      if (predicate(request)) request.controller.abort();
    }
    for (const lane of [loadedLane, activeLane]) {
      for (const request of lane.drop((job) => job.controller.signal.aborted)) request.drop();
    }
  }

  return { handleScripts, cancelTab, abortRequests };
}
