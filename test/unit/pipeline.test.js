import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { createPipeline } from '../../src/background/pipeline.js';
import { cancelBadge } from '../../src/background/badge.js';
import { MAX_FILES_PER_TAB, MAX_FINDINGS_PER_TAB, TabState } from '../../src/background/tab-state.js';
import { normalizeSettings } from '../../src/core/settings.js';
import { evaluateScope } from '../../src/core/scope.js';
import { hasReport, incomplete } from '../../src/core/report.js';
import { exportJSON, exportSummary } from '../../src/core/export.js';

const base = 'https://local.test/';
const context = { frameUrl: base, frameId: 0, documentId: 'doc', topDocumentId: 'doc' };
const marker = 'synthetic-private-data';
const result = (findings = []) => ({ findings, jsRefs: [], stats: {} });
const finding = (category, value) => ({ category, value, confidence: 'high' });

function inlineMap(contents = ['source']) {
  const map = { sources: contents.map((_, i) => marker + i + '.js'), sourcesContent: contents };
  const data = Buffer.from(JSON.stringify(map)).toString('base64');
  return { text: '//# sourceMappingURL=data:application/json;base64,' + data, hash: 'map' };
}

function fixture(t, options = {}) {
  let settings = normalizeSettings({ whitelist: ['local.test'], localOnly: true, parseSourcemap: true, ...options });
  const tab = new TabState(1);
  tab.reset({ pageUrl: base, documentId: context.documentId, scope: evaluateScope(base, settings) });
  const engine = { analyze: () => result() };
  const access = { getEngine: async () => engine, isCurrentDocument: async () => true };
  const pipeline = createPipeline({
    getSettings: async () => settings,
    getEngine: () => access.getEngine(),
    isCurrentDocument: () => access.isCurrentDocument(),
  });
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error(marker); });
  t.after(() => {
    pipeline.cancelTab(tab.tabId);
    cancelBadge(tab.tabId);
  });
  function update(patch) {
    settings = { ...settings, ...patch };
  }
  const send = (inline, extra = {}) => pipeline.handleScripts(tab, { inline, context, ...extra });
  return { tab, access, engine, fetch, update, send, pipeline };
}

