import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sanitizeSnapshot } from '../../src/core/privacy.js';
import { exportJSON, exportTXT, exportApiPaths, exportFullUrls, exportSummary, exportFileName } from '../../src/core/export.js';
import { parseSummary } from '../../src/core/summary.js';
import { TabState } from '../../src/background/tab-state.js';

const marker = 'private-fixture';
const pageUrl = 'https://page.test/private-route?query-marker#fragment-marker';
const file = 'https://page.test/file.js?file-marker';
function record(category, value, confidence = 'high') {
  return {
    key: category + ':' + value, category, value, count: 1, label: '本地样例', confidence,
    note: 'note-marker',
    sources: [{ file, line: 7, via: file + '#via-marker', snippet: 'snippet-marker', unexpected: marker }],
  };
}
const raw = {
  pageUrl, title: 'title-marker', token: 'token-marker',
  findings: [
    record('secret', marker, 'low'),
    record('pii', 'user@page.test'),
    record('api', '/reports/PRIVATE-FIXTURE'),
    record('api', '/safe/{id}?query-marker'),
    record('url', 'https://user:password-marker@page.test/'),
    record('url', 'https://page.test/%70rivate-fixture'),
    record('url', 'https://page.test/help?query-marker#fragment-marker'),
  ],
  files: [{
    id: 'id-marker', url: file, frame: pageUrl, kind: 'loaded', status: 'error',
    reason: 'sourcemap 解析失败：response-marker', from: file, via: 'via-marker',
    sources: ['webpack://demo/src/app.js?source-marker', 'src/' + marker + '.js'],
  }],
};
function checkPrivate(text) {
  assert.doesNotMatch(text, /-marker|private-fixture|private-route|user@page|%70rivate|snippet|unexpected/i);
}

test('在渲染之前去除旁路信息，重复脱敏不改变结果', () => {
  const original = structuredClone(raw);
  const clean = sanitizeSnapshot(raw);
  checkPrivate(JSON.stringify(clean));
  assert.equal(clean.token, true);
  assert.equal(clean.pageUrl, 'https://page.test');
  assert.equal(clean.findings[0].sources[0].line, 7);
  assert.equal(clean.files[0].url, 'https://page.test/file.js');
  assert.equal(clean.files[0].reason, 'sourcemap 解析失败');
  assert.equal(new Set(clean.findings.map((f) => f.key)).size, raw.findings.length);
  assert.deepEqual(sanitizeSnapshot(clean), clean);
  assert.deepEqual(raw, original);
});

test('四种报告按全部敏感项先脱敏，低置信度的重复值也不能流出', () => {
  const options = { minConfidence: 'high', base: 'https://page.test/' };
  const paths = exportApiPaths(raw.findings, options);
  const urls = exportFullUrls(raw.findings, options);
  for (const text of [exportJSON(raw, options), exportTXT(raw, options), paths, urls]) checkPrivate(text);
  assert.equal(paths, '/safe/{id}\n');
  assert.equal(urls, 'https://page.test/help\nhttps://page.test/safe/{id}\n');
  for (const base of ['https://user:pass@page.test/', 'https://page.test/?query-marker', 'file:///test']) {
    assert.equal(exportFullUrls(raw.findings, { base }), '');
  }
});

test('存储快照剔除原始键、模板和源码上下文，老版本快照恢复后同样脱敏', () => {
  const t = new TabState(4);
  t.reset({ pageUrl, documentId: 'doc' });
  t.findings = new Map(raw.findings.map((f) => [f.key, f]));
  t.files = raw.files;
  t.seen.add(file);
  t.chunkTemplates = [{ parts: [marker] }];
  t.chunkIds.add(marker);
  const current = t.toJSON();
  checkPrivate(JSON.stringify(current));
  const legacy = { ...raw, tabId: 4, token: null, v: 1, seen: [file] };
  for (const snapshot of [current, legacy]) {
    const restored = TabState.fromJSON(snapshot);
    checkPrivate(JSON.stringify(restored.toJSON()));
    assert.equal(restored.findings.size, raw.findings.length);
  }
});

test('已暂停、写入失败的旧快照和多行内容不能进入报告', () => {
  for (const flags of [{ paused: true }, { storageError: true }]) {
    const safe = sanitizeSnapshot({ ...raw, ...flags });
    assert.deepEqual(safe.findings, []);
    assert.deepEqual(safe.files, []);
  }
  assert.equal(exportApiPaths([record('api', '/a\n/b'), record('api', '/a%0D%0Ab')]), '');
  assert.equal(sanitizeSnapshot(null), null);
});

