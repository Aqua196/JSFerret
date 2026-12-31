import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { allLoadedTabs, deleteTab, persistNow, schedulePersist, TabState } from '../../src/background/tab-state.js';
import { createPipeline } from '../../src/background/pipeline.js';
import { evaluateScope } from '../../src/core/scope.js';
import { normalizeSettings } from '../../src/core/settings.js';
import { parseSummary } from '../../src/core/summary.js';
import { MSG, tabKey } from '../../src/shared/messages.js';

const pageUrl = 'https://page.test/';
const settings = normalizeSettings({ whitelist: ['page.test', 'frame.test'] });

function snapshot(id) {
  const tab = new TabState(id);
  tab.reset({ documentId: `doc-${id}`, token: `session-${id}`, pageUrl, scope: evaluateScope(pageUrl, settings) });
  tab.addFile({ id: 'file', url: pageUrl + 'file.js', kind: 'loaded', status: 'ok' });
  return tab.toJSON();
}

function event() {
  return { addListener(fn) { this.fire = fn; } };
}

// 保留模拟 API 的实际副作用，只控制第一次调用完成的时机。
function holdFirstCall(t, api, method) {
  const original = api[method];
  let notify, release, fail;
  const started = new Promise((resolve) => { notify = resolve; });
  const pending = new Promise((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  let calls = 0;
  t.mock.method(api, method, async (...args) => {
    if (++calls === 1) {
      notify();
      await pending;
    }
    return original.apply(api, args);
  });
  return { started, release, fail, calls: () => calls };
}

// 通过真实 service worker 的消息入口同步启动和设置事件。所有浏览器调用都在本地模拟。
async function startWorker(t, data, initialSettings = settings, sessionOverrides = {}, tabsOverrides = {}, initialAlarms = []) {
  const messages = [];
  const badges = new Map();
  const alarms = new Map(initialAlarms);
  const readSettings = typeof initialSettings === 'function'
    ? initialSettings
    : async () => ({ settings: initialSettings });
  const getURL = (path) => `chrome-extension://local/${path}`;
  const session = {
    onChanged: event(),
    QUOTA_BYTES: 10 * 1024 * 1024,
    async getBytesInUse(key) {
      const keys = key === null ? Object.keys(data) : [key];
      return keys.reduce((size, name) => size + Buffer.byteLength(JSON.stringify(data[name]) || ''), 0);
    },
    async getKeys() { return Object.keys(data); },
    async get(key) { return key === null ? structuredClone(data) : { [key]: structuredClone(data[key]) }; },
    async set(items) { Object.assign(data, structuredClone(items)); },
    async remove(keys) {
      for (const key of [keys].flat()) delete data[key];
    },
    async clear() {
      for (const key of Object.keys(data)) delete data[key];
    },
    ...sessionOverrides,
  };
  globalThis.chrome = {
    storage: { session, local: { get: readSettings, onChanged: event() } },
    runtime: { id: 'local', getURL, onMessage: event(), onInstalled: event() },
    alarms: {
      onAlarm: event(),
      async getAll() { return [...alarms].map(([name, options]) => ({ name, ...options })); },
      async create(name, options) { alarms.set(name, options); },
      async clear(name) { return alarms.delete(name); },
    },
    tabs: {
      onRemoved: event(),
      onReplaced: event(),
      onUpdated: event(),
      async query() { return [{ id: 1 }, { id: 2 }]; },
      async sendMessage(tabId, message) { messages.push({ tabId, ...message }); },
      ...tabsOverrides,
    },
    action: {
      async setBadgeText({ tabId, text }) { badges.set(tabId, text); },
      async setBadgeBackgroundColor() {},
    },
    webNavigation: {
      onCommitted: event(),
      async getFrame({ tabId, frameId }) {
        return { documentLifecycle: 'active', documentId: frameId ? 'child' : `doc-${tabId}`, url: pageUrl };
      },
    },
  };
  t.after(async () => {
    await Promise.all(allLoadedTabs().map((tab) => deleteTab(tab.tabId)));
    delete globalThis.chrome;
  });
  await import(`../../src/background/service-worker.js?test=${encodeURIComponent(t.name)}`);
  function send(message, sender = {}) {
    return new Promise((resolve) => {
      if (!chrome.runtime.onMessage.fire(message, { id: 'local', ...sender }, resolve)) resolve(null);
    });
  }
  // 无来源的批次只等待后台就绪，不提前读取或缓存设置。
  const ready = () => send({ type: MSG.SCRIPTS });
  await ready();
  return {
    messages, badges, alarms, send, ready,
    popup: { url: getURL('src/popup/popup.html?tabId=1') },
    sessions: { url: getURL('src/sessions/sessions.html#list') },
    compare: { url: getURL('src/compare/compare.html?picker=1') },
  };
}

test('只有后台接收会话内容，通知只传规范标签页编号和空值', async (t) => {
  const { ready } = await startWorker(t, {});
  const sent = [];
  t.mock.method(BroadcastChannel.prototype, 'postMessage', function (data) {
    sent.push([this.name, data]);
  });
  const close = t.mock.method(BroadcastChannel.prototype, 'close');
  const change = { oldValue: snapshot(1), newValue: snapshot(2) };
  chrome.storage.session.onChanged.fire({
    'tab:0': change, 'tab:42': change, 'tab:01': change, 'tab:-1': change, 'tab:': change,
    'tab:9007199254740992': change, settings: change, quotaFixture: change,
  });
  chrome.storage.local.onChanged.fire({ settings: { oldValue: settings, newValue: { ...settings, other: 'ignored' } } });
  const frame = { tabId: 2, documentLifecycle: 'active', documentId: 'doc-2', url: 'https://outside.invalid' };
  chrome.webNavigation.onCommitted.fire({ ...frame, frameId: 1 });
  chrome.webNavigation.onCommitted.fire({ ...frame, frameId: 0, documentLifecycle: 'prerender' });
  chrome.webNavigation.onCommitted.fire({ ...frame, frameId: 0 });
  assert.deepEqual(sent, [[MSG.SESSION_CHANGED, 0], [MSG.SESSION_CHANGED, 42], [MSG.TAB_NAVIGATED, 2]]);
  chrome.storage.local.onChanged.fire({ settings: { oldValue: settings, newValue: { ...settings, enabled: false } } });
  await ready();
  assert.deepEqual(sent.slice(3), [[MSG.SESSIONS_INVALIDATED, null], [MSG.SETTINGS_CHANGED, null]]);
  assert.equal(close.mock.callCount(), sent.length);
});

test('通知失败仍会完成清理并关闭通道', async (t) => {
  const data = { [tabKey(1)]: snapshot(1) };
  const { send, popup } = await startWorker(t, data);
  const close = t.mock.method(BroadcastChannel.prototype, 'close');
  t.mock.method(console, 'warn', () => {});
  const post = t.mock.method(BroadcastChannel.prototype, 'postMessage', () => { throw new Error('通知失败'); });
  const result = await send({ type: MSG.CLEAR, tabId: 1, documentId: 'doc-1' }, popup);
  assert.ok(result.ok && data[tabKey(1)].paused && !data[tabKey(1)].files.length);
  assert.ok(post.mock.callCount() > 0);
  assert.equal(close.mock.callCount(), post.mock.callCount());
});

test('未授权页面导航、顶层和子页面初始化均不保留空会话或更新角标', async (t) => {
  const data = {};
  const { send, sessions, badges } = await startWorker(t, data, { ...settings, whitelist: [] });
  const writes = t.mock.method(chrome.storage.session, 'set');
  const top = { tab: { id: 1 }, frameId: 0, documentId: 'doc-1', url: pageUrl };
  chrome.webNavigation.onCommitted.fire({
    tabId: 1, frameId: 0, documentId: top.documentId, documentLifecycle: 'active', url: pageUrl,
  });
  await setImmediate();
  assert.equal((await send({ type: MSG.PAGE_INIT }, top)).enabled, false);
  for (const frameId of [1, 2, 3]) {
    const child = { ...top, frameId, documentId: 'child' };
    assert.equal((await send({ type: MSG.PAGE_INIT }, child)).enabled, false);
  }
  assert.deepEqual((await send({ type: MSG.SESSIONS }, sessions)).sessions, []);
  assert.equal(allLoadedTabs().length, 0);
  assert.equal(writes.mock.callCount(), 0);
  assert.deepEqual(data, {});
  assert.equal(badges.size, 0);
});

test('后台恢复时移除失效文档、关闭标签页和已撤权的快照', async (t) => {
  const data = {
    [tabKey(1)]: { ...snapshot(1), frameOrigins: ['https://removed.test'] },
    [tabKey(2)]: { ...snapshot(2), documentId: 'previous' },
    [tabKey(3)]: snapshot(3),
  };
  const { messages, badges } = await startWorker(t, data);
  assert.equal(data[tabKey(2)], undefined);
  assert.equal(data[tabKey(3)], undefined);
  assert.equal(data[tabKey(1)].paused, true);
  assert.deepEqual(data[tabKey(1)].files, []);
  assert.equal(badges.get(1), '');
  assert.ok(messages.some((m) => m.tabId === 1 && m.type === MSG.STOP));
});

test('后台重启后，撤权的跨源主动请求会使该页旧报告失效', async (t) => {
  const data = {};
  for (const [id, kind] of [[1, 'chunk'], [2, 'sourcemap']]) {
    const tab = TabState.fromJSON(snapshot(id));
    tab.addFile({ id: 'remote', kind, status: 'ok', url: 'https://removed.test/asset?private' });
    data[tabKey(id)] = tab.toJSON();
    assert.deepEqual(data[tabKey(id)].activeOrigins, ['https://removed.test']);
  }
  await startWorker(t, data, { ...settings, scopeMode: 'all', fetchChunks: true, parseSourcemap: true });
  for (const id of [1, 2]) {
    const saved = data[tabKey(id)];
    assert.equal(saved.paused, true);
    assert.equal(saved.token, null);
    assert.deepEqual(saved.files, []);
  }
});

test('旧快照缺少来源字段时仍核验保留的授权和文件来源', async (t) => {
  const data = { [tabKey(1)]: { ...snapshot(1), v: 2 }, [tabKey(2)]: snapshot(2) };
  for (const saved of Object.values(data)) delete saved.frameOrigins;
  data[tabKey(1)].activeOrigins = ['https://removed.test'];
  delete data[tabKey(2)].activeOrigins;
  data[tabKey(2)].files.push({
    id: 'other', kind: 'sourcemap', status: 'ok', url: 'https://removed.test/demo.js.map',
  });
  const { send, sessions } = await startWorker(t, data, { ...settings, scopeMode: 'all', parseSourcemap: true });
  for (const id of [1, 2]) {
    const saved = data[tabKey(id)];
    assert.equal(saved.paused, true);
    assert.equal(saved.token, null);
    assert.deepEqual(saved.files, []);
  }
  assert.deepEqual((await send({ type: MSG.SESSIONS }, sessions)).sessions, []);
});

test('恢复时文档标识相同但顶层来源变化，旧文件和令牌不带入新页面', async (t) => {
  const data = { [tabKey(1)]: { ...snapshot(1), pageUrl: 'https://frame.test' } };
  const { send, sessions } = await startWorker(t, data);
  assert.equal(data[tabKey(1)], undefined);
  assert.deepEqual((await send({ type: MSG.SESSIONS }, sessions)).sessions, []);
  const sender = { tab: { id: 1 }, frameId: 0, documentId: 'doc-1', url: pageUrl };
  const init = await send({ type: MSG.PAGE_INIT }, sender);
  assert.equal(init.enabled, true);
  assert.notEqual(init.token, 'session-1');
  assert.deepEqual(allLoadedTabs()[0].files, []);
});

test('启动时标签页枚举暂时失败，重试后清理过期记录并重设有效报告的闹钟', async (t) => {
  const data = {
    [tabKey(1)]: { ...snapshot(1), startedAt: Date.now() - 30 * 60000 },
    [tabKey(2)]: snapshot(2),
    [tabKey(3)]: snapshot(3),
  };
  let calls = 0;
  const tabs = {
    async query() {
      if (++calls === 1) throw new Error('暂时无法枚举标签页');
      return [{ id: 1 }, { id: 2 }, { id: 3, discarded: true }];
    },
  };
  const policy = { ...settings, retentionMinutes: 15 };
  const { send, sessions, alarms } = await startWorker(t, data, policy, {}, tabs);
  assert.equal(calls, 2);
  assert.equal(data[tabKey(1)].expired, true);
  assert.deepEqual(data[tabKey(1)].files, []);
  assert.equal(data[tabKey(2)].files.length, 1);
  assert.equal(data[tabKey(3)], undefined);
  assert.deepEqual([...alarms.values()], [{ when: data[tabKey(2)].startedAt + 15 * 60000 }]);
  const overview = await send({ type: MSG.SESSIONS }, sessions);
  assert.deepEqual(overview.sessions.map((row) => row.tabId), [2]);
});

test('启动时标签页持续无法枚举，仍按存储键核验每个文档并清除失效快照', async (t) => {
  const data = { [tabKey(1)]: { ...snapshot(1), documentId: 'old' }, [tabKey(2)]: snapshot(2) };
  const tabs = { async query() { throw new Error('无法枚举标签页'); } };
  const { send, sessions } = await startWorker(t, data, settings, {}, tabs);
  assert.equal(data[tabKey(1)], undefined);
  assert.equal(data[tabKey(2)].files.length, 1);
  const overview = await send({ type: MSG.SESSIONS }, sessions);
  assert.deepEqual(overview.sessions.map((row) => row.tabId), [2]);
});

test('被动模式下，内联 sourcemap 在多次序列化和后台重启后仍可保留', async (t) => {
  const passive = { ...settings, scopeMode: 'all', whitelist: [], parseSourcemap: true };
  const tab = TabState.fromJSON(snapshot(1));
  tab.scope = evaluateScope(pageUrl, passive);
  const from = tab.files[0].url;
  tab.addFile({
    id: 'file#inline-map', kind: 'sourcemap', status: 'ok',
    inlineMap: true, url: from + '#inline-sourcemap', from,
  });
  const saved = TabState.fromJSON(tab.toJSON()).toJSON();
  assert.deepEqual(saved.activeOrigins, []);
  const data = { [tabKey(1)]: saved };
  const { messages } = await startWorker(t, data, passive);
  assert.equal(data[tabKey(1)].files.length, 2);
  assert.equal(data[tabKey(1)].paused, false);
  assert.ok(!messages.some((m) => m.type === MSG.STOP));
});

test('后台中断的任务状态必须同步到弹窗读取的会话快照', async (t) => {
  const saved = snapshot(1);
  saved.files[0].status = 'running';
  saved.stats.pending = 1;
  const data = { [tabKey(1)]: saved };
  await startWorker(t, data);
  assert.equal(data[tabKey(1)].stats.pending, 0);
  assert.equal(data[tabKey(1)].files[0].status, 'error');
});

test('恢复当前版本的快照时，来源只保留协议和主机，清除额外的授权字段', async (t) => {
  const record = snapshot(1);
  record.pageUrl = pageUrl + 'fixture-private-path?x=fixture-query#fixture-fragment';
  record.scope.extra = 'fixture-scope';
  const data = { [tabKey(1)]: record, [tabKey(2)]: snapshot(2) };
  const { send, sessions } = await startWorker(t, data);
  const overview = await send({ type: MSG.SESSIONS }, sessions);
  assert.equal(overview.sessions.length, 2);
  assert.ok(overview.sessions.every((entry) => entry.origin === 'https://page.test'));
  assert.doesNotMatch(JSON.stringify({ overview, data }), /fixture-/);
});

test('旧版快照缺少来源地址或已经暂停时，后台恢复会清除残留数据', async (t) => {
  const data = {
    [tabKey(1)]: { ...snapshot(1), v: 2, pageUrl: '' },
    [tabKey(2)]: { ...snapshot(2), v: 2, paused: true },
  };
  await startWorker(t, data);
  for (const saved of Object.values(data)) {
    assert.deepEqual(saved.files, []);
    assert.equal(saved.token, null);
  }
});

test('撤销子页面授权仅清理受影响的标签页，停用总开关后清除剩余结果', async (t) => {
  const data = {
    [tabKey(1)]: { ...snapshot(1), frameOrigins: ['https://frame.test'] },
    [tabKey(2)]: snapshot(2),
  };
  const { ready, messages } = await startWorker(t, data);
  const next = { ...settings, whitelist: ['page.test'] };
  chrome.storage.local.onChanged.fire({ settings: { oldValue: settings, newValue: next } });
  await ready();
  assert.equal(data[tabKey(1)].paused, true);
  assert.equal(data[tabKey(1)].token, null);
  assert.equal(data[tabKey(2)].files.length, 1);
  assert.ok(!messages.some((m) => m.tabId === 2));
  chrome.storage.local.onChanged.fire({ settings: { oldValue: next, newValue: { ...next, enabled: false } } });
  await ready();
  assert.equal(data[tabKey(2)].paused, true);
  assert.deepEqual(data[tabKey(2)].files, []);
});

test('设置读取尚未完成时关闭总开关，迟到的旧设置不能再次授权', async (t) => {
  const { send } = await startWorker(t, {});
  let release;
  chrome.storage.local.get = () => new Promise((resolve) => { release = resolve; });
  const pending = send({ type: MSG.PAGE_INIT }, { tab: { id: 1 }, documentId: 'doc-1', frameId: 0, url: pageUrl });
  await setImmediate();
  chrome.storage.local.onChanged.fire({ settings: { oldValue: settings, newValue: { ...settings, enabled: false } } });
  release({ settings });
  assert.equal((await pending).enabled, false);
});

test('浏览器替换标签页时清理原页面，保留替换后的独立会话', async (t) => {
  const data = { [tabKey(1)]: snapshot(1), [tabKey(2)]: snapshot(2) };
  const { send, sessions } = await startWorker(t, data);
  chrome.tabs.onReplaced.fire(2, 1);
  await setImmediate();
  assert.equal(data[tabKey(1)], undefined);
  assert.equal(data[tabKey(2)].files.length, 1);
  assert.deepEqual(allLoadedTabs().map((tab) => tab.tabId), [2]);
  const overview = await send({ type: MSG.SESSIONS }, sessions);
  assert.deepEqual(overview.sessions.map((row) => row.tabId), [2]);
});

test('浏览器丢弃后台页时移除该页的会话，常规加载状态变更保留会话', async (t) => {
  const data = { [tabKey(1)]: snapshot(1), [tabKey(2)]: snapshot(2) };
  const { send, sessions } = await startWorker(t, data);
  chrome.tabs.onUpdated.fire(2, { status: 'loading' }, { id: 2, discarded: false });
  chrome.tabs.onUpdated.fire(1, { discarded: true }, { id: 1, discarded: true });
  await setImmediate();
  assert.equal(data[tabKey(1)], undefined);
  assert.equal(data[tabKey(2)].files.length, 1);
  assert.deepEqual(allLoadedTabs().map((tab) => tab.tabId), [2]);
  const overview = await send({ type: MSG.SESSIONS }, sessions);
  assert.deepEqual(overview.sessions.map((row) => row.tabId), [2]);
});

test('关闭标签页时删除暂时失败，在同一存储队列内重试后清除原报告', async (t) => {
  const data = { [tabKey(1)]: snapshot(1), [tabKey(2)]: snapshot(2) };
  const { send, sessions } = await startWorker(t, data);
  const remove = holdFirstCall(t, chrome.storage.session, 'remove');
  chrome.tabs.onRemoved.fire(1);
  await remove.started;
  assert.ok(!allLoadedTabs().some((tab) => tab.tabId === 1));
  remove.fail(new Error('删除暂时不可用'));
  await setImmediate();
  assert.equal(remove.calls(), 2);
  assert.equal(data[tabKey(1)], undefined);
  const overview = await send({ type: MSG.SESSIONS }, sessions);
  assert.deepEqual(overview.sessions.map((row) => row.tabId), [2]);
  assert.equal(overview.totalBytes, await chrome.storage.session.getBytesInUse(tabKey(2)));
});

test('子文档在下载前核验期间离开，迟到的旧帧信息不能启动请求', async (t) => {
  const { send, popup } = await startWorker(t, {});
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('测试期间禁止联网'); });
  const sender = { tab: { id: 1 }, frameId: 1, documentId: 'child', url: pageUrl };
  const { token } = await send({ type: MSG.PAGE_INIT }, sender);
  const [tab] = allLoadedTabs();
  const getFrame = chrome.webNavigation.getFrame;
  let release;
  let current = sender.documentId;
  chrome.webNavigation.getFrame = async (info) => {
    const frame = await getFrame(info);
    if (info.frameId !== sender.frameId) return frame;
    frame.documentId = current;
    // 消息接收阶段先正常核对，挂起任务开始后、实际下载前的复核。
    if (tab.files.length && !release) await new Promise((resolve) => { release = resolve; });
    return frame;
  };
  const batch = { type: MSG.SCRIPTS, token, external: [pageUrl + 'fixture.js'] };
  assert.equal((await send(batch, sender)).ok, true);
  await setImmediate();
  assert.equal(typeof release, 'function');
  current = 'next-child';
  chrome.webNavigation.onCommitted.fire({
    tabId: 1, frameId: 1, documentId: current, documentLifecycle: 'active', url: pageUrl,
  });
  release();
  await setImmediate();
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(tab.stats.pending, 0);
  assert.ok(!tab.files.some((file) => ['queued', 'running'].includes(file.status)));
  await send({ type: MSG.CLEAR, tabId: 1, documentId: 'doc-1' }, popup);
});

