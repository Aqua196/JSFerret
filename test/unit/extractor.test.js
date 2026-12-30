// 提取引擎整体测试：一段模拟真实前端代码的样本，检查"该找到的找到、不该找到的不出现"。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engine, values } from '../helpers/load.js';
import { FAKE } from '../helpers/fake.js';
import { createEngine, normalizeEscapes, makeLineLookup, makeSnippet } from '../../src/core/extractor.js';
import { RULES, FILTERS } from '../helpers/load.js';

const APP = `
!function(){"use strict";
var cfg={baseURL:"https://api.target.com/v2",timeout:5e3,ak:"${FAKE.aliyunAkId()}"};
var r=/["']/g,q=a/b/c;
const http=axios.create(cfg);
http.get("/api/v1/user/info").then(function(e){return e.data});
http.post(\`/api/order/\${e.orderId}/cancel\`,{reason:r});
request("/user/" + id + "/profile");
$.ajax({url:"/legacy/getList.do",type:"POST"});
const routes=[{path:"/dashboard",component:D},{path:"/settings/profile",component:S}];
router.push("/login");
var mime="application/json",fmt="YYYY/MM/DD HH:mm",img="/static/img/logo.png",font="/fonts/a.woff2";
var svgNs="http://www.w3.org/2000/svg", doc="https://reactjs.org/docs/error-decoder.html?invariant=";
var host="api.internal.target.com", lang="lang.de", chain="e.target.value";
var gw="http://192.168.10.5:8080/gateway", ver="10.0.0.1";
var tip="请输入密码", t="password", pwd="Adm1n@2024";
var email="security@target.com", logo="logo@2x.png";
/* 测试账号 13912340987 */
var token="${FAKE.jwt()}";
var oss="https://static-res.oss-cn-hangzhou.aliyuncs.com/img/a.png";
var ga="https://www.google-analytics.com/analytics.js";
import("./chunk-abc123.js");
}();
`;

test('扩展后台跳过来源片段的生成，同时保留文件和行号', () => {
  const eng = createEngine({ rules: RULES, filters: FILTERS, snippets: false });
  const { findings } = eng.analyze(APP, { file: 'app.js' });
  assert.ok(findings.length);
  for (const f of findings) {
    assert.equal(f.sources[0].file, 'app.js');
    assert.ok(f.sources[0].line > 0);
    assert.ok(!Object.hasOwn(f.sources[0], 'snippet'));
  }
});

test('综合样本：找到应找到的', () => {
  const r = engine().analyze(APP, { file: 'app.js' });
  const f = r.findings;
  const api = values(f, 'api');
  for (const v of ['/api/v1/user/info', '/api/order/{orderId}/cancel', '/user/{id}/profile', '/legacy/getList.do', '/dashboard', '/settings/profile', '/login']) {
    assert.ok(api.includes(v), `缺少接口 ${v}；实际 ${api}`);
  }
  assert.ok(values(f, 'url').includes('https://api.target.com/v2'));
  assert.ok(values(f, 'url').includes('http://192.168.10.5:8080/gateway'));
  const domains = values(f, 'domain');
  for (const d of ['api.target.com', 'api.internal.target.com', 'static-res.oss-cn-hangzhou.aliyuncs.com', 'www.google-analytics.com']) {
    assert.ok(domains.includes(d), `缺少域名 ${d}`);
  }
  assert.ok(values(f, 'ip').includes('192.168.10.5:8080'));
  const secrets = values(f, 'secret');
  assert.ok(secrets.includes(FAKE.aliyunAkId()));
  assert.ok(secrets.includes(FAKE.jwt()));
  assert.ok(secrets.includes('Adm1n@2024'));
  assert.deepEqual(values(f, 'pii').sort(), ['13912340987', 'security@target.com']);
  // 完整 URL 的 .js 也会成为候选，是否请求由拉取闸门决定（这里的 GA 脚本会因跨站被拦截）
  assert.deepEqual(r.jsRefs.sort(), ['./chunk-abc123.js', 'https://www.google-analytics.com/analytics.js']);
});

test('综合样本：不该出现的不出现', () => {
  const f = engine().analyze(APP, { file: 'app.js' }).findings;
  const all = f.map((x) => x.value);
  for (const bad of ['application/json', '/static/img/logo.png', '/fonts/a.woff2', 'lang.de', 'e.target.value', '10.0.0.1', '请输入密码', 'password', 'logo@2x.png', 'www.w3.org', 'reactjs.org']) {
    assert.ok(!all.some((v) => v === bad || v.includes(bad)), `不应出现 ${bad}`);
  }
  assert.ok(!all.some((v) => v.startsWith('YYYY')));
});

