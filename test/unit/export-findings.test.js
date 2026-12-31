import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exportJSON, exportTXT, exportApiPaths, exportFullUrls, exportFileName, filterFindings } from '../../src/core/export.js';
import { mergeFindings, findingKey, sortFindings, countByCategory, badgeText } from '../../src/core/findings.js';

const F = (category, value, confidence = 'medium', extra = {}) => ({ category, value, confidence, label: 'x', count: 1, sources: [{ file: 'a.js', line: 1, snippet: '' }], ...extra });

const state = {
  pageUrl: 'https://www.target.com/home',
  title: 'T',
  findings: [
    F('api', '/api/v1/user', 'high'),
    F('api', '/login', 'low'),
    F('api', '/api/order/{id}', 'high'),
    F('url', 'https://api.target.com/v2/x', 'medium'),
    F('url', 'https://other.com/y', 'medium'),
    F('url', '//cdn.target.com/z', 'medium'),
    F('secret', 'LTAIxxx', 'high', { note: 'n' }),
  ],
  files: [{ url: 'https://www.target.com/a.js', kind: 'loaded', status: 'ok', findings: 3 }],
};

test('接口路径列表（排序去重，按置信度过滤）', () => {
  assert.equal(exportApiPaths(state.findings), '/api/order/{id}\n/api/v1/user\n/login\n');
  assert.equal(exportApiPaths(state.findings, { minConfidence: 'medium' }), '/api/order/{id}\n/api/v1/user\n');
  assert.equal(exportApiPaths([]), '');
});

test('完整 URL 列表：路径用 base 补全，只保留同根域的 URL', () => {
  // base 是"前缀"（弹窗默认填页面 origin；也可以填网关前缀，见下一个断言）
  const out = exportFullUrls(state.findings, { base: 'https://www.target.com' }).trim().split('\n');
  assert.deepEqual(out, [
    'https://api.target.com/v2/x',
    'https://cdn.target.com/z',
    'https://www.target.com/api/order/{id}',
    'https://www.target.com/api/v1/user',
    'https://www.target.com/login',
  ]);
  const gw = exportFullUrls([F('api', '/user')], { base: 'https://gw.target.com/prefix/' });
  assert.equal(gw, 'https://gw.target.com/prefix/user\n');
  assert.equal(exportFullUrls(state.findings, { base: 'not a url' }), '');
});

test('JSON 与 TXT', () => {
  const now = new Date('2026-01-02T03:04:05Z');
  const j = JSON.parse(exportJSON(state, { now }));
  assert.equal(j.tool, 'JSFerret');
  assert.equal(j.counts.api, 3);
  assert.equal(j.findings.secret[0].value, '已脱敏');
  assert.equal(j.findings.secret[0].redacted, true);
  assert.equal(j.findings.secret[0].note, undefined);
  assert.equal(j.page.url, 'https://www.target.com');
  assert.equal(j.findings.api[0].confidence, 'high');
  assert.equal(j.files.length, 1);
  const t = exportTXT(state, { now, minConfidence: 'high' });
  assert.match(t, /## 接口 \(2\)/);
  assert.match(t, /## 密钥 \(1\)/);
  assert.doesNotMatch(t, /\/login/);
  assert.doesNotMatch(t, /LTAIxxx/);
});

test('搜索过滤（值、标签、来源文件）', () => {
  assert.equal(filterFindings(state.findings, { search: 'ORDER' }).length, 1);
  assert.equal(filterFindings(state.findings, { search: 'a.js' }).length, 7);
  assert.equal(filterFindings(state.findings, { category: 'url' }).length, 3);
});

test('导出文件名', () => {
  assert.equal(exportFileName('https://www.target.com/x', 'json', new Date(2026, 0, 2, 3, 4, 5)), 'jsferret-www.target.com-20260102-030405.json');
});

test('合并：计数累加、置信度取高、来源去重且有上限', () => {
  const m = new Map();
  mergeFindings(m, [F('api', '/a', 'low')]);
  mergeFindings(m, [{ ...F('api', '/a', 'high'), label: 'better', sources: [{ file: 'b.js', line: 2 }] }]);
  mergeFindings(m, [{ ...F('api', '/a', 'low'), sources: [{ file: 'b.js', line: 2 }, { file: 'c.js', line: 1 }, { file: 'd.js', line: 1 }] }]);
  const f = m.get(findingKey('api', '/a'));
  assert.equal(f.count, 3);
  assert.equal(f.confidence, 'high');
  assert.equal(f.label, 'better');
  assert.deepEqual(f.sources.map((s) => s.file), ['a.js', 'b.js', 'c.js']);
});

test('合并：域名大小写归一；超过上限丢弃新条目', () => {
  const m = new Map();
  mergeFindings(m, [F('domain', 'API.Target.com'), F('domain', 'api.target.com')]);
  assert.equal(m.size, 1);
  const r = mergeFindings(m, [F('api', '/x'), F('api', '/y')], { maxFindings: 2 });
  assert.deepEqual(r, { added: 1, dropped: 1 });
});

test('排序、计数、角标文字', () => {
  const sorted = sortFindings([F('api', '/b', 'low'), F('api', '/a', 'high'), { ...F('api', '/c', 'high'), count: 5 }]);
  assert.deepEqual(sorted.map((f) => f.value), ['/c', '/a', '/b']);
  assert.deepEqual(countByCategory(state.findings, 'medium'), { api: 2, url: 3, domain: 0, ip: 0, secret: 1, pii: 0 });
  assert.equal(badgeText(0), '');
  assert.equal(badgeText(42), '42');
  assert.equal(badgeText(1500), '1k+');
  assert.equal(badgeText(99999), '9k+');
});