test('关页先于导航回调完成时，后台不能重建已删除的会话记录', async (t) => {
  const data = { [tabKey(1)]: snapshot(1) };
  await startWorker(t, data);
  chrome.webNavigation.getFrame = async () => null;
  chrome.webNavigation.onCommitted.fire({
    tabId: 1, frameId: 0, documentId: 'next', documentLifecycle: 'active', url: 'about:blank',
  });
  chrome.tabs.onRemoved.fire(1);
  await setImmediate();
  assert.equal(data[tabKey(1)], undefined);
  assert.equal(allLoadedTabs().length, 0);
});

test('新文档已提交但无法核对时，旧文档的授权和结果不再有效', async (t) => {
  const data = { [tabKey(1)]: snapshot(1) };
  await startWorker(t, data);
  chrome.webNavigation.getFrame = async () => null;
  chrome.webNavigation.onCommitted.fire({
    tabId: 1, frameId: 0, documentId: 'next', documentLifecycle: 'active', url: 'https://next.test/',
  });
  await setImmediate();
  const saved = data[tabKey(1)];
  assert.ok(!saved?.token);
  assert.ok(!saved?.files.length);
});

test('全清必须核对确认时的报告集合，拒绝旧列表与重复项且无部分清理', { timeout: 5000 }, async (t) => {
  const data = { [tabKey(1)]: snapshot(1), [tabKey(2)]: snapshot(2) };
  const { send, sessions, messages } = await startWorker(t, data);
  const [first, second] = (await send({ type: MSG.SESSIONS }, sessions)).sessions.map((s) => s.reportId);
  const clear = (expectedReports) => send({ type: MSG.CLEAR_ALL, expectedReports }, sessions);
  for (const list of [[], null, [first], [first, first], [first, 'old'], [first, second, 'extra']]) {
    const result = await clear(list);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'stale');
    assert.ok(Object.values(data).every((item) => item.token && item.files.length === 1));
  }
  assert.equal(messages.length, 0);
  const channel = new BroadcastChannel(MSG.SESSIONS_INVALIDATED);
  t.after(() => channel.close());
  const invalidated = new Promise((resolve) => {
    channel.onmessage = ({ data }) => resolve(data);
  });
  const closed = t.mock.method(BroadcastChannel.prototype, 'close');
  assert.deepEqual(await clear([second, first]), { ok: true, cleared: 2 });
  assert.ok(closed.mock.callCount() > 0);
  assert.equal(await invalidated, null);
});

