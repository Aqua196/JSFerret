// webpack chunk 还原测试。fixtures/webpack 下的文件是用真实 webpack 4/5、Vite 5 对一个小示例项目
// 构建出来的产物（见 test/fixtures/README.md），而不是手写的近似代码。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readText } from '../helpers/load.js';
import {
  analyzeWebpack, expandTemplate, resolvePublicPath, resolveJsRef, serializeParts, deserializeParts, expandParts,
} from '../../src/core/webpack.js';

const PAGE = 'https://www.target.com/index.html';

function chunkUrls(files, scriptUrlOf) {
  const ids = new Set();
  const templates = [];
  for (const [name, code] of Object.entries(files)) {
    const r = analyzeWebpack(code);
    r.chunkIds.forEach((i) => ids.add(i));
    for (const t of r.templates) {
      templates.push({ parts: t.parts, baseUrl: resolvePublicPath(t.publicPath, { scriptUrl: scriptUrlOf(name), pageUrl: PAGE }), publicPath: t.publicPath, kind: t.kind });
    }
  }
  const urls = new Set();
  for (const t of templates) for (const u of expandTemplate(t, [...ids])) urls.add(u);
  return { urls: [...urls].sort(), templates };
}

test('webpack 5（CRA 风格，单个命名 chunk 用三元表达式）', () => {
  const { urls, templates } = chunkUrls({ main: readText('test/fixtures/webpack/wp5-cra/main.js') }, () => 'https://www.target.com/static/js/main.js');
  assert.equal(templates[0].kind, 'webpack5');
  assert.deepEqual(templates[0].publicPath, { type: 'literal', value: '/' });
  assert.equal(urls.length, 4);
  assert.ok(urls.includes('https://www.target.com/static/js/admin.2d783432.chunk.js'));
  assert.ok(urls.includes('https://www.target.com/static/js/500.afb11226.chunk.js'));
});

test('webpack 5 publicPath: auto（相对运行时脚本目录 + "../../"）', () => {
  const { urls, templates } = chunkUrls({ main: readText('test/fixtures/webpack/wp5-auto/main.js') }, () => 'https://cdn.target.com/site/static/js/main.js');
  assert.deepEqual(templates[0].publicPath, { type: 'auto', value: '../../' });
  assert.ok(urls.includes('https://cdn.target.com/site/static/js/admin.ea02da05.js'));
  assert.equal(urls.length, 4);
});

test('webpack 5 无 hash 的 chunk 文件名：chunkId 来自 .e() 调用，可跨文件累积', () => {
  const main = readText('test/fixtures/webpack/wp5-noh/main.js');
  const only = chunkUrls({ main }, () => 'https://www.target.com/dist/main.js');
  assert.deepEqual(only.urls, ['https://www.target.com/dist/500.js', 'https://www.target.com/dist/865.js', 'https://www.target.com/dist/884.js']);
  // 拉到 500.js 之后，从中发现了 944
  const both = chunkUrls({ main, c500: readText('test/fixtures/webpack/wp5-noh/500.js') }, () => 'https://www.target.com/dist/main.js');
  assert.ok(both.urls.includes('https://www.target.com/dist/944.js'));
});

test('webpack 5 开发模式（未压缩、字符串 chunkId、/*! import() */ 注释）', () => {
  const main = readText('test/fixtures/webpack/wp5-dev/main.js');
  const r = analyzeWebpack(main);
  assert.ok(r.chunkIds.includes('src_user_js'));
  const { urls } = chunkUrls({ main, rep: readText('test/fixtures/webpack/wp5-dev/src_report_js.chunk.js') }, () => 'https://www.target.com/js/main.js');
  assert.ok(urls.includes('https://www.target.com/js/admin.chunk.js'));
  assert.ok(urls.includes('https://www.target.com/js/src_deep_js.chunk.js'));
});

test('webpack 5 runtimeChunk 拆分：模板在 runtime.js，chunkId 在 main.js', () => {
  const { urls } = chunkUrls({
    runtime: readText('test/fixtures/webpack/wp5-runtime/runtime.js'),
    main: readText('test/fixtures/webpack/wp5-runtime/main.js'),
  }, () => 'https://www.target.com/js/x.js');
  assert.equal(urls.length, 4);
  assert.ok(urls.includes('https://www.target.com/js/admin.ea02da05.js'));
});

