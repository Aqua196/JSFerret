import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_SETTINGS, RETENTION_MINUTES } from '../../src/core/settings.js';
import { MAX_BACKUP_BYTES, exportPreferences, parsePreferences } from '../../src/core/settings-backup.js';

const preferences = {
  minConfidence: 'high',
  retentionMinutes: 60,
  maxLoadedScripts: 0,
  maxActiveFetches: 5000,
  requestIntervalMs: 60000,
  maxFileSizeMB: 100,
  maxSourcemapSizeMB: 200,
  chunkDepth: 10,
};
const backup = { format: 'jsferret-preferences', version: 1, preferences };

test('偏好备份拒绝重复选项和舍入为整数的小数，省略输入原文', () => {
  const text = JSON.stringify(backup);
  const duplicate = text.replace('"minConfidence":', '"minConfidence":"local-test-marker","minConfid\\u0065nce":');
  assert.throws(() => parsePreferences(duplicate), (error) =>
    error.message.includes('重复字段') && !error.message.includes('local-test-marker'));
  assert.throws(() => parsePreferences(text.replace('"version":1', '"version":1.0000000000000001')));
});

test('偏好备份仅导出八个可移植字段，排除站点、开关、规则和结果', () => {
  const source = {
    ...DEFAULT_SETTINGS,
    ...preferences,
    scopeMode: 'all',
    localOnly: true,
    whitelist: ['private.example'],
    blacklist: ['deny.example'],
    customRules: 'locally-defined-rules',
    disabledRules: ['local-rule'],
    results: ['private-report'],
  };
  const text = exportPreferences(source);
  assert.deepEqual(JSON.parse(text), backup);
  assert.deepEqual(parsePreferences(text), preferences);
});

test('置信度、自动清理选项和默认资源限制可往返', () => {
  for (const minConfidence of ['low', 'medium', 'high']) {
    for (const retentionMinutes of RETENTION_MINUTES) {
      const source = { ...DEFAULT_SETTINGS, minConfidence, retentionMinutes };
      assert.deepEqual({ ...DEFAULT_SETTINGS, ...parsePreferences(exportPreferences(source)) }, source);
    }
  }
});

test('拒绝无效版本、顶层额外字段、缺失字段及尝试导入授权的文件', () => {
  const incomplete = { ...preferences };
  delete incomplete.retentionMinutes;
  for (const data of [
    null, [], {}, 'test', { ...backup, format: 'other' }, { ...backup, version: 2 },
    { ...backup, version: '1' }, { ...backup, enabled: true }, { ...backup, preferences: incomplete },
    { ...backup, preferences: null }, { ...backup, preferences: [] },
    { ...backup, preferences: { ...preferences, whitelist: ['example.invalid'] } },
    { ...backup, preferences: { ...incomplete, ['__proto__']: { enabled: true } } },
  ]) {
    assert.throws(() => parsePreferences(JSON.stringify(data)));
  }
  assert.throws(() => parsePreferences('{"private-input":'), (error) => !error.message.includes('private-input'));
});

test('类型错误、非法枚举和越界数值在导入和导出时均报错', () => {
  const invalid = {
    minConfidence: [null, 'LOW', 'unknown', ['high']],
    retentionMinutes: ['60', true, 1, 1441],
    maxLoadedScripts: [-1, 5001, false],
    maxActiveFetches: ['15', 5001],
    requestIntervalMs: [1.1, 60001, null, { toString: null }],
    maxFileSizeMB: [0, 101],
    maxSourcemapSizeMB: [0, 201],
    chunkDepth: [0, 11, [1]],
  };
  for (const [key, values] of Object.entries(invalid)) {
    for (const value of values) {
      const changed = { ...preferences, [key]: value };
      assert.throws(() => parsePreferences(JSON.stringify({ ...backup, preferences: changed })), /偏好值/);
      assert.throws(() => exportPreferences(changed), /偏好值/);
    }
  }
});

test('按 UTF-8 字节数限制文件大小', () => {
  const text = JSON.stringify(backup).padEnd(MAX_BACKUP_BYTES, ' ');
  assert.deepEqual(parsePreferences(text), preferences);
  assert.throws(() => parsePreferences(text + ' '), /16 KiB/);
  assert.throws(() => parsePreferences(text.slice(0, -1) + '测'), /16 KiB/);
});
