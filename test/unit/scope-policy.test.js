import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePattern, parsePatternList, hostMatchesPattern, evaluateScope, evaluateFrameScope } from '../../src/core/scope.js';
import { checkFetch, looksLikeJsUrl, looksLikeMapUrl } from '../../src/core/fetch-policy.js';
import { normalizeSettings, DEFAULT_SETTINGS } from '../../src/core/settings.js';

test('模式解析', () => {
  assert.deepEqual(parsePattern('*.Target.com'), { wildcard: true, host: 'target.com' });
  assert.deepEqual(parsePattern('https://www.target.com:8443/path?x'), { wildcard: false, host: 'www.target.com' });
  assert.equal(parsePattern('# comment'), null);
  assert.equal(parsePattern('bad host'), null);
  assert.deepEqual(parsePatternList('a.com\n*.b.com\n# x\n\nbad host\na.com'), { patterns: ['a.com', '*.b.com'], invalid: ['bad host'] });
});

test('粘贴 URL、查询、片段和注释时，逗号后的内容无法扩大授权', () => {
  const entries = [
    'https://one.example/path?source=a,extra.example',
    'two.example/scripts/a,b.js',
    'three.example?query=1,*.extra.example',
    'four.example#fragment,extra.example',
    '  # whole line comment,extra.example',
    'five.example, # comment,extra.example',
    'one.example,*.six.example, https://seven.example/path,extra.example',
  ];
  const { patterns, invalid } = parsePatternList(entries.join('\r\n'));
  assert.deepEqual(invalid, []);
  assert.deepEqual(patterns, ['one.example', 'two.example', 'three.example', 'four.example',
    'five.example', '*.six.example', 'seven.example']);
  assert.equal(evaluateScope('https://extra.example/', normalizeSettings({ whitelist: patterns })).enabled, false);
  assert.deepEqual(parsePatternList(patterns), { patterns, invalid: [] });
});

test('授权模式拒绝含糊的 URL、端口、数字地址和 IP 通配，保留规范主机', () => {
  for (const input of [
    'ftp://example.test/', 'https://.example.test/', 'https://user:pass@example.test/',
    'https://a.test,b.test/', 'example.test:65536', 'example.test:', 'example..test',
    '-example.test', 'example-.test', '127.1', '0127.0.0.1', '256.0.0.1', '0x7f000001',
    '*.127.0.0.1', '*.[::1]', '[::1]:99999', '[::1::]',
  ]) assert.equal(parsePattern(input), null, input);
  assert.deepEqual(parsePattern('.Example.test'), { wildcard: true, host: 'example.test' });
  assert.deepEqual(parsePattern('https://example.test.:65535/path'), { wildcard: false, host: 'example.test' });
  assert.deepEqual(parsePattern('http://[0:0:0:0:0:0:0:1]:3000'), { wildcard: false, host: '[::1]' });
  assert.deepEqual(parsePatternList('localhost,127.0.0.1:3000,[::1],localhost'),
    { patterns: ['localhost', '127.0.0.1', '[::1]'], invalid: [] });
});

test('主机匹配', () => {
  assert.equal(hostMatchesPattern('target.com', 'target.com'), true);
  assert.equal(hostMatchesPattern('www.target.com', 'target.com'), false);
  assert.equal(hostMatchesPattern('www.target.com', '*.target.com'), true);
  assert.equal(hostMatchesPattern('target.com', '*.target.com'), true);
  assert.equal(hostMatchesPattern('eviltarget.com', '*.target.com'), false);
});

