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

test('按 UTF-8 字节限制输入，解码和解析都接受恰好达到上限的文本', () => {
  const text = JSON.stringify({ sources: ['示例/é-🦊.js'] });
  const maxBytes = Buffer.byteLength(text);
  const encoded = Buffer.from(text).toString('base64');
  const refs = [
    'data:application/json,' + encodeURIComponent(text),
    'data:application/json,' + text,
    'data:application/json;base64,' + encoded,
    'data:application/json;BASE64,\n' + encoded.replace(/=+$/, ''),
  ];
  for (const ref of refs) {
    assert.equal(decodeDataUri(ref, { maxBytes }), text);
    assert.throws(() => decodeDataUri(ref, { maxBytes: maxBytes - 1 }), RangeError);
  }
  assert.equal(parseSourceMap(text, { maxBytes }).truncated, false);
  assert.throws(() => parseSourceMap(text, { maxBytes: maxBytes - 1 }), RangeError);
  assert.throws(() => parseSourceMap(' '.repeat(32 * 1024 * 1024 + 1)), RangeError);
});

test('内联数据损坏时不返回部分文本，明确超限时在 Base64 解码之前中断', (t) => {
  for (const uri of ['data:,%ZZ', 'data:;base64,!bad', 'data:;base64,/w==', null, {}]) {
    assert.equal(decodeDataUri(uri), null);
  }
  const decode = t.mock.method(globalThis, 'atob');
  assert.throws(() => decodeDataUri('data:;base64,QUJD', { maxBytes: 2 }), RangeError);
  assert.equal(decode.mock.callCount(), 0);
});

test('JSON 解析前限制元素数量和深度，忽略字符串内的括号、转义引号和逗号', (t) => {
  const parse = t.mock.method(JSON, 'parse');
  assert.throws(() => parseSourceMap('['.repeat(40) + ']'.repeat(40)), RangeError);
  assert.throws(() => parseSourceMap('{"sources":[' + '0,'.repeat(250000) + '0]}'), RangeError);
  assert.equal(parse.mock.callCount(), 0);
  const text = JSON.stringify({ sources: ['a.js'], mappings: '"\\['.repeat(40) + ','.repeat(250000) });
  assert.equal(parseSourceMap(text).truncated, false);
});

test('跨分段共享来源数量上限，保留截断前的计数和路径与内容的对应关系', () => {
  const part = (count) => ({
    map: { sources: Array(count).fill('a.js'), sourcesContent: Array(count).fill('content') },
  });
  const full = parseSourceMap(JSON.stringify({ sections: [part(1200), part(800)] }));
  assert.equal(full.truncated, false);
  assert.equal(full.sources.length, 2000);
  const limited = parseSourceMap(JSON.stringify({ sections: [part(1200), part(801)] }));
  assert.equal(limited.truncated, true);
  assert.equal(limited.sourcesTotal, 2001);
  assert.equal(limited.sourcesWithContent, 2001);
  assert.deepEqual(limited.sources, full.sources);
});

test('限制 sourceRoot 展开后的单条和总路径长度，不把截短的路径交给下游', () => {
  const sourceRoot = 'x'.repeat(4094);
  const map = parseSourceMap(JSON.stringify({
    sourceRoot, sources: ['long', 'x', '/path.js'], sourcesContent: ['skip', 'keep', 'absolute'],
  }));
  assert.equal(map.truncated, true);
  assert.deepEqual(map.sources, [
    { path: sourceRoot + '/x', content: 'keep' },
    { path: '/path.js', content: 'absolute' },
  ]);
  const parts = [100, 29].map((length) => ({ map: { sourceRoot, sources: Array(length).fill('x') } }));
  const limited = parseSourceMap(JSON.stringify({ sections: parts }));
  assert.equal(limited.truncated, true);
  assert.equal(limited.sourcesTotal, 129);
  assert.equal(limited.sources.reduce((size, source) => size + source.path.length, 0), 512 * 1024);
});

test('残缺分段和非法类型不影响可用的后续来源，错误消息不回显输入', () => {
  const map = parseSourceMap(JSON.stringify({
    sections: [
      null, {}, { map: { sourceRoot: 5, sources: ['a'] } },
      { map: { sources: [{}, 'valid.js', 'bad-content.js'], sourcesContent: ['skip', 'valid', {}] } },
    ],
  }));
  assert.equal(map.truncated, true);
  assert.deepEqual(map.sources, [{ path: 'valid.js', content: 'valid' }, { path: 'bad-content.js', content: null }]);
  assert.throws(() => parseSourceMap('null'), /不是 sourcemap/);
  assert.throws(() => parseSourceMap('{"sources":private-marker}'), { name: 'SyntaxError', message: 'sourcemap JSON 格式错误' });
});

test('对索引分段数量和嵌套深度的限制会报告截断', () => {
  let nested = { sources: ['a.js'] };
  for (let i = 0; i < 6; i++) nested = { sections: [{ map: nested }] };
  const deep = parseSourceMap(JSON.stringify(nested));
  assert.equal(deep.truncated, true);
  assert.deepEqual(deep.sources, []);
  const sections = Array(4096).fill({ map: { sources: [] } });
  assert.equal(parseSourceMap(JSON.stringify({ sections })).truncated, false);
  sections.push({ map: { sources: ['extra.js'] } });
  const wide = parseSourceMap(JSON.stringify({ sections }));
  assert.equal(wide.truncated, true);
  assert.deepEqual(wide.sources, []);
});
