import { MSG, tabKey } from '../../src/shared/messages.js';

// 仅操作本次 Playwright 创建的临时浏览器配置。通过 Chromium 实际终止后台，
// 再由扩展页面消息唤醒，验证 storage.session 足以恢复脱敏后的状态。
async function restartWorker(context, sessions, extension, waitUntil) {
  const cdp = await context.newCDPSession(sessions);
  const versions = new Map();
  const stopped = new Set();
  cdp.on('ServiceWorker.workerVersionUpdated', ({ versions: events }) => {
    for (const version of events) {
      if (version.scriptURL === extension + '/src/background/service-worker.js') {
        versions.set(version.versionId, version.runningStatus);
        // 存储通知可能在下一次轮询前就唤醒后台，保留 stopWorker 之后收到的停止事件。
        if (version.runningStatus === 'stopped') stopped.add(version.versionId);
      }
    }
  });
  try {
    await cdp.send('ServiceWorker.enable');
    const [versionId] = await waitUntil(() => [...versions].find(([, status]) => status === 'running'), '取得当前后台版本');
    stopped.delete(versionId);
    await cdp.send('ServiceWorker.stopWorker', { versionId });
    await waitUntil(() => stopped.has(versionId), '后台已停止');
    const response = await sessions.evaluate((type) => chrome.runtime.sendMessage({ type }), MSG.SESSIONS);
    await waitUntil(() => versions.get(versionId) === 'running', '后台已唤醒');
    return response;
  } finally {
    await cdp.detach();
  }
}

// 只延迟当前管理页的摘要回复。授权变动后，旧响应和读取失败都不能恢复站点信息。
async function checkSessionInvalidation(sessions, check) {
  const original = await sessions.evaluate(async () => (await chrome.storage.local.get('settings')).settings);
  try {
    await sessions.evaluate(async (settings) => {
      const replies = [];
      window.sessionReplies = replies;
      chrome.runtime.sendMessage = () => new Promise((resolve) => replies.push(resolve));
      document.getElementById('site-search').value = 'localhost';
      document.getElementById('btn-refresh').click();
      await chrome.storage.local.set({ settings: { ...settings, blacklist: [...settings.blacklist, 'unused.invalid'] } });
    }, original);
    await sessions.waitForFunction(() => window.sessionReplies.length >= 2);
    await sessions.evaluate(() => window.sessionReplies[0]({
      ok: true, sessions: [{ origin: 'https://stale.invalid', tabId: 1 }], totalBytes: 10, quotaBytes: 100,
    }));
    const cleared = () => sessions.evaluate(() =>
      !document.querySelector('#session-list tr') && !document.getElementById('site-search').value &&
      !document.getElementById('meter').hasAttribute('aria-valuetext') && document.getElementById('btn-clear-all').disabled);
    check('会话管理：设置变动后立即清空旧站点，忽略迟到的摘要', await cleared());
    await sessions.evaluate(() => window.sessionReplies.forEach((resolve) => resolve({ ok: false })));
    await sessions.waitForSelector('#error:not(:empty)');
    check('会话管理：读取失败后清除搜索词和用量', await cleared());
  } finally {
    await sessions.evaluate((settings) => chrome.storage.local.set({ settings }), original);
    await sessions.reload();
  }
}

