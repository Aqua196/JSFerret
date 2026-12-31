import { test } from 'node:test';
import assert from 'node:assert/strict';
import { originalPatterns, patternLine, reviewPatterns } from '../../src/options/patterns.js';

function review(whitelist, blacklist = []) {
  return reviewPatterns({ whitelist: whitelist.join('\n'), blacklist: blacklist.join('\n') });
}

test('名单检查按原文行号标出标准化重复项，结果省略输入内容', () => {
  const issues = review([
    '# private-marker.example,ignore.invalid',
    '  example.invalid  ',
    '',
    'https://EXAMPLE.invalid.:8080/private-marker,ignore.invalid',
    'ignore.invalid',
    ' [::1] ',
    'http://[0:0:0:0:0:0:0:1]:9090/',
    '192.0.2.1:443',
    '192.0.2.1',
  ], ['.private.invalid', '*.PRIVATE.invalid']);
  assert.deepEqual(issues, [
    { name: 'whitelist', line: 4, reason: '与第 2 行重复' },
    { name: 'whitelist', line: 7, reason: '与第 6 行重复' },
    { name: 'whitelist', line: 9, reason: '与第 8 行重复' },
    { name: 'blacklist', line: 2, reason: '与第 1 行重复' },
  ]);
});

test('名单检查涵盖本域与多级子域，只按完整标签查找更广的通配项', () => {
  const issues = review([
    'example.invalid', 'siblingexample.invalid', '*.a.example.invalid', 'b.a.example.invalid',
    'example.invalid.other', '*.example.invalid', '*.example.invalid',
  ], ['x.invalid', '*.x.invalid']);
  assert.deepEqual(issues, [
    { name: 'whitelist', line: 1, reason: '已被第 6 行的通配项覆盖' },
    { name: 'whitelist', line: 3, reason: '已被第 6 行的通配项覆盖' },
    { name: 'whitelist', line: 4, reason: '已被第 3 行的通配项覆盖' },
    { name: 'whitelist', line: 7, reason: '与第 6 行重复' },
    { name: 'blacklist', line: 1, reason: '已被第 2 行的通配项覆盖' },
  ]);
});

test('黑名单精确项无法完全排除白名单通配项，范围交叉时一行列出所有原因', () => {
  const issues = review([
    '*.a.invalid', 'a.invalid', 'A.INVALID', '*.b.invalid', '*.c.invalid', '*.child.d.invalid', '[::1]',
  ], ['a.invalid', 'child.b.invalid', '*.c.invalid', '*.d.invalid', '[::1]']);
  assert.deepEqual(issues, [
    { name: 'whitelist', line: 2, reason: '已被第 1 行的通配项覆盖，已被黑名单第 1 行排除' },
    { name: 'whitelist', line: 3, reason: '与第 2 行重复，已被第 1 行的通配项覆盖，已被黑名单第 1 行排除' },
    { name: 'whitelist', line: 5, reason: '已被黑名单第 3 行排除' },
    { name: 'whitelist', line: 6, reason: '已被黑名单第 4 行排除' },
    { name: 'whitelist', line: 7, reason: '已被黑名单第 5 行排除' },
  ]);
});

test('多项行仅在整行重复、被通配项覆盖或全部被排除时提示', () => {
  const issues = review([
    'a.invalid,b.invalid', 'b.invalid, A.invalid', 'a.invalid,other.invalid',
    '*.a.invalid', '*.b.invalid', '*.z.invalid, bad host', 'z.invalid',
  ], ['a.invalid', 'b.invalid']);
  assert.deepEqual(issues, [
    { name: 'whitelist', line: 1, reason: '已被多行的通配项覆盖，已被黑名单多行排除' },
    { name: 'whitelist', line: 2, reason: '与第 1 行重复，已被多行的通配项覆盖，已被黑名单多行排除' },
    { name: 'whitelist', line: 6, reason: '格式有误，保存前请修改' },
  ]);
  assert.deepEqual(review(['# comment', ' ', '', 'a.invalid,*.a.invalid']), []);
});

test('旧数组元素和合并前的来源保持原边界，含逗号和换行的条目不会变为多个参照项', () => {
  const saved = { whitelist: ['*.one.invalid,*.two.invalid', 'old.invalid\n*.private.invalid'] };
  const sources = { whitelist: ['*.three.invalid,*.four.invalid'] };
  const lines = [...saved.whitelist, ...sources.whitelist, 'one.invalid', 'two.invalid', 'private.invalid', 'four.invalid'];
  const draft = { whitelist: lines.map(patternLine).join('\n'), blacklist: '' };
  const copy = structuredClone({ saved, sources, draft });
  const issues = reviewPatterns(draft, saved, sources);
  assert.deepEqual(issues.map(({ line }) => line), [1, 2, 3]);
  assert.ok(issues.every(({ reason }) => reason.includes('旧格式')));
  assert.equal(originalPatterns(saved.whitelist).get('old.invalid↵*.private.invalid'), saved.whitelist[1]);
  assert.deepEqual({ saved, sources, draft }, copy);
});

test('大名单以末行通配项覆盖前面的独立主机，返回原文顺序', () => {
  const sites = Array.from({ length: 10000 }, (_, index) => `site${index}.private.invalid`);
  const issues = review([...sites, '*.private.invalid']);
  assert.equal(issues.length, sites.length);
  assert.equal(issues[0].line, 1);
  assert.deepEqual(issues.at(-1), { name: 'whitelist', line: 10000, reason: '已被第 10001 行的通配项覆盖' });
});
