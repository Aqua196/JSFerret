import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanStringLiterals, joinConcatenations, unescapeJs, placeholderName } from '../../src/core/strings.js';

const vals = (src) => scanStringLiterals(src).map((l) => l.value);

test('三种引号', () => {
  assert.deepEqual(vals(`a="x";b='y';c=\`z\``), ['x', 'y', 'z']);
});

test('转义：\\/ \\u002F \\x2f 还原为 /', () => {
  assert.deepEqual(vals('u="https:\\/\\/a.com\\u002Fb\\x2fc"'), ['https://a.com/b/c']);
  assert.equal(unescapeJs('a\\"b\\\\c'), 'a"b\\c');
});

test('跳过注释中的引号', () => {
  assert.deepEqual(vals(`// it's a comment\nx="real"; /* don't "count" */ y='ok'`), ['real', 'ok']);
});

test('正则字面量中的引号不会让扫描错位（压缩代码单行）', () => {
  const src = `var r=/["']/g,s="/api/a";var t=x.replace(/'/g,"").split(/"/),u='/api/b'`;
  assert.deepEqual(vals(src), ['/api/a', '', '/api/b']);
});

test('除号不被当成正则', () => {
  const src = `var a=b/c/d,e="/api/x",f=(g)/2+"/api/y";h=arr[0]/2,i='/api/z'`;
  assert.deepEqual(vals(src), ['/api/x', '/api/y', '/api/z']);
});

test('return 后面是正则', () => {
  const src = `function f(){return/["]/.test(x)?"/api/a":"/api/b"}`;
  assert.deepEqual(vals(src), ['/api/a', '/api/b']);
});

test('正则字符类里的 /', () => {
  assert.deepEqual(vals(`x=/[/"]+/g;y="/ok"`), ['/ok']);
});

test('模板字符串：${} 替换为 {name}，嵌套字面量也能取到', () => {
  const src = 'f(`/api/order/${order.id}/detail?t=${Date.now()}`, `${base}/user/${fn("/inner")}`)';
  assert.deepEqual(vals(src), ['/api/order/{id}/detail?t={param}', '{base}/user/{param}', '/inner']);
});

test('模板字符串里的对象字面量大括号', () => {
  const src = 'x=`/a/${ {k:1}.k }/b`; y="/after"';
  assert.deepEqual(vals(src), ['/a/{param}/b', '/after']);
});

test('未闭合的引号在换行处结束，不影响下一行', () => {
  assert.deepEqual(vals(`a="broken\nb="ok"`), ['ok']);
});

test('placeholderName', () => {
  assert.equal(placeholderName('id'), 'id');
  assert.equal(placeholderName('this.form.userId'), 'userId');
  assert.equal(placeholderName('a?.b'), 'b');
  assert.equal(placeholderName('fn(1)'), 'param');
});

test('拼接合并："/a/" + id + "/b"', () => {
  const src = 'get("/api/user/" + id + "/detail");post("/api/x/" + e.orderNo);q("/v1/" + "list")';
  const out = joinConcatenations(src, scanStringLiterals(src)).map((l) => l.value);
  assert.deepEqual(out, ['/api/user/{id}/detail', '/api/x/{orderNo}', '/v1/list']);
});

test('拼接合并：后面还有复杂表达式时不拼占位符', () => {
  const src = 'get("/api/user/" + a.b(c));put("/api/z/" + id + suffix)';
  const out = joinConcatenations(src, scanStringLiterals(src)).map((l) => l.value);
  assert.deepEqual(out, ['/api/user/', '/api/z/']);
});

test('拼接合并：普通文案不合并', () => {
  const src = 'msg("Hello " + name + "!")';
  const out = joinConcatenations(src, scanStringLiterals(src)).map((l) => l.value);
  assert.deepEqual(out, ['Hello ', '!']);
});

test('线性性能：1MB 压缩代码 < 1s', () => {
  const chunk = 'var a=b/c,d=/["\']/g,e="/api/v1/x",f=`/t/${g}`;function h(){return"x"}';
  const src = chunk.repeat(Math.ceil(1_000_000 / chunk.length));
  const t0 = Date.now();
  const lits = scanStringLiterals(src);
  assert.ok(lits.length > 10000);
  assert.ok(Date.now() - t0 < 1000, `耗时 ${Date.now() - t0}ms`);
});
