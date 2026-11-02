import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VALIDATORS, isValidChineseId, shannonEntropy, normalizeValidatorSpec, runValidators } from '../../src/core/validators.js';
import { filters } from '../helpers/load.js';

const F = filters();
const ctx = (before = '') => ({ filters: F, before: (n) => before.slice(-n), after: () => '' });

test('身份证校验：国标示例号通过，改动任一位失败', () => {
  assert.equal(isValidChineseId('11010519491231002X'), true);
  assert.equal(isValidChineseId('11010519491231002x'), true);
  assert.equal(isValidChineseId('110105194912310021'), false); // 校验位错
  assert.equal(isValidChineseId('99010519491231002X'), false); // 省份不存在
  assert.equal(isValidChineseId('11010519490231002X'), false); // 2 月 31 日
});

test('手机号', () => {
  assert.deepEqual(VALIDATORS.phoneCN('13912340987', ctx('"')), { ok: true, confidence: 'medium' });
  assert.deepEqual(VALIDATORS.phoneCN('13912340987', ctx('=')), { ok: true, confidence: 'low' });
  assert.equal(VALIDATORS.phoneCN('13800138000', ctx('"')), false);
  assert.equal(VALIDATORS.phoneCN('13000000000', ctx('"')), false);
  assert.equal(VALIDATORS.phoneCN('13912345678', ctx('"')), false); // 连续数字
  assert.equal(VALIDATORS.phoneCN('14012340987', ctx('"')), false); // 号段不存在
});

test('熵', () => {
  assert.equal(shannonEntropy(''), 0);
  assert.equal(shannonEntropy('aaaa'), 0);
  assert.ok(shannonEntropy('aB3dE5fG7hJ9kL1m') > 3.5);
  assert.equal(VALIDATORS.minEntropy('aaaaaaaa', ctx(), 1), false);
});

test('占位符', () => {
  for (const v of ['your_api_key', 'xxxxxxxx', 'EXAMPLEKEY', '********', '${KEY}', '<token>', '{{secret}}', 'changeme']) {
    assert.equal(VALIDATORS.notPlaceholder(v, ctx()), false, v);
  }
  assert.equal(VALIDATORS.notPlaceholder('aB3dE5fG7hJ9kL1m', ctx()), true);
});

test('通用密钥值过滤', () => {
  for (const v of ['access_token', 'login.password', 'ACCESS_TOKEN', 'userToken', 'Password', 'Admin-Token', '请输入密码xx', '${pwd}', '/api/x', 'abc']) {
    assert.equal(VALIDATORS.genericSecret(v, ctx()), false, v);
  }
  for (const v of ['Adm1n@2024', 'aB3dE5fG7hJ9kL1m', '0102030405060708']) {
    assert.equal(VALIDATORS.genericSecret(v, ctx()), true, v);
  }
});

test('内网 IP 分类', () => {
  assert.equal(VALIDATORS.privateIPv4('10.1.2.3'), true);
  assert.equal(VALIDATORS.privateIPv4('100.64.0.1:80'), true);
  assert.deepEqual(VALIDATORS.privateIPv4('127.0.0.1'), { ok: true, confidence: 'low' });
  assert.equal(VALIDATORS.privateIPv4('8.8.8.8'), false);
  assert.equal(VALIDATORS.privateIPv4('10.0.0.1:99999'), false);
});

test('版本号上下文', () => {
  assert.equal(VALIDATORS.notVersionContext('10.0.0.1', ctx('version: "')), false);
  assert.equal(VALIDATORS.notVersionContext('10.0.0.1', ctx('"v')), false);
  assert.equal(VALIDATORS.notVersionContext('10.0.0.1', ctx('host: "')), true);
});

test('邮箱', () => {
  assert.equal(VALIDATORS.email('a@target.com', ctx()), true);
  assert.equal(VALIDATORS.email('logo@2x.png', ctx()), false);
  assert.equal(VALIDATORS.email('a@example.com', ctx()), false);
  assert.equal(VALIDATORS.email('your@target.com', ctx()), false);
});

test('Basic 认证', () => {
  assert.deepEqual(VALIDATORS.base64Credential(Buffer.from('admin:pw').toString('base64')), { ok: true, note: 'user=admin' });
  assert.equal(VALIDATORS.base64Credential(Buffer.from('hello').toString('base64')), false);
  assert.equal(VALIDATORS.base64Credential('!!!'), false);
});

test('URL 账号密码', () => {
  assert.deepEqual(VALIDATORS.urlCredential('mysql://root:S3cr3t@h', ctx()), { ok: true, note: 'user=root' });
  assert.equal(VALIDATORS.urlCredential('mysql://root:password@h', ctx()), false);
  assert.equal(VALIDATORS.urlCredential('https://u:${p}@h', ctx()), false);
});

test('校验器规格：字符串/对象/未知名字', () => {
  assert.deepEqual(normalizeValidatorSpec(['jwt', { name: 'minEntropy', value: 3 }]), [{ name: 'jwt', arg: undefined }, { name: 'minEntropy', arg: 3 }]);
  assert.throws(() => normalizeValidatorSpec(['nope'], 'r1'), /未知校验器/);
  assert.throws(() => normalizeValidatorSpec('jwt', 'r1'), /必须是数组/);
});

test('runValidators：后面的校验器可以覆盖置信度', () => {
  const list = normalizeValidatorSpec(['phoneCN']);
  const r = runValidators(list, '13912340987', ctx('='));
  assert.deepEqual(r, { ok: true, confidence: 'low', note: undefined });
});