test('清空完成后，先前正在核对文档的重扫请求不能恢复收集', async (t) => {
  const data = { [tabKey(1)]: snapshot(1) };
  const { send, popup, messages } = await startWorker(t, data);
  let release;
  const frame = await chrome.webNavigation.getFrame({ tabId: 1, frameId: 0 });
  t.mock.method(chrome.webNavigation, 'getFrame', () => new Promise((resolve) => { release = resolve; }), { times: 1 });
  const target = { tabId: 1, documentId: frame.documentId };
  const pending = send({ type: MSG.RESCAN, ...target }, popup);
  await setImmediate();
  assert.equal((await send({ type: MSG.CLEAR, ...target }, popup)).ok, true);
  release(frame);
  assert.equal((await pending).ok, false);
  assert.equal(data[tabKey(1)].paused, true);
  assert.ok(!messages.some((m) => m.type === MSG.RESEND));
});

test('弹窗清空后，同一文档和新子页面均无法恢复旧批次', async (t) => {
  const data = { [tabKey(1)]: snapshot(1) };
  const { send, popup } = await startWorker(t, data);
  const top = { tab: { id: 1 }, documentId: 'doc-1', frameId: 0, url: pageUrl };
  const child = { ...top, documentId: 'child', frameId: 1 };
  const clear = { type: MSG.CLEAR, tabId: 1, documentId: top.documentId };
  const previous = data[tabKey(1)].token;
  assert.equal(await send(clear, top), null);
  assert.equal((await send({ ...clear, documentId: 'previous' }, popup)).ok, false);
  assert.equal(data[tabKey(1)].files.length, 1);
  assert.equal((await send(clear, popup)).ok, true);
  for (const sender of [top, child]) {
    assert.equal((await send({ type: MSG.SCRIPTS, token: previous }, sender)).ok, false);
    assert.equal((await send({ type: MSG.PAGE_INIT }, sender)).enabled, false);
  }
  assert.deepEqual(data[tabKey(1)].files, []);
});

test('只有会话管理页和对比页能读取列表，仅会话管理页可清空全部标签页', async (t) => {
  const data = { [tabKey(1)]: snapshot(1), [tabKey(2)]: snapshot(2) };
  const { send, popup, sessions, compare, messages } = await startWorker(t, data);
  const overview = { type: MSG.SESSIONS };
  const clearAll = { type: MSG.CLEAR_ALL };
  const denied = [
    { tab: { id: 1 }, documentId: 'doc-1', frameId: 0, url: pageUrl },
    popup,
    { url: chrome.runtime.getURL('src/options/options.html') },
    { url: chrome.runtime.getURL('src/sessions/sessions.html.other') },
    { ...sessions, id: 'other-extension' },
  ];
  for (const sender of denied) {
    assert.equal(await send(overview, sender), null);
    assert.equal(await send(clearAll, sender), null);
  }
  const report = await send(overview, sessions);
  assert.equal(report.ok, true);
  assert.deepEqual(await send(overview, compare), report);
  assert.equal(await send(clearAll, compare), null);
  assert.equal(report.quotaBytes, chrome.storage.session.QUOTA_BYTES);
  assert.equal(report.totalBytes, await chrome.storage.session.getBytesInUse(null));
  assert.equal(report.sessions.length, 2);
  assert.doesNotMatch(JSON.stringify(report), /session-[12]|file\.js/);
  for (const entry of report.sessions) {
    assert.equal(entry.origin, 'https://page.test');
    assert.equal(entry.bytes, await chrome.storage.session.getBytesInUse(tabKey(entry.tabId)));
    assert.equal(entry.files, 1);
    assert.equal(entry.findings, 0);
  }
  assert.deepEqual(await send(clearAll, sessions), { ok: true, cleared: 2 });
  assert.deepEqual((await send(overview, sessions)).sessions, []);
  assert.deepEqual(await send(clearAll, sessions), { ok: true, cleared: 0 });
  assert.equal(messages.filter((m) => m.type === MSG.STOP).length, 2);
  for (const saved of Object.values(data)) {
    assert.equal(saved.paused, true);
    assert.deepEqual(saved.files, []);
  }
});