async function checkPageIsolation({ popup, sessions, opts, tabId, check }) {
  const isolated = (page, settings) => page.evaluate((settings) =>
    !chrome.runtime.onMessage.hasListeners() && !chrome.webNavigation.onCommitted.hasListeners() &&
    !chrome.storage.session.onChanged.hasListeners() && !chrome.storage.onChanged.hasListeners() &&
    chrome.storage.local.onChanged.hasListeners() === settings, settings);
  check('设置、会话和报告页只订阅所需通知，避开其他标签页的快照与导航地址',
    await isolated(opts, true) && await isolated(sessions, false) && await isolated(popup, true));
  await Promise.all([popup, sessions].map((page) => page.emulateMedia({ media: 'print' })));
  check('打印时隐藏会话、来源和报告，页面标题不带站点', await popup.title() === 'JSFerret' &&
    await popup.isHidden('#site-host') && await popup.isHidden('#list') && await sessions.isHidden('#session-list'));
  await Promise.all([popup, sessions].map((page) => page.emulateMedia({ media: 'screen' })));

  // 同一通道先通知其他标签，随后通知本页。只延迟本页读取的响应，模拟返回前进入页面缓存。
  await popup.evaluate(({ type, tabId }) => {
    const read = chrome.storage.session.get.bind(chrome.storage.session);
    const pending = [];
    window.readKeys = [];
    chrome.storage.session.get = (key) => {
      window.readKeys.push(key);
      const result = read(key);
      return new Promise((resolve) => pending.push(async () => resolve(await result)));
    };
    window.releaseReads = async () => {
      chrome.storage.session.get = read;
      await Promise.all(pending.map((release) => release()));
    };
    const channel = new BroadcastChannel(type);
    channel.postMessage(tabId + 1);
    channel.postMessage(tabId);
    channel.close();
  }, { type: MSG.SESSION_CHANGED, tabId });
  await popup.waitForFunction(() => window.readKeys.length);
  check('弹窗只重读目标标签的单个存储项', await popup.evaluate((key) =>
    window.readKeys.length === 1 && window.readKeys[0] === key, tabKey(tabId)));
  const transition = (event) => Promise.all([popup, sessions].map((page) =>
    page.evaluate((name) => window.dispatchEvent(new PageTransitionEvent(name, { persisted: true })), event)));
  await transition('pagehide');
  await popup.evaluate(() => window.releaseReads());
  check('页面离开后清除旧内容，迟到的读取不能再显示站点和报告',
    await isolated(popup, false) && !await popup.locator('.row').count() && !await popup.inputValue('#export-base') &&
    !await popup.textContent('#site-host') && !await sessions.locator('#session-list tr').count() &&
    !await sessions.innerText('#usage') && await popup.isDisabled('#btn-export'));
  await transition('pageshow');
  await sessions.waitForSelector(`[data-tab-id="${tabId}"]`);
  await popup.waitForSelector('#btn-export:enabled');
  check('缓存页面重新显示时恢复监听，并重新核对原标签页', await isolated(popup, true) &&
    await popup.textContent('#site-host') === 'localhost' && await popup.isVisible('#list'));

  // 临时移除再还原本轮测试快照，覆盖直接写入 storage.session 的通知路径。
  const key = tabKey(tabId);
  const saved = await popup.evaluate((key) => chrome.storage.session.get(key), key);
  try {
    await popup.evaluate((key) => chrome.storage.session.remove(key), key);
    await popup.waitForSelector('#list', { state: 'hidden' });
    check('直接删除快照后同时隐藏站点和导出前缀', !await popup.getAttribute('#site-host', 'title') &&
      !await popup.inputValue('#export-base') && await popup.isDisabled('#btn-export'));
  } finally {
    await popup.evaluate((saved) => chrome.storage.session.set(saved), saved);
  }
  await popup.waitForSelector('#btn-export:enabled');
  check('写回同一份有效快照后自动恢复', await popup.textContent('#site-host') === 'localhost');
}

// 在单独的合成标签页中拒绝写入和删除。其余标签继续使用真实存储，复用下方的后台重启。
async function checkCleanupFailure({ context, extension, sessions, waitUntil, check }) {
  const page = await context.newPage();
  const popup = await context.newPage();
  try {
    await page.route('**/*', (route) => route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><script type="application/json">{"fixture":"storage failure"}</script>',
    }));
    await page.goto('http://localhost/cleanup-failure');
    const tabId = await sessions.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url).id, page.url());
    const key = tabKey(tabId);
    const snapshot = () => sessions.evaluate(async (key) => (await chrome.storage.session.get(key))[key], key);
    await popup.goto(`${extension}/src/popup/popup.html?tabId=${tabId}`);
    await popup.waitForSelector('#btn-export:enabled');
    const { documentId, reportId } = await snapshot();
    const hidden = () => popup.evaluate(() => !document.getElementById('site-host').title &&
      document.getElementById('list').hidden && !document.getElementById('export-base').value &&
      document.getElementById('btn-export').disabled);
    const marker = () => sessions.evaluate((id) => chrome.alarms.get('jsferret.cleanup.' + id), reportId);
    const worker = context.serviceWorkers().find((w) => w.url() === extension + '/src/background/service-worker.js');
    await worker.evaluate((key) => {
      const area = chrome.storage.session;
      const { set, remove } = area;
      const fail = async () => { throw new Error('https://local-marker.invalid/private'); };
      area.set = (items) => Object.hasOwn(items, key) ? fail() : set.call(area, items);
      area.remove = (keys) => [keys].flat().includes(key) ? fail() : remove.call(area, keys);
      self.restoreStorage = () => { Object.assign(area, { set, remove }); };
    }, key);
    try {
      const response = await popup.evaluate((message) => chrome.runtime.sendMessage(message),
        { type: MSG.CLEAR, tabId, documentId });
      await popup.waitForSelector('#list', { state: 'hidden' });
      check('写删同时失败时清空界面，保留随机标记并隐藏错误原文', response?.ok === false &&
        !JSON.stringify(response).includes('local-marker') && await hidden() && !!await marker());
      await popup.reload();
      await popup.waitForFunction(() => document.getElementById('notice').textContent.includes('核验失败'));
      check('重新打开时拒绝仍在存储中的旧报告', (await snapshot()).reportId === reportId && await hidden());
    } finally {
      await worker.evaluate(() => { self.restoreStorage(); delete self.restoreStorage; });
    }
    const overview = await restartWorker(context, sessions, extension, waitUntil);
    const saved = await snapshot();
    await popup.waitForFunction(() => document.getElementById('scope-pill').textContent === '已暂停');
    check('重启后清除对应旧报告，随后撤销标记', overview.ok && !overview.sessions.some((s) => s.tabId === tabId) &&
      !saved.files.length && !saved.token && !saved.pageUrl && !await marker() && await hidden());
    return overview;
  } finally {
    await Promise.all([page.close(), popup.close()]);
  }
}