test('严格校验新输入仍保留旧版规范化黑名单的保护', () => {
  const settings = normalizeSettings({ scopeMode: 'all', blacklist: ['*.127.0.0.1', '-legacy.example'] });
  assert.equal(evaluateScope('http://127.0.0.1/', settings).reason, 'blacklist');
  assert.equal(evaluateScope('https://-legacy.example/', settings).reason, 'blacklist');
  assert.equal(evaluateScope('https://legacy.example/', settings).reason, 'all-sites');
  assert.equal(hostMatchesPattern('extra.example', 'one.example,extra.example'), false);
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

test('拉取闸门：已加载脚本只在同源时携带凭据', () => {
  const page = 'https://www.target.com/';
  assert.equal(checkFetch({ url: 'https://cdn.other.com/lib.js', kind: 'loaded', pageUrl: page }).ok, true);
  assert.equal(checkFetch({ url: 'https://cdn.other.com/lib.js', kind: 'loaded', pageUrl: page }).credentials, 'omit');
  assert.equal(checkFetch({ url: 'https://www.target.com/app.js', kind: 'loaded', pageUrl: page }).credentials, 'include');
  assert.equal(checkFetch({ url: 'https://www.target.com:8443/app.js', kind: 'loaded', pageUrl: page }).credentials, 'omit');
  assert.equal(checkFetch({ url: 'https://static.target.com/app.js', kind: 'loaded', pageUrl: page }).credentials, 'omit');
  assert.equal(checkFetch({ url: 'https://www.target.com/app.js', kind: 'loaded', pageUrl: page, frameUrl: 'https://frame.example/' }).credentials, 'omit');
  assert.equal(checkFetch({ url: 'https://www.target.com/api/user?callback=jsonp1', kind: 'loaded', pageUrl: page }).ok, false);
});

test('拉取闸门：跨源 chunk/map 需要显式白名单及正确扩展名', () => {
  const page = 'https://www.target.com/';
  const c = (url, kind = 'chunk', extra = {}) => checkFetch({ url, kind, pageUrl: page, ...extra });
  assert.equal(c('https://www.target.com/js/1.js').ok, true);
  assert.equal(c('https://cdn.example/js/2.js').ok, false);
  assert.deepEqual(c('https://cdn.example/js/2.js', 'chunk', { whitelist: ['cdn.example'] }), { ok: true, reason: '白名单', credentials: 'omit' });
  assert.equal(c('https://cdn.example/js/2.js', 'chunk', { whitelist: ['cdn.example'], blacklist: ['cdn.example'] }).ok, false);
  assert.equal(c('https://www.target.com/api/delete').ok, false); // 不是 .js
  assert.equal(c('https://www.target.com/api/transfer?to=x&f=.map', 'sourcemap').ok, false);
  assert.equal(c('https://www.target.com/js/1.js.map', 'sourcemap').ok, true);
  assert.equal(c('ftp://www.target.com/a.js').ok, false);
  assert.equal(c('https://u:p@www.target.com/a.js').ok, false);
  assert.equal(c('https://www.target.com/a.js', 'other').ok, false);
});

test('拉取闸门：跨公网和内网需要显式白名单', () => {
  const pageUrl = 'https://www.target.com/';
  for (const url of ['http://192.168.1.1/app.js', 'http://[::1]/app.js', 'http://[fd00::1]/app.js']) {
    assert.equal(checkFetch({ url, kind: 'loaded', pageUrl }).ok, false);
    assert.equal(checkFetch({ url, kind: 'chunk', pageUrl }).ok, false);
  }
  assert.equal(checkFetch({ url: 'http://[::1]/app.js', kind: 'chunk', pageUrl, whitelist: ['[0:0:0:0:0:0:0:1]'] }).ok, true);
  assert.equal(checkFetch({ url: 'http://192.168.1.1/a.js', kind: 'chunk', pageUrl: 'http://192.168.1.1/' }).ok, true);
});

test('iframe：跨源收集需要独立授权，黑名单优先', () => {
  const top = 'https://www.target.com/';
  const frame = 'https://frame.example/';
  const settings = normalizeSettings({ scopeMode: 'all', whitelist: ['www.target.com'] });
  assert.equal(evaluateFrameScope(top, top + 'embedded', settings).active, true);
  assert.equal(evaluateFrameScope(top, frame, settings).enabled, false);
  const allowed = { ...settings, whitelist: [...settings.whitelist, 'frame.example'] };
  assert.equal(evaluateFrameScope(top, frame, allowed).active, true);
  assert.equal(evaluateFrameScope(top, frame, { ...allowed, blacklist: ['frame.example'] }).enabled, false);
  assert.equal(evaluateFrameScope(top, frame, { ...allowed, whitelist: ['frame.example'] }).active, false);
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