test('统计摘要与文件名只有预定义字段，不包含站点、规则、标签或受过滤的来源', () => {
  const now = new Date('2026-01-02T03:04:05Z');
  const state = { ...raw, slim: true, frozen: true, stats: { droppedFiles: 3, droppedFindings: 6 } };
  const text = exportSummary(state, { minConfidence: 'high', now });
  const summary = parseSummary(text);
  assert.ok(summary);
  assert.equal(summary.exportedAt, now.toISOString());
  assert.equal(summary.counts.secret, 0);
  assert.equal(summary.counts.pii, 1);
  assert.equal(summary.confidence.high, 6);
  assert.equal(summary.droppedFiles, 3);
  assert.equal(summary.droppedFindings, 6);
  assert.equal(summary.files.error, 1);
  assert.equal(summary.incomplete, true);
  assert.equal(summary.frozen, true);
  assert.equal(summary.slim, true);
  const name = exportFileName(raw.pageUrl, 'summary.json', now);
  assert.match(name, /^jsferret-summary-\d{8}-\d{6}\.json$/);
  checkPrivate(text + name);
  assert.doesNotMatch(text + name, /page\.test|本地样例|file\.js|ruleId|sources|safe\//);
  assert.equal(parseSummary(exportSummary(raw, { minConfidence: 'query-marker' })).minConfidence, 'low');
  assert.equal(parseSummary(exportJSON(raw)), null);
});

test('畸形和重复编码、规范化后出现的敏感文本和隐形控制符无法从路径流出', () => {
  const paths = [
    '/safe/%E0%A4%A', '/safe/%2570rivate-fixture', '/safe/%250a',
    '/safe/ＰＲＩＶＡＴＥ-fixture', '/safe/user＠page.test',
    '/safe/%E2%80%AEprivate', '/safe/\u2066control',
    'https://page.test/private/tmp/../fixture',
  ];
  const findings = [record('secret', marker), record('secret', 'private/fixture'),
    ...paths.map((path) => record('api', path)), record('api', '/still-public')];
  const first = sanitizeSnapshot({ findings });
  assert.deepEqual(first.findings.filter((f) => !f.redacted).map((f) => f.value), ['/still-public']);
  assert.deepEqual(sanitizeSnapshot(first), first);
  assert.equal(exportApiPaths(findings), '/still-public\n');
});

test('同一值出现在文件来源和授权来源时也不会被原始元数据重新写回', () => {
  const tab = new TabState(1);
  tab.reset({ pageUrl, documentId: 'doc' });
  tab.frameOrigins.add('https://' + marker + '.test');
  tab.activeOrigins.add('https://' + marker + '.test');
  tab.findings.set('secret', record('secret', marker));
  tab.addFile({ id: 'file', kind: 'loaded', status: 'ok', url: 'https://page.test/' + marker, granted: true });
  const saved = tab.toJSON();
  checkPrivate(JSON.stringify(saved));
  assert.equal(saved.files[0].resourceOrigin, 'https://page.test');
  assert.ok(saved.files[0].redacted);
  assert.equal(saved.files[0].granted, true);
  checkPrivate(JSON.stringify(TabState.fromJSON(saved).toJSON()));
});

test('已达隐私上限的快照在二次脱敏、恢复和导出时也隐藏主机', () => {
  const origin = 'https://' + marker + '.test';
  const snapshot = {
    ...raw, pageUrl: origin, frameOrigins: [origin], activeOrigins: [origin], privacyLimited: true,
    findings: [record('api', '/' + marker)], files: [{ ...raw.files[0], url: origin, frame: origin }],
  };
  const clean = sanitizeSnapshot(snapshot);
  assert.equal(clean.privacyLimited, true);
  assert.equal(clean.pageUrl, '');
  assert.equal(clean.files[0].url, '已脱敏');
  assert.deepEqual(clean.findings[0].sources, []);
  assert.deepEqual(sanitizeSnapshot(clean), clean);
  for (const text of [JSON.stringify(clean), exportJSON(snapshot), exportTXT(snapshot), exportSummary(snapshot)]) {
    checkPrivate(text);
    assert.doesNotMatch(text, /本地样例|\.test/);
  }
});

test('旧快照中的畸形列表、空记录及非字符串字段无法绕过脱敏', () => {
  const malformed = {
    pageUrl: {}, frameOrigins: {}, activeOrigins: 9, documentId: {},
    findings: [null, [], { category: 'api', sources: {}, value: { marker }, confidence: 'toString' }],
    files: [null, { kind: 'sourcemap', url: 99, status: marker, sources: 8, reason: {} }],
  };
  const clean = sanitizeSnapshot(malformed);
  assert.equal(clean.files[0].status, 'error');
  assert.equal(clean.findings[0].confidence, 'low');
  assert.equal(clean.documentId, null);
  assert.deepEqual(sanitizeSnapshot(clean), clean);
  checkPrivate(JSON.stringify(clean));
  assert.ok(parseSummary(exportSummary(malformed)));
});

test('恢复时对 v3 的来源、授权元数据和文件地址再次执行字段白名单', () => {
  const tab = new TabState(1);
  tab.reset({ pageUrl, documentId: 'doc' });
  const stored = tab.toJSON();
  stored.pageUrl = pageUrl;
  stored.scope.unexpected = marker;
  stored.files = raw.files;
  stored.findings = raw.findings;
  stored.seen = [file];
  const restored = TabState.fromJSON(stored);
  assert.equal(restored.interrupted, true);
  assert.equal(restored.savedOrigin, 'https://page.test');
  checkPrivate(JSON.stringify(restored.toJSON()));
});

test('恢复会识别只有嵌套字段残留的 v3 快照，正常 JSON 快照无需重复写入', () => {
  const tab = new TabState(1);
  tab.reset({ pageUrl, documentId: 'doc' });
  tab.findings.set('first', record('url', 'https://page.test/view?first'));
  tab.findings.set('second', record('url', 'https://page.test/view?second'));
  const saved = JSON.parse(JSON.stringify(tab));
  const restored = TabState.fromJSON(saved);
  assert.equal(restored.interrupted, false);
  assert.equal(restored.findings.size, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(restored)), saved);
  for (const mutate of [
    (s) => { s.scope.extra = marker; },
    (s) => { s.seen.push(marker); },
    (s) => { s.findings[0].sources[0].snippet = marker; },
    (s) => { s.findings[0].note = marker; },
  ]) {
    const changed = structuredClone(saved);
    mutate(changed);
    const next = TabState.fromJSON(changed);
    assert.equal(next.interrupted, true);
    assert.deepEqual(JSON.parse(JSON.stringify(next)), saved);
  }
});
