import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadSettings, saveSettings } from '../../src/shared/storage.js';

function mockStorage(t) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  // Node 20 没有 Web Locks。用同名锁排队，模拟两个扩展页面操作同一份设置。
  let tail = Promise.resolve();
  const locks = {
    request(name, write) {
      assert.equal(name, 'jsferret.settings');
      const result = tail.then(write);
      tail = result.catch(() => {});
      return result;
    },
  };
  Object.defineProperty(globalThis, 'navigator', { value: { locks }, configurable: true });
  let stored = { settings: { whitelist: ['localhost'], enabled: true } };
  const local = {
    get: async () => structuredClone(stored),
    set: async (data) => { stored = structuredClone(data); },
  };
  globalThis.chrome = { storage: { local } };
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else delete globalThis.navigator;
    delete globalThis.chrome;
  });
  return local;
}

test('同一基线的两个写入只允许一个成功，旧表单不能恢复已撤销的授权', async (t) => {
  mockStorage(t);
  const expected = await loadSettings();
  const revoked = saveSettings({ enabled: false, whitelist: [] }, { expected });
  const draft = saveSettings({ ...expected, minConfidence: 'high' }, { expected });
  await assert.rejects(draft, { name: 'SettingsConflictError' });
  const stored = await loadSettings();
  assert.equal(stored.enabled, false);
  assert.deepEqual(stored.whitelist, []);
  assert.deepEqual(stored, await revoked);
});

test('独立增量保存按顺序合并，保留之前设置', async (t) => {
  mockStorage(t);
  await Promise.all([saveSettings({ enabled: false }), saveSettings({ minConfidence: 'high' })]);
  const stored = await loadSettings();
  assert.equal(stored.enabled, false);
  assert.equal(stored.minConfidence, 'high');
  assert.deepEqual(stored.whitelist, ['localhost']);
});

test('写入失败后释放锁，原草稿可以重试', async (t) => {
  const local = mockStorage(t);
  const expected = await loadSettings();
  const write = local.set;
  local.set = async () => { throw new Error('存储失败'); };
  await assert.rejects(saveSettings({ whitelist: [] }, { expected }), /存储失败/);
  assert.deepEqual(await loadSettings(), expected);
  local.set = write;
  await saveSettings({ whitelist: [] }, { expected });
  assert.deepEqual((await loadSettings()).whitelist, []);
});
