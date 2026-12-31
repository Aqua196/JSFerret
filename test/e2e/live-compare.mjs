import path from 'node:path';
import { MSG } from '../../src/shared/messages.js';

export async function checkLiveComparison({ context, popup, original, report, shots, check, protectedText }) {
  const page = await context.newPage();
  const requests = [];
  page.on('request', (request) => {
    if (/^https?:/.test(request.url())) requests.push(request.url());
  });
  await page.addInitScript(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    window.messageTypes = [];
    chrome.runtime.sendMessage = (message) => {
      window.messageTypes.push(message.type);
      return send(message);
    };
  });
  await page.goto(new URL('../compare/compare.html', popup.url()).href);
  const candidates = page.locator('.candidate:enabled');
  const anonymous = async () => {
    const html = await page.content();
    return protectedText(html) && !html.includes('localhost') && !html.includes('.invalid') && !await page.locator('.candidate').count();
  };
  const fileTimestamp = JSON.parse(original).exportedAt;
  await page.setInputFiles('#file-b', { name: 'private-query-marker.json', mimeType: 'application/json', buffer: Buffer.from(original) });
  await page.waitForSelector('#meta-b time');
  check('会话对比：打开页面和导入文件均不请求会话', await page.evaluate(() => !window.messageTypes.length));
  await page.press('#session-a', 'Enter');
  await candidates.first().waitFor();
  check('会话对比：仅主动选择时读取一次概览，初始焦点可取消',
    await page.evaluate((type) => window.messageTypes.length === 1 && window.messageTypes[0] === type &&
      document.activeElement.id === 'picker-cancel', MSG.SESSIONS) &&
    protectedText(await page.content()) && (await candidates.first().textContent()).includes('localhost'));
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#comparison');
  const timestamp = (side) => page.getAttribute('#meta-' + side + ' time', 'datetime');
  const first = await timestamp('a');
  check('会话对比：键盘选择后只保留统计，支持会话与文件混合对比', await anonymous() &&
    await timestamp('b') === fileTimestamp &&
    await page.evaluate((type) => window.messageTypes.at(-1) === type && document.activeElement.id === 'session-a', MSG.SESSION_SUMMARY));
  await page.click('#session-b');
  await candidates.first().waitFor();
  await page.keyboard.press('Escape');
  check('会话对比：取消后清除站点并保留原始摘要', await anonymous() && await timestamp('a') === first &&
    await timestamp('b') === fileTimestamp && await page.isEnabled('#btn-print'));
  await page.click('#session-b');
  await candidates.first().click();
  await page.waitForFunction((date) => document.querySelector('#meta-b time')?.dateTime > date, first);
  const second = await timestamp('b');
  check('会话对比：重新选择后更新单侧快照', await timestamp('a') === first && await anonymous() &&
    await page.textContent('[data-metric="counts.total"] .delta') === '0');
  await page.press('#session-b', 'Enter');
  await candidates.first().waitFor();
  check('会话对比：选择时只接收专用通知，避开脚本消息、设置与报告快照', await page.evaluate(() =>
    !chrome.runtime.onMessage.hasListeners() && !chrome.storage.session.onChanged.hasListeners() &&
    !chrome.storage.local.onChanged.hasListeners() && !chrome.storage.onChanged.hasListeners()));
  await popup.evaluate((type) => {
    const channel = new BroadcastChannel(type);
    channel.postMessage(null);
    channel.close();
  }, MSG.SESSIONS_INVALIDATED);
  await page.waitForSelector('#session-picker', { state: 'hidden' });
  check('会话对比：失效通知移除候选并归还焦点，已选匿名统计仍可对比',
    await anonymous() && await timestamp('a') === first && await timestamp('b') === second &&
    await page.evaluate(() => document.activeElement.id === 'session-b') && await page.isEnabled('#btn-print'));
  await page.click('#btn-swap');
  await page.click('#session-a');
  await candidates.first().waitFor();
  await page.emulateMedia({ media: 'print' });
  const printed = await page.innerText('body');
  const hidden = await page.isHidden('#session-picker');
  await page.pdf({ format: 'A4' });
  check('会话对比：打印时隐藏选择器并清除来源，保留交换后的对比', hidden && protectedText(printed) &&
    !printed.includes('localhost') && await anonymous() && await timestamp('a') === second && await timestamp('b') === first);
  await page.emulateMedia({ media: 'screen', colorScheme: 'dark' });
  await page.setViewportSize({ width: 320, height: 640 });

  // 在独立的对比页中控制响应顺序，无需改变其他标签页的会话或设置。
  await page.evaluate(({ types, report }) => {
    const sample = { tabId: 42, documentId: 'private-query-marker', reportId: 'private-query-marker',
      origin: 'https://' + 'a'.repeat(60) + '.invalid/path?private-query-marker', findings: 12, files: 4,
      updatedAt: Date.UTC(2022, 11, 21, 8, 9, 10) };
    const sessions = [sample, { ...sample, origin: '', storageError: true }, { ...sample, cleanupFailed: true },
      { ...sample, expiresAt: Date.now() - 10 }];
    const send = ({ type }) => {
      if (type === types.SESSIONS) return Promise.resolve({ ok: true, sessions });
      if (type === types.SESSION_SUMMARY) return Promise.resolve({ ok: true, summary: report });
    };
    chrome.runtime.sendMessage = () => {
      chrome.runtime.sendMessage = send;
      return new Promise((resolve) => {
        window.finishList = () => resolve({ ok: true, sessions: [] });
      });
    };
  }, { types: MSG, report });
  await page.click('#session-b');
  await page.click('#picker-cancel');
  await page.click('#session-a');
  await candidates.first().waitFor();
  await page.evaluate(() => window.finishList());
  check('会话对比：取消后迟到的列表不覆盖新选择', await candidates.count() === 1 &&
    (await page.textContent('#picker-title')).includes('基准 A'));
  check('会话对比：隐藏路径及标识，禁选异常记录并跳过过期记录，窄屏无横向溢出',
    await candidates.count() === 1 && await page.locator('.candidate:disabled').count() === 2 &&
    protectedText(await page.content()) && await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
      [...document.querySelectorAll('#session-picker, #picker-list, .candidate')].every((el) => el.scrollWidth <= el.clientWidth)));
  await page.screenshot({ path: path.join(shots, 'compare-picker.png') });
  await page.keyboard.press('Escape');
  await page.check('#hide-time');
  await page.press('#session-a', 'Enter');
  await candidates.first().waitFor();
  const picker = page.locator('#session-picker');
  check('会话对比：隐藏导出时间时选择器保留编号和计数，省去来源和更新时间',
    (await candidates.first().innerText()).includes('标签页 42') && (await candidates.first().innerText()).includes('12 条发现') &&
    !/2022|\.invalid|localhost/.test(await picker.ariaSnapshot()) && !/2022|\.invalid|localhost/.test(await page.content()) &&
    !await page.locator('time').count() && protectedText(await page.content()));
  await candidates.click();
  await page.waitForSelector('#error-a:not(:empty)');
  check('会话对比：拒绝完整报告并清除旧对比内容', await anonymous() && await page.isDisabled('#btn-print') &&
    await page.isHidden('#comparison') && !await page.locator('#tables tr').count());
  await page.evaluate((types) => {
    const send = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = async (msg) => {
      if (msg.type === types.SESSIONS) {
        const reply = await send(msg);
        window.pickerDeadline = Date.now() + 60000;
        return { ...reply, sessions: [{ ...reply.sessions[0], expiresAt: window.pickerDeadline }] };
      }
      if (msg.type !== types.SESSION_SUMMARY) return send(msg);
      return new Promise((resolve) => { window.finishRead = resolve; });
    };
  }, MSG);
  await page.click('#session-a');
  await candidates.click();
  await page.evaluate((summary) => window.finishRead({ ok: true, summary }), original);
  await page.waitForSelector('#comparison');
  check('会话对比：到期前收到有效摘要可重新对比', await page.isEnabled('#btn-print') && await anonymous());
  const otherSide = await page.innerText('#meta-b');
  await page.click('#session-a');
  await candidates.click();
  await page.evaluate((summary) => {
    const now = Date.now;
    Date.now = () => window.pickerDeadline;
    window.restorePickerClock = () => { Date.now = now; };
    window.finishRead({ ok: true, summary });
  }, original);
  await page.waitForSelector('#error-a:not(:empty)');
  await page.evaluate(() => window.restorePickerClock());
  check('会话对比：在到期时刻收到的摘要失效，保留另一侧并提示重新选择',
    (await page.innerText('#error-a')).includes('到期') && !await page.textContent('#meta-a') &&
    await page.innerText('#meta-b') === otherSide && await page.isHidden('#comparison') &&
    await page.isDisabled('#btn-csv') && await page.isDisabled('#btn-collection') && await anonymous());

  await page.click('#session-a');
  await candidates.click();
  await page.click('#btn-clear');
  await page.evaluate((summary) => window.finishRead({ ok: true, summary }), original);
  check('会话对比：清空后忽略迟到的摘要，全程无外部请求', !requests.length && await anonymous() &&
    !await page.locator('time').count() && await page.isDisabled('#btn-clear'));
  await page.close();
}