test('仅对比和会话管理页能按完整标识读取会话摘要，对比页无权清空或重扫', async (t) => {
  const data = { [tabKey(1)]: snapshot(1) };
  const { send, popup, sessions, compare } = await startWorker(t, data);
  const [row] = (await send({ type: MSG.SESSIONS }, compare)).sessions;
  const { tabId, documentId, reportId } = row;
  const read = { type: MSG.SESSION_SUMMARY, tabId, documentId, reportId };
  const denied = [
    {}, popup, { url: chrome.runtime.getURL('src/options/options.html') },
    { url: chrome.runtime.getURL('src/sessions/sessions.html.other') },
    { ...sessions, id: 'other-extension' },
    { tab: { id: 1 }, documentId, frameId: 0, url: pageUrl },
    { url: chrome.runtime.getURL('src/compare/compare.html.other') },
    { ...compare, id: 'other-extension' },
  ];
  for (const sender of denied) assert.equal(await send(read, sender), null);
  const invalid = [
    { tabId: undefined }, { tabId: -1 }, { tabId: 1.5 }, { tabId: '1' },
    { documentId: undefined }, { documentId: '' }, { documentId: 1 },
    { reportId: undefined }, { reportId: '' }, { reportId: 1 },
  ];
  for (const sender of [compare, sessions]) {
    for (const fields of invalid) assert.equal(await send({ ...read, ...fields }, sender), null);
    const reply = await send(read, sender);
    assert.equal(reply.ok, true);
    assert.ok(parseSummary(reply.summary));
    assert.doesNotMatch(reply.summary, /page\.test|file\.js|session-1|doc-1/);
  }
  for (const type of [MSG.CLEAR, MSG.RESCAN, MSG.VERIFY_REPORT]) {
    assert.equal(await send({ ...read, type }, compare), null);
  }
});

test('会话摘要只含匿名计数，置信度取自实际设置且不接受消息覆盖', async (t) => {
  const data = { [tabKey(1)]: snapshot(1) };
  const { send, compare } = await startWorker(t, data, { ...settings, minConfidence: 'high' });
  const [tab] = allLoadedTabs();
  tab.findings.set('private', {
    category: 'secret', value: 'fixture-sensitive', confidence: 'high',
    label: 'fixture-label', ruleId: 'fixture-rule', sources: [{ file: pageUrl + 'fixture-src.js' }],
  });
  tab.findings.set('ordinary', { category: 'api', value: '/fixture-path', confidence: 'low' });
  const [row] = (await send({ type: MSG.SESSIONS }, compare)).sessions;
  const { tabId, documentId, reportId } = row;
  const reply = await send({
    type: MSG.SESSION_SUMMARY, tabId, documentId, reportId, minConfidence: 'low',
  }, compare);
  assert.deepEqual(Object.keys(reply).sort(), ['ok', 'summary']);
  assert.equal(reply.ok, true);
  const summary = parseSummary(reply.summary);
  assert.ok(summary);
  assert.equal(summary.minConfidence, 'high');
  assert.equal(summary.counts.secret, 1);
  assert.equal(summary.counts.api, 0);
  assert.deepEqual(summary.confidence, { low: 0, medium: 0, high: 1 });
  assert.equal(summary.files.ok, 1);
  assert.doesNotMatch(reply.summary, /fixture-|page\.test|file\.js|doc-1|session-1/);
  assert.ok(!reply.summary.includes(reportId));
});

test('会话摘要逐项复核标签页、文档、报告、当前来源和有效期', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const data = { [tabKey(1)]: snapshot(1), [tabKey(2)]: snapshot(2) };
  const { send, compare } = await startWorker(t, data, { ...settings, retentionMinutes: 15 });
  const { sessions } = await send({ type: MSG.SESSIONS }, compare);
  const { tabId, documentId, reportId } = sessions.find((row) => row.tabId === 1);
  const second = sessions.find((row) => row.tabId === 2);
  const read = { type: MSG.SESSION_SUMMARY, tabId, documentId, reportId };
  for (const fields of [{ tabId: 3 }, { tabId: 2 }, { documentId: 'other' }, { reportId: second.reportId }]) {
    assert.deepEqual(await send({ ...read, ...fields }, compare), { ok: false });
  }
  assert.equal(allLoadedTabs().length, 2);
  const current = { documentLifecycle: 'active', documentId, url: pageUrl };
  for (const frame of [null, { ...current, documentId: 'other' }, { ...current, url: 'https://frame.test/' }]) {
    chrome.webNavigation.getFrame = async () => frame;
    assert.deepEqual(await send(read, compare), { ok: false });
  }
  chrome.webNavigation.getFrame = async () => current;
  assert.equal((await send(read, compare)).ok, true);
  now += 15 * 60000;
  assert.deepEqual(await send(read, compare), { ok: false });
});

test('正在核对文档的摘要请求迟于清空操作完成，拒绝返回旧报告', async (t) => {
  const data = { [tabKey(1)]: snapshot(1) };
  const { send, compare, popup } = await startWorker(t, data);
  const [row] = (await send({ type: MSG.SESSIONS }, compare)).sessions;
  const { tabId, documentId, reportId } = row;
  const lookup = holdFirstCall(t, chrome.webNavigation, 'getFrame');
  const pending = send({ type: MSG.SESSION_SUMMARY, tabId, documentId, reportId }, compare);
  await lookup.started;
  assert.equal((await send({ type: MSG.CLEAR, tabId, documentId }, popup)).ok, true);
  lookup.release();
  assert.deepEqual(await pending, { ok: false });
});

test('新发现的敏感值恰好在主机名中，合并写入前隐藏旧来源，写入后仍可核验统计', async (t) => {
  const data = {};
  const marker = 'fixture-private-marker';
  const origin = 'https://' + marker + '.page.test';
  const policy = { ...settings, whitelist: ['*.page.test'], localOnly: true };
  const { send, sessions, popup } = await startWorker(t, data, policy);
  const getFrame = chrome.webNavigation.getFrame;
  chrome.webNavigation.getFrame = async (info) => ({ ...await getFrame(info), url: origin + '/' });
  const sender = { tab: { id: 1 }, frameId: 0, documentId: 'doc-1', url: origin + '/' };
  const { token } = await send({ type: MSG.PAGE_INIT }, sender);
  const [tab] = allLoadedTabs();
  await persistNow(tab);
  assert.equal(data[tabKey(1)].pageUrl, origin);
  const pipeline = createPipeline({
    getSettings: async () => policy,
    getEngine: async () => ({
      analyze: () => ({
        findings: [{ category: 'secret', value: marker, confidence: 'high' }],
        stats: { droppedFindings: 0 },
      }),
    }),
    isCurrentDocument: async () => true,
  });
  await pipeline.handleScripts(tab, {
    inline: [{ text: marker, hash: 'abc:22' }],
    context: { frameId: 0, documentId: sender.documentId, topDocumentId: sender.documentId, frameUrl: sender.url },
  });
  const overview = await send({ type: MSG.SESSIONS }, sessions);
  assert.equal(overview.sessions[0].findings, 1);
  assert.equal(overview.sessions[0].origin, '');
  await persistNow(tab);
  const saved = data[tabKey(1)];
  assert.equal(saved.pageUrl, '');
  assert.doesNotMatch(JSON.stringify({ overview, saved }), /fixture-private-marker/);
  const verify = { type: MSG.VERIFY_REPORT, tabId: 1, documentId: sender.documentId, token };
  assert.deepEqual(await send(verify, popup), { ok: true });
  await send({ type: MSG.CLEAR, tabId: 1, documentId: sender.documentId }, popup);
});

test('普通报告仅在对应文档和本轮编号有效时通过核验，无需重读会话或设置', async (t) => {
  const data = { [tabKey(1)]: snapshot(1), [tabKey(2)]: snapshot(2) };
  const { send, popup } = await startWorker(t, data);
  const { tabId, documentId, reportId } = data[tabKey(1)];
  const verify = { type: MSG.VERIFY_REPORT, tabId, documentId, reportId };
  const read = t.mock.method(chrome.storage.session, 'get');
  const local = t.mock.method(chrome.storage.local, 'get');
  assert.deepEqual(await send(verify, popup), { ok: true });
  for (const change of [{ reportId: data[tabKey(2)].reportId }, { documentId: 'old' }, { tabId: 4 }, { reportId: undefined }]) {
    assert.deepEqual(await send({ ...verify, ...change }, popup), { ok: false });
  }
  assert.equal(read.mock.callCount(), 0);
  assert.equal(local.mock.callCount(), 0);
  const lookup = holdFirstCall(t, chrome.webNavigation, 'getFrame');
  const checking = send(verify, popup);
  await lookup.started;
  const [tab] = allLoadedTabs();
  tab.privacyLimited = true;
  lookup.release();
  assert.deepEqual(await checking, { ok: false });
  assert.deepEqual(await send({ ...verify, token: tab.token }, popup), { ok: true });
});