function holdEngine(access, atCall) {
  const get = access.getEngine;
  let notify, release, count = 0;
  const started = new Promise((resolve) => { notify = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  access.getEngine = async () => {
    if (++count === atCall) {
      notify();
      await gate;
    }
    return get();
  };
  return { started, release };
}

test('等待规则加载时关闭 map 解析，返回后不启动旧设置允许的内联 map', async (t) => {
  const { tab, access, update, send } = fixture(t);
  const gate = holdEngine(access, 1);
  const pending = send([inlineMap()]);
  await gate.started;
  update({ parseSourcemap: false });
  gate.release();
  await pending;
  assert.deepEqual(tab.files.map((f) => [f.kind, f.status]), [['inline', 'ok']]);
});

test('单个引擎读取失败仅标记当前文件，后续文件可继续且错误不回显', async (t) => {
  const { tab, access, send } = fixture(t);
  t.mock.method(access, 'getEngine', async () => { throw new Error(marker); }, { times: 1 });
  await send([{ text: 'first', hash: '1' }, { text: 'second', hash: '2' }]);
  assert.deepEqual(tab.files.map((f) => f.status), ['error', 'ok']);
  assert.equal(tab.stats.pending, 0);
  assert.ok(!JSON.stringify(tab).includes(marker));
});

test('引擎等待期间达到清理期限，释放后禁止恢复文件或运行分析', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { tab, engine, access, send } = fixture(t, { retentionMinutes: 15 });
  const analyzed = t.mock.method(engine, 'analyze');
  const gate = holdEngine(access, 1);
  const pending = send([inlineMap()]);
  await gate.started;
  now = tab.deadline;
  gate.release();
  await pending;
  assert.ok(tab.expired && tab.paused);
  assert.equal(hasReport(tab), false);
  assert.equal(analyzed.mock.callCount(), 0);
});

for (const change of ['关闭解析', '禁用第三方源码', '离开文档', '取消任务']) {
  test('内联 map 等待引擎时' + change + '，停止处理并结算文件状态', async (t) => {
    const { tab, engine, access, send, update, pipeline } = fixture(t, { sourcemapNodeModules: true });
    const analyzed = t.mock.method(engine, 'analyze');
    const gate = holdEngine(access, 2);
    const pending = send([inlineMap()]);
    await gate.started;
    if (change === '关闭解析') update({ parseSourcemap: false });
    if (change === '禁用第三方源码') update({ sourcemapNodeModules: false });
    if (change === '离开文档') access.isCurrentDocument = async () => false;
    if (change === '取消任务') pipeline.abortRequests(() => true);
    gate.release();
    await pending;
    assert.deepEqual(tab.files.map((f) => f.status), ['ok', 'blocked']);
    assert.equal(analyzed.mock.callCount(), 1);
    assert.equal(tab.findings.size, 0);
  });
}

for (const length of [1, 25]) {
  test('map 分析中撤权，丢弃全部未提交的统计和结果，源码数 ' + length, async (t) => {
    const { tab, engine, send, update } = fixture(t);
    let analyzed = 0;
    engine.analyze = (text) => {
      if (text !== 'source') return result();
      analyzed++;
      update({ parseSourcemap: false });
      return { ...result([finding('secret', marker)]), privacyLimited: true, stats: { droppedFindings: 2 } };
    };
    await send([inlineMap(Array(length).fill('source'))]);
    assert.ok(analyzed <= 20);
    assert.equal(tab.files[1].status, 'blocked');
    assert.equal(tab.findings.size, 0);
    assert.equal(tab.privacyLimited, false);
    assert.equal(tab.stats.droppedFindings, 0);
    assert.ok(!JSON.stringify(tab).includes(marker));
  });
}

test('外部 map 下载结束时改为仅本地，禁止分析和合并，队列计数回零', async (t) => {
  const { tab, access, fetch, send, update, engine } = fixture(t, { localOnly: false });
  const analyze = t.mock.method(engine, 'analyze');
  fetch.mock.mockImplementation(async () => new Response(JSON.stringify({ sources: ['file'], sourcesContent: [marker] })));
  const gate = holdEngine(access, 2);
  await send([{ hash: '1', text: '//# sourceMappingURL=sample.js.map' }]);
  await gate.started;
  update({ localOnly: true });
  gate.release();
  await setImmediate();
  assert.equal(tab.stats.pending, 0);
  assert.equal(analyze.mock.callCount(), 1);
  assert.deepEqual(tab.files.map((f) => f.status), ['ok', 'blocked']);
});

for (const layer of ['引擎', '脚本合并', 'map 合并', '标签页合并']) {
  test(layer + '达到上限后遗漏敏感项时，站点、路径与标签统一隐藏', async (t) => {
    const { tab, send, engine } = fixture(t);
    const full = Array.from({ length: MAX_FINDINGS_PER_TAB }, (_, i) => finding('api', '/' + marker + '/' + i));
    const extra = [finding('secret', marker)];
    engine.analyze = (text) => {
      if (layer === '引擎') return { ...result(full), privacyLimited: true, stats: { droppedFindings: 1 }, truncated: true };
      if (layer === '脚本合并') return result([...full, ...extra]);
      if (text === 'first') return result(full);
      if (text === 'last') return result(extra);
      return result();
    };
    if (layer === '标签页合并') await send([{ text: 'first', hash: '1' }, inlineMap(['last'])]);
    else if (layer === 'map 合并') await send([inlineMap(['first', 'last'])]);
    else await send([{ text: 'first', hash: '1' }]);
    assert.equal(tab.findings.size, MAX_FINDINGS_PER_TAB);
    assert.equal(tab.stats.droppedFindings, 1);
    assert.equal(tab.privacyLimited, true);
    const saved = tab.toJSON();
    assert.equal(saved.pageUrl, '');
    assert.ok(!JSON.stringify(saved).includes(marker));
    assert.ok(!exportJSON(saved).includes(marker));
    assert.equal(JSON.parse(exportSummary(saved)).counts.api, MAX_FINDINGS_PER_TAB);
  });
}

test('仅有遗漏计数时仍可导出，文件上限后的批次计数正确', async (t) => {
  const { tab, send } = fixture(t);
  await send([], { droppedFiles: 2 });
  assert.ok(hasReport(tab) && incomplete(tab));
  assert.equal(JSON.parse(exportSummary(tab.toJSON())).droppedFiles, 2);
  for (let i = 0; i < MAX_FILES_PER_TAB; i++) tab.addFile({ id: String(i), kind: 'inline', status: 'ok' });
  await send([inlineMap(), inlineMap()]);
  assert.equal(tab.stats.droppedFiles, 4);
  assert.equal(tab.files.length, MAX_FILES_PER_TAB);
});
