import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyLiteral, trimUrl, normalizeUrl, pathExtension, findingsFromUrl } from '../../src/core/classify.js';
import { filters } from '../helpers/load.js';

const F = filters();
const cls = (v, ctx = '') => classifyLiteral(v, ctx, F);
const one = (v, ctx) => {
  const r = cls(v, ctx);
  return r.length ? `${r[0].category}:${r[0].value}:${r[0].confidence}:${r[0].label}` : null;
};

test('API 路径与置信度', () => {
  assert.equal(one('/api/v1/user/info'), 'api:/api/v1/user/info:high:接口');
  assert.equal(one('/user/list', 'axios.get('), 'api:/user/list:high:接口');
  assert.equal(one('/user/list', 'url: '), 'api:/user/list:high:接口');
  assert.equal(one('/user/list'), 'api:/user/list:medium:路径');
  assert.equal(one('/login'), 'api:/login:low:路径');
  assert.equal(one('/getUser.do'), 'api:/getUser.do:high:接口');
  assert.equal(one('/dashboard', 'path:'), 'api:/dashboard:low:前端路由');
  assert.equal(one('/actuator/env'), 'api:/actuator/env:high:敏感路径');
  assert.equal(one('/swagger-ui.html'), 'api:/swagger-ui.html:high:敏感路径');
});

test('不带 / 的相对路径：需要接口特征或请求上下文，并补上前导 /', () => {
  assert.equal(one('api/user/list'), 'api:/api/user/list:high:接口');
  assert.equal(one('user/list', 'request('), 'api:/user/list:high:接口');
  assert.equal(one('user/list'), null);
  assert.equal(one('lodash/fp'), null);
  assert.equal(one('react-dom/client'), null);
});

test('路径规范化：去掉末尾 / 和 #，保留 hash 路由，去掉开头占位符', () => {
  assert.equal(cls('/api/user/')[0].value, '/api/user');
  assert.equal(cls('/api/user#top')[0].value, '/api/user');
  assert.equal(cls('/#/admin/users')[0].value, '/#/admin/users');
  assert.equal(cls('{baseUrl}/user/list')[0].value, '/user/list');
});

test('误报过滤：MIME、日期格式、静态资源、模块路径、正则、文案', () => {
  for (const v of [
    'application/json', 'text/html', 'image/png', 'YYYY/MM/DD', 'yyyy/MM/dd', '/static/img/logo.png',
    '/fonts/a.woff2', './src/App.vue', '../utils/index', '/', '/*', '/[a-z]+/', 'a/b c', '/1/2/3',
    'data:image/png', '/static/js', 'node_modules/foo/bar', '/src/views/Home.vue', '/true', '/{type}', '/{a}/{b}',
  ]) {
    assert.deepEqual(cls(v), [], v);
  }
});

test('JS 文件引用（chunk 发现用）', () => {
  assert.deepEqual(cls('static/js/42.abc.chunk.js'), [{ category: 'jsref', value: 'static/js/42.abc.chunk.js' }]);
  assert.deepEqual(cls('./Admin-d3bS.js'), [{ category: 'jsref', value: './Admin-d3bS.js' }]);
  assert.deepEqual(cls('/assets/x.mjs?v=1'), [{ category: 'jsref', value: '/assets/x.mjs?v=1' }]);
  assert.deepEqual(cls('./node_modules/a/index.js'), []);
});

test('裸域名：严格后缀、要求小写、国家后缀需 3 段', () => {
  assert.equal(one('api.target.com'), 'domain:api.target.com:medium:域名');
  assert.equal(one('admin.target.com.cn:8443'), 'domain:admin.target.com.cn:medium:域名');
  assert.equal(one('www.target.de'), 'domain:www.target.de:medium:域名');
  for (const v of ['lang.de', 'e.target.id', 'user.name', 'jquery.min.js', 'Foo.Bar.com', 'window.location.host', 'a.b']) {
    assert.deepEqual(cls(v), [], v);
  }
  assert.equal(one('www.google-analytics.com'), 'domain:www.google-analytics.com:low:第三方域名');
});

test('完整 URL：普通 URL 交给全文规则，模板 URL 和协议相对 URL 在这里处理', () => {
  assert.deepEqual(cls('https://api.target.com/v1'), []);
  // 完整的 .js URL 也是 chunk 候选
  assert.deepEqual(cls('https://static.target.com/js/admin.js?v=2'), [{ category: 'jsref', value: 'https://static.target.com/js/admin.js?v=2' }]);
  const tpl = cls('https://api.target.com/user/{id}');
  assert.equal(tpl[0].category, 'url');
  assert.equal(tpl[0].value, 'https://api.target.com/user/{id}');
  const rel = cls('//cdn.target.com/x');
  assert.deepEqual(rel.map((f) => f.category), ['url', 'domain']);
});

test('findingsFromUrl：派生域名/内网 IP，噪音主机丢弃，静态资源只保留域名', () => {
  const r = findingsFromUrl('http://192.168.10.5:8080/api/x', F);
  assert.deepEqual(r.map((f) => `${f.category}:${f.value}`), ['url:http://192.168.10.5:8080/api/x', 'ip:192.168.10.5:8080']);
  assert.deepEqual(findingsFromUrl('https://www.w3.org/2000/svg', F), []);
  assert.deepEqual(findingsFromUrl('https://cdn.target.com/a/logo.png', F).map((f) => f.category), ['domain']);
  const d = findingsFromUrl('https://Admin.Target.com/', F).find((f) => f.category === 'domain');
  assert.equal(d.value, 'admin.target.com');
  assert.equal(d.root, 'target.com');
  assert.equal(findingsFromUrl('http://intranet:8080/x', F).find((f) => f.category === 'domain').label, '内部主机名');
  assert.deepEqual(findingsFromUrl('https://bad_host!/x', F), []);
});

test('trimUrl / normalizeUrl / pathExtension', () => {
  assert.equal(trimUrl('https://a.com/x).'), 'https://a.com/x');
  assert.equal(trimUrl('https://a.com/(x)'), 'https://a.com/(x)');
  assert.equal(trimUrl('https://a.com/x\\n'), 'https://a.com/x');
  assert.equal(normalizeUrl('HTTPS://A.COM/'), 'https://a.com');
  assert.equal(normalizeUrl('https://A.com/Path'), 'https://a.com/Path');
  assert.equal(pathExtension('/a/b.JS?x=1'), 'js');
  assert.equal(pathExtension('/a/.hidden'), '');
});