test('隐藏来源后，仅当前文档的弹窗可核验本轮报告，清空和到期立即失效', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const data = { [tabKey(1)]: snapshot(1), [tabKey(2)]: snapshot(2) };
  const { send, popup, sessions } = await startWorker(t, data, { ...settings, retentionMinutes: 15 });
  const verify = { type: MSG.VERIFY_REPORT, tabId: 1, documentId: 'doc-1', token: 'session-1' };
  assert.equal((await send(verify, popup)).ok, false);
  // 新批次已触发隐私保护，但合并写入尚未刷新上一个已保存的来源。
  for (const tab of allLoadedTabs()) tab.privacyLimited = true;
  const overview = await send({ type: MSG.SESSIONS }, sessions);
  assert.equal(overview.sessions.length, 2);
  assert.doesNotMatch(JSON.stringify(overview), /page\.test|session-[12]/);
  assert.deepEqual(await send(verify, popup), { ok: true });
  assert.equal(await send(verify, sessions), null);
  assert.equal(await send(verify, { url: pageUrl, tab: { id: 1 } }), null);
  assert.equal((await send({ ...verify, documentId: 'old' }, popup)).ok, false);
  assert.equal((await send({ ...verify, token: 'old' }, popup)).ok, false);
  const lookup = holdFirstCall(t, chrome.webNavigation, 'getFrame');
  const pending = send(verify, popup);
  await lookup.started;
  assert.equal((await send({ type: MSG.CLEAR, tabId: 1, documentId: 'doc-1' }, popup)).ok, true);
  lookup.release();
  assert.equal((await pending).ok, false);
  const second = { type: MSG.VERIFY_REPORT, tabId: 2, documentId: 'doc-2', token: 'session-2' };
  assert.equal((await send(second, popup)).ok, true);
  now += 15 * 60000;
  assert.equal((await send(second, popup)).ok, false);
});

test('全清使仍在核对文档的初始化请求失效，之后的主动重扫可恢复收集', async (t) => {
  const data = { [tabKey(2)]: snapshot(2) };
  const { send, sessions, popup } = await startWorker(t, data);
  const sender = { tab: { id: 1 }, documentId: 'doc-1', frameId: 0, url: pageUrl };
  const lookup = holdFirstCall(t, chrome.webNavigation, 'getFrame');
  const pending = send({ type: MSG.PAGE_INIT }, sender);
  await lookup.started;
  const clear = send({ type: MSG.CLEAR_ALL }, sessions);
  await setImmediate();
  lookup.release();
  assert.deepEqual(await clear, { ok: true, cleared: 1 });
  assert.equal((await pending).enabled, false);
  assert.ok(!allLoadedTabs().some((tab) => tab.token));
  assert.equal((await send({ type: MSG.RESCAN, tabId: 1, documentId: 'doc-1' }, popup)).ok, true);
  assert.ok((await send({ type: MSG.PAGE_INIT }, sender)).enabled);
});

test('全清使空白标签页上先发起的重扫失效', async (t) => {
  const data = { [tabKey(2)]: snapshot(2) };
  const { send, sessions, popup, messages } = await startWorker(t, data);
  const lookup = holdFirstCall(t, chrome.webNavigation, 'getFrame');
  const pending = send({ type: MSG.RESCAN, tabId: 1, documentId: 'doc-1' }, popup);
  await lookup.started;
  const clear = send({ type: MSG.CLEAR_ALL }, sessions);
  await setImmediate();
  lookup.release();
  assert.deepEqual(await clear, { ok: true, cleared: 1 });
  assert.equal((await pending).ok, false);
  assert.ok(!messages.some((m) => m.type === MSG.RESEND));
});

test('会话管理页仅可凭当前文档和报告标识清空单页，不能触发重新扫描', async (t) => {
  const data = { [tabKey(1)]: snapshot(1), [tabKey(2)]: snapshot(2) };
  const { send, sessions } = await startWorker(t, data);
  const overview = await send({ type: MSG.SESSIONS }, sessions);
  const { reportId } = overview.sessions.find((entry) => entry.tabId === 1);
  const clear = { type: MSG.CLEAR, tabId: 1, documentId: 'doc-1', reportId };
  assert.equal(await send({ ...clear, type: MSG.RESCAN }, sessions), null);
  assert.equal(await send({ ...clear, documentId: undefined }, sessions), null);
  assert.equal(await send({ ...clear, reportId: undefined }, sessions), null);
  assert.equal(await send({ ...clear, tabId: '1' }, sessions), null);
  assert.equal(await send(clear, { url: chrome.runtime.getURL('src/options/options.html') }), null);
  assert.equal((await send({ ...clear, documentId: 'previous' }, sessions)).ok, false);
  assert.equal(data[tabKey(1)].files.length, 1);
  assert.deepEqual(await send(clear, sessions), { ok: true, cleared: 1 });
  assert.equal(data[tabKey(1)].paused, true);
  assert.deepEqual(data[tabKey(1)].files, []);
  assert.equal(data[tabKey(2)].files.length, 1);
});

test('会话标识逐份独立且读取稳定，同一文档重扫后旧列表无法清空新报告', async (t) => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const data = { [tabKey(1)]: snapshot(1), [tabKey(2)]: snapshot(2) };
  const { send, sessions, popup } = await startWorker(t, data);
  async function reportIds() {
    const overview = await send({ type: MSG.SESSIONS }, sessions);
    return new Map(overview.sessions.map((row) => [row.tabId, row.reportId]));
  }
  const before = await reportIds();
  assert.equal(before.size, 2);
  for (const [id, value] of before) {
    assert.ok(typeof value === 'string' && value.length > 0);
    assert.notEqual(value, data[tabKey(id)].token);
  }
  assert.notEqual(before.get(1), before.get(2));
  assert.deepEqual(await reportIds(), before);
  const target = { tabId: 1, documentId: 'doc-1' };
  const clear = { type: MSG.CLEAR, ...target, reportId: before.get(1) };
  assert.equal((await send({ ...clear, reportId: before.get(2) }, sessions)).ok, false);
  assert.equal((await send({ type: MSG.RESCAN, ...target }, popup)).ok, true);
  const sender = { tab: { id: 1 }, documentId: target.documentId, frameId: 0, url: pageUrl };
  const { token } = await send({ type: MSG.PAGE_INIT }, sender);
  assert.equal((await send({ type: MSG.SCRIPTS, token, droppedFiles: 1 }, sender)).ok, true);
  await setImmediate();
  const after = await reportIds();
  assert.equal(after.size, 2);
  assert.notEqual(after.get(1), before.get(1));
  assert.equal(after.get(2), before.get(2));
  assert.equal((await send(clear, sessions)).ok, false);
  assert.deepEqual(await reportIds(), after);
  assert.equal((await send({ ...clear, reportId: after.get(1) }, sessions)).ok, true);
  assert.deepEqual(await reportIds(), new Map([[2, before.get(2)]]));
});

test('按最早的开始时间唤醒，清空后改为下一个期限，更新快照时间不延长报告寿命', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const data = {
    [tabKey(1)]: { ...snapshot(1), startedAt: now - 5 * 60000 },
    [tabKey(2)]: snapshot(2),
  };
  const { ready, alarms, send, sessions, badges, messages } = await startWorker(t, data, { ...settings, retentionMinutes: 15 });
  const first = now + 10 * 60000;
  assert.equal(alarms.size, 1);
  const [name] = alarms.keys();
  assert.equal(alarms.get(name).when, first);
  const overview = await send({ type: MSG.SESSIONS }, sessions);
  assert.equal(overview.sessions.find((s) => s.tabId === 1).expiresAt, first);
  now = first;
  chrome.alarms.onAlarm.fire({ name });
  await ready();
  assert.equal(data[tabKey(1)].expired, true);
  assert.equal(data[tabKey(1)].paused, true);
  assert.equal(data[tabKey(1)].pageUrl, '');
  assert.equal(data[tabKey(1)].token, null);
  assert.deepEqual(data[tabKey(1)].files, []);
  assert.ok(messages.some((msg) => msg.type === MSG.STOP && msg.tabId === 1));
  assert.equal(badges.get(1), '');
  assert.equal(data[tabKey(2)].files.length, 1);
  assert.equal(alarms.get(name).when, now + 5 * 60000);
  assert.equal((await send({ type: MSG.CLEAR_ALL }, sessions)).cleared, 1);
  assert.equal(alarms.size, 0);
});

test('创建旧闹钟的调用迟到，最终仍按最新的较短期限清理', async (t) => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const previous = { ...settings, retentionMinutes: 60 };
  const { ready, send, alarms } = await startWorker(t, {}, previous);
  const alarm = holdFirstCall(t, chrome.alarms, 'create');
  const pending = send({ type: MSG.PAGE_INIT }, { tab: { id: 1 }, documentId: 'doc-1', frameId: 0, url: pageUrl });
  await alarm.started;
  const next = { ...previous, retentionMinutes: 15 };
  chrome.storage.local.onChanged.fire({ settings: { oldValue: previous, newValue: next } });
  await setImmediate();
  alarm.release();
  await pending;
  await ready();
  assert.equal(alarms.size, 1);
  assert.equal([...alarms.values()][0].when, now + 15 * 60000);
});

test('首次创建闹钟暂时失败时自动重试，按原期限暂停当前文档', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(console, 'warn', () => {});
  const data = {};
  const { ready, send, alarms } = await startWorker(t, data, { ...settings, retentionMinutes: 15 });
  t.mock.method(chrome.alarms, 'create', async () => {
    throw new Error('浏览器闹钟暂时不可用');
  }, { times: 1 });
  const sender = { tab: { id: 1 }, documentId: 'doc-1', frameId: 0, url: pageUrl };
  assert.ok((await send({ type: MSG.PAGE_INIT }, sender)).enabled);
  await setImmediate();
  assert.equal(alarms.size, 1);
  const [name] = alarms.keys();
  now += 15 * 60000;
  assert.equal(alarms.get(name).when, now);
  chrome.alarms.onAlarm.fire({ name });
  await ready();
  assert.equal(data[tabKey(1)].expired, true);
  assert.equal(data[tabKey(1)].token, null);
  assert.equal((await send({ type: MSG.PAGE_INIT }, sender)).enabled, false);
});