test('标签与置信度', () => {
  const f = engine().analyze(APP, { file: 'app.js' }).findings;
  const by = (v) => f.find((x) => x.value === v);
  assert.equal(by('/dashboard').label, '前端路由');
  assert.equal(by('/api/v1/user/info').confidence, 'high');
  assert.equal(by('static-res.oss-cn-hangzhou.aliyuncs.com').label, '阿里云 OSS Bucket');
  assert.equal(by('static-res.oss-cn-hangzhou.aliyuncs.com').confidence, 'high');
  assert.equal(by('www.google-analytics.com').confidence, 'low');
});

test('禁用规则与自定义规则（同 id 覆盖内置）', () => {
  const eng = createEngine({
    rules: RULES,
    filters: FILTERS,
    disabledRules: ['email'],
    customRules: [
      { id: 'internal-ticket', name: '内部工单号', category: 'secret', pattern: '\\bTICKET-\\d{6}\\b', confidence: 'medium' },
      { id: 'wechat-appid', name: '微信 AppID（改为高置信）', category: 'secret', pattern: '\\bwx[a-f0-9]{16}\\b', confidence: 'high' },
    ],
  });
  const f = eng.analyze(`a="security@target.com";b="TICKET-123456";c="${FAKE.wechatAppId()}"`, { literals: false }).findings;
  assert.ok(!f.some((x) => x.category === 'pii'));
  assert.ok(f.some((x) => x.value === 'TICKET-123456' && x.label === '内部工单号'));
  assert.equal(f.find((x) => x.value === FAKE.wechatAppId()).confidence, 'high');
});

test('自定义规则写错不影响其他规则', () => {
  const eng = createEngine({ rules: RULES, filters: FILTERS, customRules: [{ id: 'bad', name: 'x', category: 'secret', pattern: '(', confidence: 'high' }] });
  assert.equal(eng.errors.length, 1);
  assert.match(eng.errors[0], /规则 bad/);
  assert.ok(eng.rules.length >= RULES.length);
});

test('normalizeEscapes / 行号 / 片段', () => {
  assert.equal(normalizeEscapes('a\\/b\\u002Fc'), 'a/b/c');
  const lineOf = makeLineLookup('a\nb\nc');
  assert.deepEqual([lineOf(0), lineOf(2), lineOf(4)], [1, 2, 3]);
  const s = makeSnippet('x'.repeat(100) + 'KEY' + 'y'.repeat(100), 100, 103);
  assert.ok(s.startsWith('…') && s.endsWith('…') && s.includes('KEY'));
});

test('Unicode 空匹配跨过完整代理对，每次匹配都受次数和时间限制', () => {
  const rule = { id: 'empty-test', name: '本地空匹配', category: 'api', pattern: '(?:)', flags: 'u', confidence: 'low' };
  const eng = createEngine({ rules: [rule] });
  const sample = '🌲X';
  const full = eng.analyze(sample, { maxMatchesPerRule: 3 });
  assert.equal(full.truncated, false);
  assert.equal(full.findings.length, 0);
  assert.equal(eng.analyze(sample, { maxMatchesPerRule: 2 }).truncated, true);
  let time = 0;
  const short = eng.analyze(sample, { deadline: 3, now: () => ++time });
  assert.ok(short.truncated);
});

test('单文件匹配超限或敏感项被丢弃时，向后台传递隐私保护标记', () => {
  const rule = { id: 'test-label', name: '匿名样本', category: 'pii', pattern: 'sample[0-9]', confidence: 'high' };
  const eng = createEngine({ rules: [rule] });
  const sample = 'sample1 sample2';
  const dropped = eng.analyze(sample, { maxFindings: 1 });
  assert.equal(dropped.stats.droppedFindings, 1);
  assert.ok(dropped.privacyLimited && dropped.truncated);
  const capped = eng.analyze(sample, { maxMatchesPerRule: 1 });
  assert.ok(capped.privacyLimited && capped.truncated);
});

test('2MB 压缩代码在 3 秒内完成', () => {
  const big = APP.replace(/\n/g, '').repeat(Math.ceil(2_000_000 / APP.length));
  const t0 = Date.now();
  const r = engine().analyze(big, { file: 'big.js' });
  assert.ok(Date.now() - t0 < 3000, `耗时 ${Date.now() - t0}ms`);
  assert.ok(r.findings.length > 10);
});
