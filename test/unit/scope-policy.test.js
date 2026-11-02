import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePattern, parsePatternList, hostMatchesPattern, evaluateScope } from '../../src/core/scope.js';
import { checkFetch, looksLikeJsUrl, looksLikeMapUrl } from '../../src/core/fetch-policy.js';
import { normalizeSettings, DEFAULT_SETTINGS } from '../../src/core/settings.js';

test('模式解析', () => {
  assert.deepEqual(parsePattern('*.Target.com'), { wildcard: true, host: 'target.com' });
  assert.deepEqual(parsePattern('https://www.target.com:8443/path?x'), { wildcard: false, host: 'www.target.com' });
  assert.equal(parsePattern('# comment'), null);
  assert.equal(parsePattern('bad host'), null);
  assert.deepEqual(parsePatternList('a.com\n*.b.com\n# x\n\nbad host\na.com'), { patterns: ['a.com', '*.b.com'], invalid: ['bad host'] });
});

test('主机匹配', () => {
  assert.equal(hostMatchesPattern('target.com', 'target.com'), true);
  assert.equal(hostMatchesPattern('www.target.com', 'target.com'), false);
  assert.equal(hostMatchesPattern('www.target.com', '*.target.com'), true);
  assert.equal(hostMatchesPattern('target.com', '*.target.com'), true);
  assert.equal(hostMatchesPattern('eviltarget.com', '*.target.com'), false);
});

test('作用域：白名单模式（默认）', () => {
  const s = normalizeSettings({ whitelist: ['*.target.com'] });
  assert.deepEqual(evaluateScope('https://www.target.com/a', s), { enabled: true, active: true, reason: 'whitelisted', host: 'www.target.com' });
  assert.equal(evaluateScope('https://other.com/', s).reason, 'not-whitelisted');
  assert.equal(evaluateScope('chrome://extensions', s).reason, 'protocol');
  assert.equal(evaluateScope('https://www.target.com/', { ...s, enabled: false }).reason, 'disabled');
});

test('作用域：全部站点模式下，主动拉取仍需白名单；黑名单优先', () => {
  const s = normalizeSettings({ scopeMode: 'all', whitelist: ['target.com'], blacklist: ['*.bank.com', 'target.com'] });
  assert.deepEqual(evaluateScope('https://news.com/', s), { enabled: true, active: false, reason: 'all-sites', host: 'news.com' });
  assert.equal(evaluateScope('https://www.bank.com/', s).reason, 'blacklist');
  assert.equal(evaluateScope('https://target.com/', s).reason, 'blacklist');
});

test('looksLikeJsUrl / looksLikeMapUrl', () => {
  assert.equal(looksLikeJsUrl('https://t.com/a/b.js?v=1'), true);
  assert.equal(looksLikeJsUrl('https://t.com/a/b.mjs'), true);
  assert.equal(looksLikeJsUrl('https://g.alicdn.com/??a/b.js,c/d.js'), true);
  assert.equal(looksLikeJsUrl('https://t.com/api/jsonp?callback=cb'), false);
  assert.equal(looksLikeJsUrl('https://t.com/api/user.json'), false);
  assert.equal(looksLikeMapUrl('https://t.com/a.js.map'), true);
  assert.equal(looksLikeMapUrl('https://t.com/api/transfer?x=.map'), false);
});

test('拉取闸门：已加载脚本只要求是 .js（不重拉 JSONP 接口）', () => {
  const page = 'https://www.target.com/';
  assert.equal(checkFetch({ url: 'https://cdn.other.com/lib.js', kind: 'loaded', pageUrl: page }).ok, true);
  assert.equal(checkFetch({ url: 'https://cdn.other.com/lib.js', kind: 'loaded', pageUrl: page }).credentials, 'omit');
  assert.equal(checkFetch({ url: 'https://static.target.com/app.js', kind: 'loaded', pageUrl: page }).credentials, 'include');
  assert.equal(checkFetch({ url: 'https://www.target.com/api/user?callback=jsonp1', kind: 'loaded', pageUrl: page }).ok, false);
});

test('拉取闸门：推断出的 chunk/map 必须同站点或白名单，路径必须是 .js/.map', () => {
  const page = 'https://www.target.com/';
  const ref = 'https://cdn.target-static.com/js/main.js';
  const c = (url, kind = 'chunk', extra = {}) => checkFetch({ url, kind, pageUrl: page, referrerUrl: ref, ...extra });
  assert.equal(c('https://www.target.com/js/1.js').ok, true);
  assert.equal(c('https://cdn.target-static.com/js/2.js').ok, true); // 与引用脚本同站点
  assert.equal(c('https://evil.com/x.js').ok, false);
  assert.equal(c('https://evil.com/x.js', 'chunk', { whitelist: ['evil.com'] }).ok, true);
  assert.equal(c('https://www.target.com/api/delete').ok, false); // 不是 .js
  assert.equal(c('https://www.target.com/api/transfer?to=x&f=.map', 'sourcemap').ok, false);
  assert.equal(c('https://www.target.com/js/1.js.map', 'sourcemap').ok, true);
  assert.equal(c('ftp://www.target.com/a.js').ok, false);
  assert.equal(c('https://u:p@www.target.com/a.js').ok, false);
  assert.equal(c('https://www.target.com/a.js', 'other').ok, false);
});

test('拉取闸门：公网页面不能让插件去请求内网地址', () => {
  const r = checkFetch({ url: 'http://192.168.1.1/admin.js', kind: 'chunk', pageUrl: 'https://www.target.com/', referrerUrl: 'http://192.168.1.1/x.js' });
  assert.equal(r.ok, false);
  // 本身就在内网的页面（比如测试环境）可以
  assert.equal(checkFetch({ url: 'http://192.168.1.1/a.js', kind: 'chunk', pageUrl: 'http://192.168.1.1/' }).ok, true);
});

test('设置规范化', () => {
  assert.deepEqual(normalizeSettings(undefined), { ...DEFAULT_SETTINGS, whitelist: [], blacklist: [], disabledRules: [] });
  const s = normalizeSettings({ scopeMode: 'weird', maxActiveFetches: 999999, requestIntervalMs: -5, whitelist: [' a.com ', '', 3], minConfidence: 'x' });
  assert.equal(s.scopeMode, 'whitelist');
  assert.equal(s.maxActiveFetches, 5000);
  assert.equal(s.requestIntervalMs, 0);
  assert.deepEqual(s.whitelist, ['a.com', '3']);
  assert.equal(s.minConfidence, 'low');
  assert.equal(normalizeSettings({ maxFileSizeMB: 'abc' }).maxFileSizeMB, DEFAULT_SETTINGS.maxFileSizeMB);
});