test('后台重启立即清理过期的只读报告和缺失起点的旧快照', async (t) => {
  const data = {
    [tabKey(1)]: { ...snapshot(1), frozen: true, startedAt: Date.now() - 3600000 },
    [tabKey(2)]: { ...snapshot(2), startedAt: undefined },
  };
  const { alarms, send, sessions } = await startWorker(t, data, { ...settings, retentionMinutes: 60 });
  assert.ok(Object.values(data).every((state) => state.expired && !state.token && !state.files.length));
  assert.deepEqual((await send({ type: MSG.SESSIONS }, sessions)).sessions, []);
  assert.equal(alarms.size, 0);
});

test('设置初始化、读取和查询用量失败时，日志和界面回复只含固定提示', async (t) => {
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args));
  const fail = async () => { throw new Error('https://local-marker.invalid/private-settings'); };
  const { send, sessions } = await startWorker(t, {}, fail);
  await chrome.runtime.onInstalled.fire();
  const expected = { ok: false, error: '操作失败，请稍后重试。' };
  assert.deepEqual(await send({ type: MSG.SESSIONS }, sessions), expected);
  chrome.storage.local.get = async () => ({ settings });
  t.mock.method(chrome.storage.session, 'getBytesInUse', fail);
  assert.deepEqual(await send({ type: MSG.SESSIONS }, sessions), expected);
  assert.deepEqual(warnings, [
    ['[JSFerret] 初始化设置失败'],
    ['[JSFerret] 操作失败', MSG.SESSIONS],
    ['[JSFerret] 操作失败', MSG.SESSIONS],
  ]);
});

test('延迟保存和删除均失败时立即隐藏旧报告，只记录固定提示并重试清理', { timeout: 5000 }, async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const data = { [tabKey(1)]: snapshot(1) };
  const { alarms, ready, send, sessions } = await startWorker(t, data);
  const [tab] = allLoadedTabs();
  const fail = async () => { throw new Error('https://local-marker.invalid/private-storage'); };
  for (const method of ['set', 'remove']) t.mock.method(chrome.storage.session, method, fail, { times: 2 });
  const warning = new Promise((resolve) => t.mock.method(console, 'warn', (...args) => resolve(args)));
  schedulePersist(tab);
  assert.deepEqual(await warning, ['[JSFerret] 保存结果失败']);
  const overview = await send({ type: MSG.SESSIONS }, sessions);
  const [failed] = overview.sessions;
  assert.equal(failed.origin, '');
  assert.equal(failed.cleanupFailed, true);
  assert.equal(failed.files, 0);
  assert.equal(tab.token, null);
  assert.doesNotMatch(JSON.stringify(overview), /local-marker|page\.test|session-1/);
  assert.equal(data[tabKey(1)].files.length, 1);
  const [name] = alarms.keys();
  now += 60000;
  assert.equal(alarms.get(name).when, now);
  chrome.alarms.onAlarm.fire({ name });
  await ready();
  assert.ok(!data[tabKey(1)]?.token && !data[tabKey(1)]?.files.length);
  assert.deepEqual((await send({ type: MSG.SESSIONS }, sessions)).sessions, []);
});

test('设置持续无法读取时，已安排的清理仍按期重试，直到删除旧快照', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args));
  const data = { [tabKey(1)]: snapshot(1) };
  const fail = async () => { throw new Error('https://local-marker.invalid/private-cleanup'); };
  let writable = false;
  const { alarms, ready } = await startWorker(t, data, fail, {
    async set(items) {
      if (!writable) return fail();
      Object.assign(data, structuredClone(items));
    },
    async remove(key) {
      if (!writable) return fail();
      delete data[key];
    },
  });
  const [name] = alarms.keys();
  async function fire() {
    now += 60000;
    assert.equal(alarms.get(name)?.when, now);
    alarms.delete(name);
    chrome.alarms.onAlarm.fire({ name });
    await ready();
  }
  await fire();
  writable = true;
  assert.equal(data[tabKey(1)].files.length, 1);
  await fire();
  assert.ok(!data[tabKey(1)]?.token && !data[tabKey(1)]?.files.length);
  assert.equal(alarms.size, 0);
  assert.deepEqual(warnings, [['[JSFerret] 更新标签页状态失败'], ['[JSFerret] 更新标签页状态失败']]);
});

test('冷启动识别旧报告的清理标记，只处理匹配项并移除无主标记', async (t) => {
  const data = { [tabKey(1)]: snapshot(1), [tabKey(2)]: snapshot(2) };
  const { tabId, documentId, reportId } = data[tabKey(1)];
  const initialAlarms = [
    ['jsferret.cleanup.' + reportId, { periodInMinutes: 60 }],
    ['jsferret.cleanup.' + crypto.randomUUID(), { periodInMinutes: 60 }],
    ['other-alarm', { periodInMinutes: 15 }],
  ];
  const { send, popup, sessions, alarms } = await startWorker(t, data, settings, {}, {}, initialAlarms);
  assert.deepEqual(await send({ type: MSG.VERIFY_REPORT, tabId, documentId, reportId }, popup), { ok: false });
  assert.deepEqual((await send({ type: MSG.SESSIONS }, sessions)).sessions.map((entry) => entry.tabId), [2]);
  assert.ok(!data[tabKey(1)].files.length && !data[tabKey(1)].token && !data[tabKey(1)].pageUrl);
  assert.equal(data[tabKey(2)].files.length, 1);
  assert.deepEqual([...alarms.keys()], ['other-alarm']);
});

test('冷启动连续读取与删除失败时，保留清理标记并重试，其他报告照常可用', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(console, 'warn', () => {});
  const data = { [tabKey(1)]: snapshot(1), [tabKey(2)]: snapshot(2) };
  const { tabId, documentId, reportId } = data[tabKey(1)];
  const marker = 'jsferret.cleanup.' + reportId;
  let unavailable = true;
  const { ready, send, popup, sessions, alarms } = await startWorker(t, data, settings, {
    async get(key) {
      if (unavailable && key === tabKey(1)) throw new Error('读取失败');
      return { [key]: structuredClone(data[key]) };
    },
    async remove(key) {
      if (unavailable && key === tabKey(1)) throw new Error('删除失败');
      delete data[key];
    },
  }, {}, [[marker, { periodInMinutes: 60 }]]);
  assert.ok(alarms.has(marker));
  assert.equal(alarms.get('jsferret.expire')?.when, now + 60000);
  assert.deepEqual((await send({ type: MSG.SESSIONS }, sessions)).sessions.map((entry) => entry.tabId), [2]);
  unavailable = false;
  assert.deepEqual(await send({ type: MSG.VERIFY_REPORT, tabId, documentId, reportId }, popup), { ok: false });
  now += 60000;
  chrome.alarms.onAlarm.fire({ name: 'jsferret.expire' });
  await ready();
  assert.ok(!data[tabKey(1)]?.files.length && !data[tabKey(1)]?.token);
  assert.equal(data[tabKey(2)].files.length, 1);
  assert.equal(alarms.size, 0);
});

test('先前的写入迟到且后续清空失败，仅保留最后实际写入的随机编号', async (t) => {
  const data = { [tabKey(1)]: snapshot(1) };
  const { alarms, send, popup } = await startWorker(t, data);
  t.mock.method(console, 'warn', () => {});
  const [tab] = allLoadedTabs();
  const firstId = tab.reportId;
  const { tabId, documentId } = tab;
  tab.reset({ documentId, pageUrl, scope: evaluateScope(pageUrl, settings) });
  const write = holdFirstCall(t, chrome.storage.session, 'set');
  const saving = persistNow(tab);
  await write.started;
  const fail = async () => { throw new Error('https://local-marker.invalid/private'); };
  for (const operation of ['set', 'remove']) t.mock.method(chrome.storage.session, operation, fail, { times: 4 });
  const clear = () => send({ type: MSG.CLEAR, tabId, documentId }, popup);
  const clearing = clear();
  await setImmediate();
  write.release();
  await saving;
  assert.equal((await clearing).ok, false);
  const { reportId } = data[tabKey(1)];
  assert.notEqual(firstId, reportId);
  assert.notEqual(tab.reportId, reportId);
  assert.equal((await clear()).ok, false);
  const verify = { type: MSG.VERIFY_REPORT, tabId, documentId, reportId };
  assert.deepEqual(await send(verify, popup), { ok: false });
  assert.deepEqual([...alarms.keys()].sort(), ['jsferret.cleanup.' + reportId, 'jsferret.expire']);
  assert.equal((await clear()).ok, true);
  assert.equal(alarms.size, 0);
});

