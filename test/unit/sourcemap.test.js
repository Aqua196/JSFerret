import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readText, engine } from '../helpers/load.js';
import {
  findSourceMapRef, decodeDataUri, isDataUri, resolveSourceMapUrl, guessSourceMapUrl, parseSourceMap, shouldSkipSource,
} from '../../src/core/sourcemap.js';

test('找 sourceMappingURL：//# //@ /*# */，取最后一个', () => {
  assert.equal(findSourceMapRef('var a=1;\n//# sourceMappingURL=app.js.map'), 'app.js.map');
  assert.equal(findSourceMapRef('var a=1;\n//@ sourceMappingURL=old.map\n'), 'old.map');
  assert.equal(findSourceMapRef('x\n/*# sourceMappingURL=style.css.map */'), 'style.css.map');
  assert.equal(findSourceMapRef('//# sourceMappingURL=a.map\nvar b;\n//# sourceMappingURL=b.map'), 'b.map');
  assert.equal(findSourceMapRef('var a=1;'), null);
});

test('不被库代码里的拼接字符串骗到', () => {
  assert.equal(findSourceMapRef('e+="\\n//# sourceMappingURL="+url;'), null);
  assert.equal(findSourceMapRef('var s="//# sourceMappingURL=" + u'), null);
});

test('内联 data: map（base64 与百分号编码）', () => {
  const json = JSON.stringify({ version: 3, sources: ['a.js'], sourcesContent: ['fetch("/api/inline")'], mappings: '' });
  const b64 = 'data:application/json;charset=utf-8;base64,' + Buffer.from(json).toString('base64');
  const code = `var x;\n//# sourceMappingURL=${b64}`;
  const ref = findSourceMapRef(code);
  assert.equal(isDataUri(ref), true);
  assert.equal(decodeDataUri(ref), json);
  assert.equal(decodeDataUri('data:application/json,' + encodeURIComponent(json)), json);
  assert.equal(decodeDataUri('data:bad'), null);
});

test('map 地址解析与猜测', () => {
  assert.equal(resolveSourceMapUrl('app.js.map', 'https://t.com/static/js/app.js?v=1'), 'https://t.com/static/js/app.js.map');
  assert.equal(resolveSourceMapUrl('/maps/a.map', 'https://t.com/x/a.js'), 'https://t.com/maps/a.map');
  assert.equal(guessSourceMapUrl('https://t.com/a.js?v=2#x'), 'https://t.com/a.js.map');
});

test('解析真实 webpack 产出的 map，并从源码中提取接口', () => {
  const map = parseSourceMap(readText('test/fixtures/webpack/wp5-cra/admin.chunk.js.map'));
  const paths = map.sources.map((s) => s.path);
  assert.ok(paths.some((p) => p.includes('src/admin.js')), paths.join(','));
  const admin = map.sources.find((s) => s.path.includes('src/admin.js'));
  assert.ok(admin.content.includes('/api/admin/secret-list'));
  const found = engine().analyze(admin.content, { file: admin.path, via: 'https://t.com/admin.chunk.js.map' }).findings;
  const api = found.find((f) => f.value === '/api/admin/secret-list');
  assert.ok(api);
  assert.equal(api.sources[0].via, 'https://t.com/admin.chunk.js.map');
});

test('sourceRoot、index map（sections）、XSSI 前缀、缺 sourcesContent', () => {
  const m1 = parseSourceMap(")]}'\n" + JSON.stringify({ version: 3, sourceRoot: 'webpack:///', sources: ['src/a.js', 'src/b.js'], sourcesContent: ['A'], mappings: '' }));
  assert.deepEqual(m1.sources, [{ path: 'webpack:///src/a.js', content: 'A' }, { path: 'webpack:///src/b.js', content: null }]);
  const m2 = parseSourceMap(JSON.stringify({ version: 3, sections: [{ offset: { line: 0, column: 0 }, map: { version: 3, sources: ['x.js'], sourcesContent: ['X'], mappings: '' } }] }));
  assert.deepEqual(m2.sources, [{ path: 'x.js', content: 'X' }]);
  assert.throws(() => parseSourceMap('{"hello":1}'), /不是 sourcemap/);
  assert.throws(() => parseSourceMap('<html>'));
});

test('跳过 webpack 运行时与 node_modules', () => {
  assert.equal(shouldSkipSource('webpack://app/webpack/bootstrap'), true);
  assert.equal(shouldSkipSource('webpack:///./node_modules/axios/index.js'), true);
  assert.equal(shouldSkipSource('webpack:///./node_modules/axios/index.js', { includeNodeModules: true }), false);
  assert.equal(shouldSkipSource('webpack:///./src/api/user.js'), false);
});
