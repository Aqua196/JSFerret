import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getTab, deleteTab, isLoaded, persistNow, schedulePersist, TabState } from '../../src/background/tab-state.js';
import { tabKey } from '../../src/shared/messages.js';

// 模拟 chrome.storage 在 API 调用时复制快照。显式放行读写，避免用延迟猜测执行顺序。
function mockSession(t) {
  const data = {};
  const session = {
    async get(key) { return { [key]: structuredClone(data[key]) }; },
    async set(items) { Object.assign(data, structuredClone(items)); },
    async remove(key) { delete data[key]; },
  };
  globalThis.chrome = { storage: { session } };
  t.after(async () => {
    await deleteTab(1);
    delete globalThis.chrome;
  });
  return { session, data };
}

function blockFirstCall(session, operation) {
  const original = session[operation];
  let calls = 0;
  let started, release, fail;
  const pending = new Promise((resolve) => { started = resolve; });
  const blocked = new Promise((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  session[operation] = async (input) => {
    calls++;
    if (calls > 1) return original(input);
    const copy = structuredClone(input);
    started();
    await blocked;
    return original(copy);
  };
  return { pending, release, fail, calls: () => calls };
}

test('关闭标签页时，在途读取和并发调用都不能把旧快照恢复到内存', async (t) => {
  const { session, data } = mockSession(t);
  data[tabKey(1)] = { tabId: 1, token: 'old-session', files: [{ status: 'ok' }] };
  const read = blockFirstCall(session, 'get');
  const old = Promise.allSettled([getTab(1), getTab(1)]);
  await read.pending;
  const closed = deleteTab(1);
  const reopened = getTab(1);
  read.release();
  assert.deepEqual((await old).map((r) => r.status), ['rejected', 'rejected']);
  await closed;
  const current = await reopened;
  assert.equal(current.token, null);
  assert.equal(current.files.length, 0);
  assert.equal(data[tabKey(1)], undefined);
  assert.equal(read.calls(), 2);
});

test('清空在途写入和排队写入，保存后恢复仍暂停且无旧数据', async (t) => {
  const { session, data } = mockSession(t);
  const tab = await getTab(1);
  tab.reset({ token: 'previous', documentId: 'doc' });
  tab.addFile({ id: 'file', url: 'https://local.test/file.js', kind: 'loaded', status: 'ok' });
  tab.frameOrigins.add('https://frame.test');
  tab.seen.add('inline:abcd:1234:16');
  const write = blockFirstCall(session, 'set');
  const first = persistNow(tab);
  await write.pending;
  const queued = persistNow(tab);
  tab.reset({ paused: true, documentId: 'doc' });
  const cleared = persistNow(tab);
  write.release();
  await Promise.all([first, queued, cleared]);
  assert.equal(write.calls(), 2);
  const saved = TabState.fromJSON(data[tabKey(1)]);
  assert.equal(saved.paused, true);
  assert.equal(saved.documentId, 'doc');
  assert.equal(saved.token, null);
  assert.equal(saved.frameOrigins.size, 0);
  assert.equal(saved.seen.size, 0);
  assert.equal(saved.files.length, 0);
});

test('关闭标签页会取消定时持久化，并在最后一次写入结束后删除结果', async (t) => {
  const { session, data } = mockSession(t);
  const tab = await getTab(1);
  const write = blockFirstCall(session, 'set');
  const first = persistNow(tab);
  await write.pending;
  schedulePersist(tab);
  const closed = deleteTab(1);
  assert.equal(isLoaded(tab), false);
  write.release();
  await Promise.all([first, closed]);
  await persistNow(tab);
  assert.equal(write.calls(), 1);
  assert.equal(data[tabKey(1)], undefined);
});

test('旧快照迟到的写入失败不能触发精简重试，清空结果仍能保存', async (t) => {
  const { session, data } = mockSession(t);
  const tab = await getTab(1);
  tab.reset({ token: 'previous', documentId: 'doc' });
  const write = blockFirstCall(session, 'set');
  const first = persistNow(tab);
  await write.pending;
  tab.reset({ paused: true, documentId: 'doc' });
  const cleared = persistNow(tab);
  write.fail(new Error('quota'));
  await Promise.all([first, cleared]);
  assert.equal(write.calls(), 2);
  assert.equal(data[tabKey(1)].paused, true);
});

test('写入配额不足时先精简，仍超限则删除旧记录并保留可见的失败状态', async (t) => {
  const { session, data } = mockSession(t);
  const tab = await getTab(1);
  tab.reset({ token: 'previous', documentId: 'doc' });
  tab.addFile({ id: 'file', url: 'https://local.test/file.js', kind: 'loaded', status: 'ok' });
  const set = session.set;
  let remaining = 1;
  session.set = async (items) => {
    if (remaining-- > 0) throw new Error('quota');
    await set(items);
  };
  await persistNow(tab);
  assert.equal(data[tabKey(1)].slim, true);
  remaining = 2;
  await persistNow(tab);
  const saved = data[tabKey(1)];
  assert.equal(saved.storageError, true);
  assert.equal(saved.token, null);
  assert.deepEqual(saved.files, []);
  assert.equal(tab.paused, true);
  assert.equal(tab.token, null);
});

test('存储持续报错时显式失败，删除旧数据后仍可再次清空', async (t) => {
  const { session, data } = mockSession(t);
  const tab = await getTab(1);
  await persistNow(tab);
  const set = t.mock.method(session, 'set', async () => { throw new Error('quota'); });
  await assert.rejects(persistNow(tab), /quota/);
  assert.equal(data[tabKey(1)], undefined);
  set.mock.restore();
  tab.reset({ paused: true });
  await persistNow(tab);
  assert.equal(data[tabKey(1)].paused, true);
});

for (const success of [true, false]) {
  test(`保存中途到期，${success ? '迟到的成功写入' : '配额失败后的精简重试'}不能留下过期数据`, async (t) => {
    const { session, data } = mockSession(t);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const tab = await getTab(1);
    tab.reset({ token: 'expired-token', documentId: 'doc', pageUrl: 'https://local.test/' });
    tab.deadline = now + 100;
    tab.addFile({ id: 'file', url: 'https://local.test/private.js', kind: 'loaded', status: 'ok' });
    const write = blockFirstCall(session, 'set');
    const pending = persistNow(tab);
    await write.pending;
    now = tab.deadline;
    if (success) write.release();
    else write.fail(new Error('quota'));
    await pending;
    const record = data[tabKey(1)];
    assert.equal(record.expired, true);
    assert.equal(record.paused, true);
    assert.equal(record.token, null);
    assert.equal(record.pageUrl, '');
    assert.deepEqual(record.files, []);
    assert.equal(tab.token, null);
    assert.equal(write.calls(), 2);
  });
}