test('到期时写入和删除都失败，一分钟后重试清理并恢复下一份报告的到期时间', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args));
  const data = {
    [tabKey(1)]: { ...snapshot(1), startedAt: now - 5 * 60000 },
    [tabKey(2)]: snapshot(2),
  };
  const nextDeadline = now + 15 * 60000;
  const { alarms, ready, send, sessions } = await startWorker(t, data, { ...settings, retentionMinutes: 15 });
  const fail = async () => { throw new Error('https://local-marker.invalid/private-expiry'); };
  const writes = ['set', 'remove'].map((method) => t.mock.method(chrome.storage.session, method, fail));
  const [name] = alarms.keys();
  now += 10 * 60000;
  chrome.alarms.onAlarm.fire({ name });
  await ready();
  const pending = await send({ type: MSG.SESSIONS }, sessions);
  const failed = pending.sessions.find((row) => row.tabId === 1);
  assert.deepEqual(warnings, [['[JSFerret] 更新标签页状态失败']]);
  assert.doesNotMatch(JSON.stringify(failed), /local-marker|page\.test|session-1/);
  assert.equal(failed.cleanupFailed, true);
  assert.equal(failed.origin, '');
  assert.equal(data[tabKey(1)].files.length, 1);
  assert.equal(alarms.get(name).when, now + 60000);
  for (const method of writes) method.mock.restore();
  now += 60000;
  chrome.alarms.onAlarm.fire({ name });
  await ready();
  assert.ok(!data[tabKey(1)]?.token && !data[tabKey(1)]?.files.length);
  assert.equal(data[tabKey(2)].files.length, 1);
  assert.equal(alarms.get(name).when, nextDeadline);
  const overview = await send({ type: MSG.SESSIONS }, sessions);
  assert.deepEqual(overview.sessions.map((row) => row.tabId), [2]);
});

test('在合并写入时发现过期，存储不可用时也保留失败状态并重试清理', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(console, 'warn', () => {});
  const data = { [tabKey(1)]: snapshot(1) };
  const { alarms, ready, send, sessions } = await startWorker(t, data, { ...settings, retentionMinutes: 15 });
  const [tab] = allLoadedTabs();
  const fail = async () => { throw new Error('存储暂时不可用'); };
  const writes = ['set', 'remove'].map((method) => t.mock.method(chrome.storage.session, method, fail));
  now += 15 * 60000;
  await assert.rejects(persistNow(tab), /存储暂时不可用/);
  await setImmediate();
  assert.equal(tab.expired, true);
  assert.equal(tab.cleanupFailed, true);
  assert.equal(tab.token, null);
  assert.equal(data[tabKey(1)].files.length, 1);
  assert.equal(alarms.get('jsferret.expire').when, now + 60000);
  assert.ok(alarms.has('jsferret.cleanup.' + data[tabKey(1)].reportId));
  for (const method of writes) method.mock.restore();
  now += 60000;
  const [name] = alarms.keys();
  chrome.alarms.onAlarm.fire({ name });
  await ready();
  assert.ok(!data[tabKey(1)]?.token && !data[tabKey(1)]?.files.length);
  assert.deepEqual((await send({ type: MSG.SESSIONS }, sessions)).sessions, []);
  assert.equal(alarms.size, 0);
});

test('浏览器尚未触发闹钟时也拒绝过期批次，延长期限不能找回已到期的数据', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const data = { [tabKey(1)]: snapshot(1), [tabKey(2)]: snapshot(2) };
  const previous = { ...settings, retentionMinutes: 15 };
  const { send, ready, popup, alarms } = await startWorker(t, data, previous);
  const sender = { tab: { id: 1 }, documentId: 'doc-1', frameId: 0, url: pageUrl };
  now += 900000;
  const reply = await send({ type: MSG.SCRIPTS, token: 'session-1' }, sender);
  assert.equal(reply.ok, false);
  assert.equal(data[tabKey(1)].expired, true);
  assert.equal((await send({ type: MSG.PAGE_INIT }, sender)).enabled, false);
  const next = { ...settings, retentionMinutes: 240 };
  chrome.storage.local.onChanged.fire({ settings: { oldValue: previous, newValue: next } });
  await ready();
  assert.equal(data[tabKey(2)].expired, true);
  assert.equal(alarms.size, 0);
  assert.equal((await send({ type: MSG.RESCAN, tabId: 1, documentId: 'doc-1' }, popup)).ok, true);
  assert.equal(data[tabKey(1)].expired, false);
  assert.equal(data[tabKey(1)].startedAt, now);
  assert.equal([...alarms.values()][0].when, now + 240 * 60000);
});

test('缩短保留期限立即清除旧报告，保留时限内的页面', async (t) => {
  const data = {
    [tabKey(1)]: { ...snapshot(1), startedAt: Date.now() - 20 * 60000 },
    [tabKey(2)]: snapshot(2),
  };
  const { ready, alarms } = await startWorker(t, data);
  assert.equal(alarms.size, 0);
  const next = { ...settings, retentionMinutes: 15 };
  chrome.storage.local.onChanged.fire({ settings: { oldValue: settings, newValue: next } });
  await ready();
  assert.equal(data[tabKey(1)].expired, true);
  assert.equal(data[tabKey(2)].files.length, 1);
  assert.equal(alarms.size, 1);
  chrome.tabs.onRemoved.fire(2);
  await setImmediate();
  assert.equal(alarms.size, 0);
});

test('核对文档期间已经开启新一轮，旧清空请求不能暂停新会话', async (t) => {
  const data = { [tabKey(1)]: snapshot(1) };
  const { send, sessions, popup } = await startWorker(t, data);
  const [{ reportId }] = (await send({ type: MSG.SESSIONS }, sessions)).sessions;
  const frame = await chrome.webNavigation.getFrame({ tabId: 1, frameId: 0 });
  let release;
  t.mock.method(chrome.webNavigation, 'getFrame', () => new Promise((resolve) => { release = resolve; }), { times: 1 });
  const target = { tabId: 1, documentId: frame.documentId };
  const old = send({ type: MSG.CLEAR, ...target, reportId }, sessions);
  await setImmediate();
  assert.equal((await send({ type: MSG.RESCAN, ...target }, popup)).ok, true);
  release(frame);
  assert.equal((await old).ok, false);
  assert.equal(data[tabKey(1)].paused, false);
});

test('后台恢复时，曾经显式授权的外链来源撤权后立即清空，脱敏地址也能复核', async (t) => {
  const normal = snapshot(1);
  const redacted = snapshot(2);
  Object.assign(normal.files[0], { granted: true, url: 'https://removed.test/a.js' });
  Object.assign(redacted.files[0], { granted: true, url: '已脱敏', resourceOrigin: 'https://removed.test', redacted: true });
  const data = { [tabKey(1)]: normal, [tabKey(2)]: redacted };
  await startWorker(t, data);
  for (const record of Object.values(data)) {
    assert.ok(record.paused);
    assert.equal(record.files.length, 0);
  }
});

test('仅本地模式阻止旧联网会话恢复，重新启动后只授权内联收集', async (t) => {
  const data = { [tabKey(1)]: snapshot(1) };
  const local = { ...settings, localOnly: true, fetchChunks: true, parseSourcemap: true, guessSourcemap: true };
  const { send } = await startWorker(t, data, local);
  assert.equal(data[tabKey(1)].paused, true);
  const init = await send({ type: MSG.PAGE_INIT }, { tab: { id: 2 }, documentId: 'doc-2', frameId: 0, url: pageUrl });
  assert.ok(init.enabled && init.token && init.analyzeInline);
  assert.equal(init.analyzeExternal, false);
});

test('旧文档初始化的核对结果迟到时，不得回滚已经生效的新文档和令牌', async (t) => {
  const data = { [tabKey(1)]: snapshot(1) };
  const { send } = await startWorker(t, data);
  const old = await chrome.webNavigation.getFrame({ tabId: 1, frameId: 0 });
  const current = { ...old, documentId: 'new-doc', url: 'https://frame.test/' };
  let calls = 0;
  let release;
  chrome.webNavigation.getFrame = async () => {
    calls++;
    if (calls === 1) return old;
    if (calls === 2) return new Promise((resolve) => { release = resolve; });
    return current;
  };
  const sender = { tab: { id: 1 }, frameId: 0 };
  const pending = send({ type: MSG.PAGE_INIT }, { ...sender, ...old });
  await setImmediate();
  chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId: 0, ...current });
  await setImmediate();
  const latest = await send({ type: MSG.PAGE_INIT }, { ...sender, ...current });
  assert.ok(latest.enabled && latest.token);
  release(old);
  assert.equal((await pending).enabled, false);
  const [tab] = allLoadedTabs();
  assert.equal(tab.documentId, current.documentId);
  assert.equal(tab.token, latest.token);
});

test('重扫已清除旧数据但尚未发送新批次时，全清也必须暂停该文档', async (t) => {
  const data = { [tabKey(1)]: snapshot(1), [tabKey(2)]: snapshot(2) };
  const { send, popup, sessions } = await startWorker(t, data);
  let release;
  const sendMessage = chrome.tabs.sendMessage;
  chrome.tabs.sendMessage = async (tabId, message) => {
    if (message.type === MSG.RESEND) return new Promise((resolve) => { release = resolve; });
    return sendMessage(tabId, message);
  };
  const pending = send({ type: MSG.RESCAN, tabId: 1, documentId: 'doc-1' }, popup);
  await setImmediate();
  assert.equal(data[tabKey(1)].files.length, 0);
  assert.equal(data[tabKey(1)].token, null);
  assert.deepEqual(await send({ type: MSG.CLEAR_ALL }, sessions), { ok: true, cleared: 1 });
  release();
  await pending;
  const sender = { tab: { id: 1 }, frameId: 0, documentId: 'doc-1', url: pageUrl };
  assert.equal((await send({ type: MSG.PAGE_INIT }, sender)).enabled, false);
  assert.ok(data[tabKey(1)].paused && data[tabKey(2)].paused);
});