export async function checkLifecycle({ context, extension, tabId, popup, opts, waitUntil, check, protectedText }) {
  const sessions = await context.newPage();
  await sessions.goto(extension + '/src/sessions/sessions.html');
  await sessions.waitForSelector(`[data-tab-id="${tabId}"]`);
  await checkSessionInvalidation(sessions, check);
  await sessions.waitForSelector(`[data-tab-id="${tabId}"]`);
  const key = tabKey(tabId);
  const snapshot = () => popup.evaluate(async (key) => (await chrome.storage.session.get(key))[key], key);
  const before = await snapshot();
  const overview = await checkCleanupFailure({ context, extension, sessions, waitUntil, check });
  const frozen = await snapshot();
  await popup.waitForFunction(() => document.getElementById('scope-pill').textContent === '只读');
  check('后台重启：中止含敏感项的会话，并可读取脱敏报告', overview.ok && frozen.frozen && !frozen.token &&
    frozen.findings.length === before.findings.length && frozen.files.length === before.files.length &&
    protectedText(JSON.stringify(frozen)) && protectedText(await popup.content()));
  check('后台重启：会话管理只读状态与弹窗一致', overview.sessions.find((s) => s.tabId === tabId)?.frozen &&
    !await popup.isDisabled('#btn-rescan') && !await popup.isDisabled('#btn-export'));
  await checkPageIsolation({ popup, sessions, opts, tabId, check });

  // 只在测试快照中回拨起点。保留真实设置、闹钟和后台清理入口，测试无需等待 15 分钟。
  await popup.evaluate(async (key) => {
    const area = chrome.storage.session;
    const saved = (await area.get(key))[key];
    saved.startedAt = Date.now() - 15 * 60000 + 4500;
    await area.set({ [key]: saved });
    const { settings } = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({ settings: { ...settings, retentionMinutes: 15 } });
  }, key);
  const pending = await restartWorker(context, sessions, extension, waitUntil);
  const target = pending.sessions.find((session) => session.tabId === tabId);
  const alarm = await popup.evaluate(() => chrome.alarms.get('jsferret.expire'));
  check('按本轮分析的起始时间恢复自动清理期限', target?.expiresAt > Date.now() &&
    Math.abs(alarm?.scheduledTime - target.expiresAt) < 100);
  await sessions.close();
  await waitUntil(async () => (await snapshot())?.expired, '真实闹钟清理到期会话', 12000);
  const expired = await snapshot();
  await popup.waitForFunction(() => document.getElementById('notice').textContent.includes('已到期'));
  check('到期彻底清空并暂停，打开的报告同时失效', expired.paused && !expired.pageUrl &&
    !expired.token && !expired.findings.length && !expired.files.length && await popup.isHidden('#list') &&
    await popup.isDisabled('#btn-export'));
  check('到期后角标同步归零', await popup.evaluate((tabId) => chrome.action.getBadgeText({ tabId }), tabId) === '');

  // 利用真实可用配额构造空间不足。为清空后的失败提示预留少量空间。
  await popup.bringToFront();
  const free = await popup.evaluate(async () => {
    const area = chrome.storage.session;
    const remaining = area.QUOTA_BYTES - await area.getBytesInUse(null);
    await area.set({ quotaFixture: 'x'.repeat(remaining - 4096) });
    return area.QUOTA_BYTES - await area.getBytesInUse(null);
  });
  check('构造实际会话配额不足', free > 0 && free < 8192);
  try {
    await popup.click('#btn-rescan');
    await waitUntil(async () => (await snapshot())?.storageError, '配额耗尽时停止并显示错误');
    await popup.waitForFunction(() => document.getElementById('notice').textContent.includes('存储空间不足'));
    const failed = await snapshot();
    check('配额不足时清除旧报告，保留可重试的失败状态', failed.paused && !failed.token &&
      !failed.files.length && !failed.findings.length && !await popup.isDisabled('#btn-rescan'));
  } finally {
    await popup.evaluate(() => chrome.storage.session.remove('quotaFixture'));
  }
  await popup.click('#btn-rescan');
  await waitUntil(async () => {
    const saved = await snapshot();
    return saved?.findings.length && !saved.stats.pending;
  }, '释放存储后恢复');
  const restored = await snapshot();
  check('释放空间并重新扫描后恢复正常', !restored.paused && !restored.storageError && !restored.frozen &&
    !restored.expired && !restored.slim && !!restored.token && protectedText(JSON.stringify(restored)));
}