test('webpack 4（jsonpScriptSrc：o.p + ... ({..}[e]||e) ...）', () => {
  const { urls, templates } = chunkUrls({ main: readText('test/fixtures/webpack/wp4/main.js') }, () => 'https://www.target.com/js/main.js');
  assert.equal(templates[0].kind, 'webpack4');
  assert.deepEqual(urls, [
    'https://www.target.com/js/2.fcd1de1c.js',
    'https://www.target.com/js/3.3e91f0b8.js',
    'https://www.target.com/js/4.e778bfc0.js',
    'https://www.target.com/js/admin.de194356.js',
  ]);
});

test('Next.js 风格：顶层三元 + 括号包裹的映射表', () => {
  const code = 'd.u=function(e){return 2272===e?"static/chunks/2272-ab12cd.js":"static/chunks/"+(({41:"pages/admin",87:"pages/user"})[e]||e)+"."+({41:"aaa111",87:"bbb222",99:"ccc333"})[e]+".js"},d.p="/_next/"';
  const { urls } = chunkUrls({ main: code }, () => 'https://www.target.com/_next/static/chunks/webpack.js');
  assert.deepEqual(urls, [
    'https://www.target.com/_next/static/chunks/2272-ab12cd.js',
    'https://www.target.com/_next/static/chunks/99.ccc333.js',
    'https://www.target.com/_next/static/chunks/pages/admin.aaa111.js',
    'https://www.target.com/_next/static/chunks/pages/user.bbb222.js',
  ]);
});

test('CSS 模板（miniCssF）和无关的 .u= 赋值不会被当成 JS chunk', () => {
  const code = 'r.miniCssF=e=>"static/css/"+e+".css";t.u=function(e){return e.x};x.u=e=>"a"+{1:"b"}[e]+".css";';
  assert.deepEqual(analyzeWebpack(code).templates, []);
});

test('模板可序列化（存入 storage 后还原）', () => {
  const { templates } = analyzeWebpack(readText('test/fixtures/webpack/wp5-cra/main.js'));
  const restored = deserializeParts(JSON.parse(JSON.stringify(serializeParts(templates[0].parts))));
  assert.equal(expandParts(restored, '884'), expandParts(templates[0].parts, '884'));
  assert.equal(expandParts(restored, '884'), 'static/js/admin.2d783432.chunk.js');
});

test('publicPath 解析', () => {
  assert.equal(resolvePublicPath({ type: 'literal', value: '/' }, { pageUrl: PAGE }), 'https://www.target.com/');
  assert.equal(resolvePublicPath({ type: 'literal', value: '' }, { pageUrl: 'https://t.com/app/index.html' }), 'https://t.com/app/index.html');
  assert.equal(resolvePublicPath({ type: 'literal', value: 'https://cdn.x.com/a/' }, { pageUrl: PAGE }), 'https://cdn.x.com/a/');
  assert.equal(resolvePublicPath(null, { pageUrl: PAGE }), 'https://www.target.com/');
});

test('通用 JS 引用解析（Vite / Next / 相对路径）', () => {
  const vite = { scriptUrl: 'https://t.com/app/assets/index-oC4I.js', pageUrl: 'https://t.com/app/' };
  assert.deepEqual(resolveJsRef('assets/Admin-d3bS.js', vite), ['https://t.com/app/assets/Admin-d3bS.js', 'https://t.com/app/assets/assets/Admin-d3bS.js']);
  assert.deepEqual(resolveJsRef('./User-B5Sv.js', vite), ['https://t.com/app/assets/User-B5Sv.js']);
  const next = { scriptUrl: 'https://t.com/_next/static/chunks/main-1.js', pageUrl: 'https://t.com/' };
  assert.equal(resolveJsRef('static/chunks/pages/admin-9.js', next)[0], 'https://t.com/_next/static/chunks/pages/admin-9.js');
  assert.deepEqual(resolveJsRef('/static/js/a.js', { scriptUrl: 'https://cdn.t.com/x.js', pageUrl: 'https://www.t.com/' }), ['https://www.t.com/static/js/a.js', 'https://cdn.t.com/static/js/a.js']);
  assert.deepEqual(resolveJsRef('https://cdn.t.com/z.js', next), ['https://cdn.t.com/z.js']);
});

test('真实 Vite 产物：mapDeps 与 import() 中的引用都能被字面量层发现', async () => {
  const { engine } = await import('../helpers/load.js');
  const r = engine().analyze(readText('test/fixtures/webpack/vite/index.js'), { file: 'x' });
  assert.ok(r.jsRefs.includes('assets/Admin-d3bSuYxB.js'));
  assert.ok(r.jsRefs.includes('./User-B5SvsWII.js'));
});