test('汇总存储占用期间标签页关闭，返回的会话摘要排除已清除的站点', async (t) => {
  const data = { [tabKey(1)]: snapshot(1) };
  const { send, sessions } = await startWorker(t, data);
  const getBytes = chrome.storage.session.getBytesInUse;
  let release;
  chrome.storage.session.getBytesInUse = async (key) => {
    if (key === null) return new Promise((resolve) => { release = resolve; });
    return getBytes(key);
  };
  const pending = send({ type: MSG.SESSIONS }, sessions);
  await setImmediate();
  chrome.tabs.onRemoved.fire(1);
  await setImmediate();
  assert.equal(data[tabKey(1)], undefined);
  release(0);
  assert.deepEqual((await pending).sessions, []);
});

test('恢复时设置首次读取失败，重试后不能暴露已经撤权的站点', async (t) => {
  const data = { [tabKey(1)]: snapshot(1) };
  let attempts = 0;
  t.mock.method(console, 'warn', () => {});
  const { send, sessions } = await startWorker(t, data, async () => {
    if (++attempts === 1) throw new Error('设置暂时不可用');
    return { settings: { ...settings, whitelist: [] } };
  });
  assert.deepEqual((await send({ type: MSG.SESSIONS }, sessions)).sessions, []);
  assert.ok(!data[tabKey(1)]?.token && !data[tabKey(1)]?.files.length);
});

test('恢复时连续读取设置失败，清理未核验的数据，读取恢复后旧报告也不能出现', async (t) => {
  const data = { [tabKey(1)]: snapshot(1) };
  t.mock.method(console, 'warn', () => {});
  const { send, sessions } = await startWorker(t, data, async () => {
    throw new Error('设置不可用');
  });
  assert.ok(!data[tabKey(1)]?.token && !data[tabKey(1)]?.files.length);
  chrome.storage.local.get = async () => ({ settings });
  assert.deepEqual((await send({ type: MSG.SESSIONS }, sessions)).sessions, []);
});

test('单个标签页的会话读取暂时失败，重试后保留报告，全清时也能覆盖该页', async (t) => {
  const data = { [tabKey(1)]: snapshot(1), [tabKey(2)]: snapshot(2) };
  let attempts = 0;
  t.mock.method(console, 'warn', () => {});
  const { send, sessions } = await startWorker(t, data, settings, {
    async get(key) {
      if (key === tabKey(1) && ++attempts === 1) throw new Error('读取暂时失败');
      return key === null ? structuredClone(data) : { [key]: structuredClone(data[key]) };
    },
  });
  const overview = await send({ type: MSG.SESSIONS }, sessions);
  assert.deepEqual(overview.sessions.map((row) => row.tabId).sort(), [1, 2]);
  assert.deepEqual(await send({ type: MSG.CLEAR_ALL }, sessions), { ok: true, cleared: 2 });
  assert.ok(Object.values(data).every((saved) => !saved.token && !saved.files.length));
});

test('单个标签页持续无法读取，清除未核验的记录并保留其他标签页', async (t) => {
  const data = { [tabKey(1)]: snapshot(1), [tabKey(2)]: snapshot(2) };
  t.mock.method(console, 'warn', () => {});
  const { send, sessions } = await startWorker(t, data, settings, {
    async get(key) {
      if (key === tabKey(1)) throw new Error('此会话不可读取');
      return key === null ? structuredClone(data) : { [key]: structuredClone(data[key]) };
    },
  });
  assert.ok(!data[tabKey(1)]?.token && !data[tabKey(1)]?.files.length);
  assert.equal(data[tabKey(2)].files.length, 1);
  const overview = await send({ type: MSG.SESSIONS }, sessions);
  assert.deepEqual(overview.sessions.map((row) => row.tabId), [2]);
  assert.equal((await send({ type: MSG.CLEAR_ALL }, sessions)).ok, true);
  assert.ok(Object.values(data).every((saved) => !saved.token && !saved.files.length));
});

test('会话键枚举持续失败时，清空全部仍能覆盖存储中的每个标签页', async (t) => {
  const data = { [tabKey(1)]: snapshot(1), [tabKey(2)]: snapshot(2) };
  t.mock.method(console, 'warn', () => {});
  const { send, sessions } = await startWorker(t, data, settings, {
    async getKeys() { throw new Error('无法枚举会话键'); },
  });
  assert.equal((await send({ type: MSG.CLEAR_ALL }, sessions)).ok, true);
  assert.ok(Object.values(data).every((saved) => !saved.token && !saved.files.length));
  assert.deepEqual((await send({ type: MSG.SESSIONS }, sessions)).sessions, []);
});

test('会话键和全量快照同时读失败时，全清覆盖尚未加载的报告', async (t) => {
  const data = { [tabKey(1)]: snapshot(1), [tabKey(2)]: snapshot(2) };
  t.mock.method(console, 'warn', () => {});
  const { send, sessions } = await startWorker(t, data, settings, {
    async getKeys() { throw new Error('无法枚举会话键'); },
    async get(key) {
      if (key === null) throw new Error('无法读取全量快照');
      return { [key]: structuredClone(data[key]) };
    },
  });
  assert.equal((await send({ type: MSG.CLEAR_ALL }, sessions)).ok, true);
  assert.ok(Object.values(data).every((saved) => !saved.token && !saved.files.length));
  assert.deepEqual((await send({ type: MSG.SESSIONS }, sessions)).sessions, []);
  // 已关闭页面的残留记录无法通过 tabs.query 找到，必须在枚举恢复后核对。
  data[tabKey(3)] = snapshot(3);
  assert.equal((await send({ type: MSG.CLEAR_ALL }, sessions)).ok, false);
  chrome.storage.session.getKeys = async () => Object.keys(data);
  assert.equal((await send({ type: MSG.CLEAR_ALL }, sessions)).ok, true);
  assert.equal(data[tabKey(3)], undefined);
});

test('启动时存储和标签页均无法枚举，未核验的记录暂停，一分钟后恢复并复核授权', async (t) => {
  let now = Date.now();
  let unavailable = true;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(console, 'warn', () => {});
  const data = {
    [tabKey(1)]: { ...snapshot(1), frameOrigins: ['https://removed.test'] },
    [tabKey(2)]: snapshot(2),
  };
  const storage = {
    async getKeys() {
      if (unavailable) throw new Error('会话键不可枚举');
      return Object.keys(data);
    },
    async get(key) {
      if (unavailable && key === null) throw new Error('全量快照不可读');
      return key === null ? structuredClone(data) : { [key]: structuredClone(data[key]) };
    },
  };
  const tabs = {
    async query() {
      if (unavailable) throw new Error('标签页不可枚举');
      return [{ id: 1 }, { id: 2 }];
    },
  };
  const { send, sessions, ready, alarms } = await startWorker(t, data, settings, storage, tabs);
  const sender = { tab: { id: 1 }, frameId: 0, documentId: 'doc-1', url: pageUrl };
  assert.equal((await send({ type: MSG.PAGE_INIT }, sender)).enabled, false);
  assert.equal((await send({ type: MSG.SCRIPTS, token: 'session-1' }, sender)).ok, false);
  assert.ok(!allLoadedTabs().some((tab) => tab.token === 'session-1'));
  assert.deepEqual([...alarms.values()], [{ when: now + 60000 }]);
  const [name] = alarms.keys();
  unavailable = false;
  now += 60000;
  chrome.alarms.onAlarm.fire({ name });
  await ready();
  assert.ok(!data[tabKey(1)]?.token && !data[tabKey(1)]?.files.length);
  assert.equal(data[tabKey(2)].files.length, 1);
  const overview = await send({ type: MSG.SESSIONS }, sessions);
  assert.deepEqual(overview.sessions.map((row) => row.tabId), [2]);
  assert.equal(alarms.size, 0);
});

test('读取单个会话期间关页，迟到的读取失败不能触发重试或重新建立会话', async (t) => {
  const data = {};
  t.mock.method(console, 'warn', () => {});
  const { send } = await startWorker(t, data);
  const read = holdFirstCall(t, chrome.storage.session, 'get');
  const pending = send({ type: MSG.PAGE_INIT }, { tab: { id: 1 }, documentId: 'doc-1', frameId: 0, url: pageUrl });
  await read.started;
  chrome.tabs.onRemoved.fire(1);
  read.fail(new Error('读取时已关闭'));
  assert.ok(!(await pending).enabled);
  await setImmediate();
  assert.equal(read.calls(), 1);
  assert.equal(allLoadedTabs().length, 0);
  assert.equal(data[tabKey(1)], undefined);
});

test('全清遇到写入和删除同时失败，存储恢复后的重试仍清理原报告', async (t) => {
  const data = { [tabKey(1)]: snapshot(1) };
  t.mock.method(console, 'warn', () => {});
  const { send, sessions } = await startWorker(t, data);
  const fail = async () => { throw new Error('会话存储不可写'); };
  const writes = ['set', 'remove', 'clear'].map((method) => t.mock.method(chrome.storage.session, method, fail));
  const clear = { type: MSG.CLEAR_ALL };
  const first = await send(clear, sessions);
  for (const method of writes) method.mock.restore();
  assert.equal(first.ok, false);
  assert.equal(data[tabKey(1)].files.length, 1);
  const overview = await send({ type: MSG.SESSIONS }, sessions);
  assert.equal(overview.sessions.length, 1);
  assert.equal(overview.sessions[0].cleanupFailed, true);
  assert.doesNotMatch(JSON.stringify(overview), /page\.test|session-1/);
  assert.equal((await send(clear, sessions)).ok, true);
  assert.ok(!data[tabKey(1)]?.token && !data[tabKey(1)]?.files.length);
  assert.deepEqual((await send({ type: MSG.SESSIONS }, sessions)).sessions, []);
});
