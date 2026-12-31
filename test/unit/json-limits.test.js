import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkJsonStructure, parseImportJson } from '../../src/core/json-limits.js';

test('长字段、密集转义和字段末尾的反斜杠均不影响结构与重复字段判断', () => {
  const values = [
    '文'.repeat(128 * 1024), '"'.repeat(65536), '\\'.repeat(65536),
    '含引号 ",[{},]:1e-999 的文本', '尾部\\', '尾部\\\\"',
  ];
  for (const value of values) {
    const input = JSON.stringify({ label: value, count: 1 });
    assert.doesNotThrow(() => checkJsonStructure(input, 2, 1));
    assert.throws(() => checkJsonStructure(input, 1, 1), RangeError);
    assert.deepEqual(parseImportJson(input).value, { label: value, count: 1 });
    const duplicate = input.replace('"count":1', '"count":1,"co\\u0075nt":2');
    assert.equal(parseImportJson(duplicate).error, 'duplicate');
  }
  assert.equal(parseImportJson('{"label":"未闭合\\"').error, 'invalid');
});

test('JSON 结构允许恰好 50 万项和 32 层，任一超限都返回结构错误', () => {
  const atLimit = '[' + '0,'.repeat(499999) + '0]';
  assert.equal(parseImportJson(atLimit).value.length, 500000);
  assert.equal(parseImportJson('[0,' + atLimit.slice(1)).error, 'structure');
  const nested = '['.repeat(32) + '"[["' + ']'.repeat(32);
  assert.deepEqual(parseImportJson(nested).value, JSON.parse(nested));
  assert.equal(parseImportJson('[' + nested + ']').error, 'structure');
});
