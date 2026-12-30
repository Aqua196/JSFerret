import { readFile } from 'node:fs/promises';
import { MSG, tabKey } from '../../src/shared/messages.js';
import { parseSummary } from '../../src/core/summary.js';

const marker = 'LOCAL_LIMIT_FIXTURE';
const host = '127.0.0.1';
const rule = {
  id: 'fixture-pii', name: 'fixture-label', category: 'pii', confidence: 'high',
  pattern: `${marker}|${host.replaceAll('.', '[.]')}`,
};
const fixturePath = '/api/local/fixture-path';

function anonymous(text) {
  return [host, marker, rule.id, rule.name, fixturePath, 'fixture-page'].every((value) => !text.includes(value));
}

async function download(popup, kind) {
  await popup.click('#btn-export');
  const [file] = await Promise.all([
    popup.waitForEvent('download'),
    popup.click(`[data-export="${kind}"]`),
  ]);
  return { name: file.suggestedFilename(), text: await readFile(await file.path(), 'utf8') };
}

async function sourceHidden(popup) {
  return anonymous(await popup.content()) && await popup.title() === 'JSFerret' &&
    !await popup.inputValue('#export-base') && !await popup.getAttribute('#site-host', 'title');
}

async function appendSample(target, sample) {
  await target.evaluate((sample) => {
    const script = document.createElement('script');
    script.type = 'application/json';
    script.textContent = JSON.stringify({ sample });
    document.body.append(script);
  }, sample);
}

export async function checkLimits({ context, extension, check, waitUntil }) {
  const sessions = await context.newPage();
  const target = await context.newPage();
  const popup = await context.newPage();
  const compare = await context.newPage();
  await sessions.goto(extension + '/src/sessions/sessions.html');
  const original = await sessions.evaluate(async () => (await chrome.storage.local.get('settings')).settings);
  const setSettings = (settings) => sessions.evaluate((settings) => chrome.storage.local.set({ settings }), settings);
  try {
    await setSettings({ whitelist: [host], localOnly: true, customRules: JSON.stringify([rule]) });

    // 仅给这个标签页提供本地合成文档。保留真实的内容脚本、消息传递、持久化和导出链路。
    const padding = ' '.repeat(2_000_000);
    const fixtures = {
      truncated: `{"head":"${fixturePath}",${padding}"tail":"/api/local/beyond-limit"}`,
      dropped: padding + JSON.stringify({ path: fixturePath }),
      limited: JSON.stringify({ path: fixturePath }),
    };
    await target.route('**/*', (route) => {
      const name = new URL(route.request().url()).pathname.split('/').pop();
      if (!Object.hasOwn(fixtures, name)) return route.abort();
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><script type="application/json">${fixtures[name]}</script>`,
      });
    });
    const base = `http://${host}/fixture-page/`;
    await target.goto(base + 'truncated');
    const tabId = await sessions.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url).id, target.url());
    const snapshot = () => sessions.evaluate(async (key) => (await chrome.storage.session.get(key))[key], tabKey(tabId));
    const row = sessions.locator(`[data-tab-id="${tabId}"]`);
    const truncated = await waitUntil(async () => {
      const state = await snapshot();
      return state?.files[0]?.status === 'ok' && state;
    }, '超长内联脚本处理完成');
    await popup.goto(`${extension}/src/popup/popup.html?tabId=${tabId}`);
    await popup.waitForSelector('#btn-export:enabled');
    check('上限：保留超长脚本的前段并标记截断', truncated.files[0].truncated &&
      truncated.findings.some((f) => f.value === fixturePath) && !JSON.stringify(truncated).includes('beyond-limit') &&
      await popup.textContent('#scope-pill') === '仅本地' && await popup.textContent('[data-status="truncated"] strong') === '1');
    const viewport = popup.viewportSize();
    await popup.setViewportSize({ width: 360, height: 450 });
    await popup.emulateMedia({ forcedColors: 'active' });
    check('高对比度：仅选中分类显示底边标记', await popup.evaluate(() =>
      [...document.querySelectorAll('[role="tab"]')].every((tab) =>
        (getComputedStyle(tab).borderBottomStyle !== 'none') === (tab.getAttribute('aria-selected') === 'true'))));
    await popup.press('#btn-export', 'Enter');
    check('小窗口：导出菜单不遮挡触发按钮，连续点击不会误选下载项', await popup.evaluate(() => {
      const button = document.getElementById('btn-export');
      const box = button.getBoundingClientRect();
      return !document.getElementById('export-menu').hidden &&
        button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    }));
    await popup.keyboard.press('Escape');
    await popup.emulateMedia({ forcedColors: 'none' });
    await popup.setViewportSize(viewport);
    const partial = parseSummary((await download(popup, 'summary')).text);
    check('上限：截断计入不完整摘要，文件只计一次', partial?.incomplete && partial.truncatedFiles === 1 &&
      partial.files.ok === 1 && !partial.droppedFiles);

    // 前 200 万字符均为空白，收集器只能报告遗漏数。
    await target.goto(base + 'dropped');
    await waitUntil(async () => (await snapshot())?.stats.droppedFiles, '收到仅含遗漏计数的报告');
    await row.locator('[data-label="文件"]').getByText('0', { exact: true }).waitFor();
    await popup.waitForSelector('#list .empty');
    const dropped = parseSummary((await download(popup, 'summary')).text);
    check('上限：全部文件被丢弃时仍显示会话、说明和可导出摘要',
      (await row.locator('.state').innerText()).includes('不完整') && (await popup.innerText('#list')).includes('所有文件') &&
      dropped?.incomplete && dropped.droppedFiles === 1 && !dropped.truncatedFiles &&
      Object.values(dropped.files).every((count) => !count) && Object.values(dropped.counts).every((count) => !count));
    await row.locator('.clear-session').click();
    await row.waitFor({ state: 'hidden' });
    const paused = await snapshot();
    check('上限：仅含遗漏数的会话可以清空', paused.paused && !paused.stats.droppedFiles);

    // 先显示正常报告，再由下一批合成数据触发隐私保护，核对前一批已显示的路径也被移除。
    await target.goto(base + 'limited');
    await waitUntil(async () => (await snapshot())?.findings.some((f) => f.value === fixturePath), '收到普通路径');
    await popup.waitForSelector('#btn-export:enabled');
    check('隐私上限：普通报告初始显示站点和导出前缀',
      await popup.textContent('#site-host') === host && await popup.inputValue('#export-base') === new URL(base).origin);
    await compare.goto(extension + '/src/compare/compare.html');
    await compare.bringToFront();
    await compare.press('#session-a', 'Enter');
    await compare.locator('.candidate:enabled', { hasText: host }).waitFor();
    // 只延迟当前弹窗的核验回复。模拟拒绝后重载弹窗，恢复真实后台核验。
    await popup.evaluate((verifyType) => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (message) => {
        if (message.type !== verifyType) return send(message);
        return new Promise((resolve) => {
          window.denyReport = () => resolve({ ok: false });
        });
      };
    }, MSG.VERIFY_REPORT);
    await appendSample(target, (marker + ' ').repeat(301));
    const limited = await waitUntil(async () => {
      const state = await snapshot();
      return state?.privacyLimited && state;
    }, '本地合成标记超过单条隐私规则上限');
    await popup.waitForFunction(() => !!window.denyReport);
    await compare.waitForSelector('#session-picker', { state: 'hidden' });
    check('隐私上限：后台隐藏来源后，已打开的会话选择器立即清除旧站点',
      anonymous(await compare.content()) && !await compare.locator('.candidate').count() &&
      await compare.evaluate(() => document.activeElement.id === 'session-a'));
    check('隐私上限：核验期间立即移除上一批报告、标题和导出前缀',
      await sourceHidden(popup) && await popup.isHidden('#list') && await popup.isDisabled('#btn-export'));
    await popup.evaluate(() => window.denyReport());
    await popup.waitForFunction(() => document.getElementById('notice').textContent.includes('核验失败'));
    check('隐私上限：核验失败后不回显来源', await sourceHidden(popup) &&
      await popup.isHidden('#list') && await popup.isDisabled('#btn-export'));
    await popup.reload();
    const verify = () => popup.evaluate((message) => chrome.runtime.sendMessage(message), {
      type: MSG.VERIFY_REPORT, tabId, documentId: limited.documentId, token: limited.token,
    });
    await row.getByText('来源已隐藏', { exact: true }).waitFor();
    await popup.waitForSelector('#btn-export:enabled');
    check('隐私上限：快照移除站点、路径、标签和来源，保留分类',
      anonymous(JSON.stringify(limited)) && !limited.pageUrl && limited.files.length === 2 && limited.files.every((f) => f.redacted) &&
      limited.findings.every((f) => f.redacted && f.value === '已脱敏' && !f.sources.length));
    check('隐私上限：后台核验后，弹窗和会话列表展示匿名统计',
      (await verify()).ok && await row.locator('.origin').innerText() === '来源已隐藏' &&
      await popup.textContent('#site-host') === '来源已隐藏' && await sourceHidden(popup) &&
      await popup.textContent('#tab-api .count') === '1' && await popup.textContent('#tab-pii .count') === '1' &&
      await popup.isDisabled('#btn-copy'));
    await popup.click('#btn-export');
    check('隐私上限：隐藏路径和 URL 导出入口', await popup.isHidden('#export-base') &&
      await popup.isHidden('[data-export="paths"]') && await popup.isHidden('[data-export="urls"]'));
    await popup.keyboard.press('Escape');
    const summary = await download(popup, 'summary');
    const json = await download(popup, 'json');
    const txt = await download(popup, 'txt');
    const counts = parseSummary(summary.text);
    const report = JSON.parse(json.text);
    check('隐私上限：三种报告和下载文件名均隐藏站点与样例内容',
      [summary, json, txt].every((file) => anonymous(file.name + file.text)) && counts?.incomplete &&
      counts.counts.pii === 1 && counts.counts.api === 1 && report.privacyLimited && !report.page.url &&
      txt.text.includes('隐私') && txt.text.includes('已脱敏'));
    await popup.press('#btn-clear', 'Enter');
    await row.waitFor({ state: 'hidden' });
    await popup.waitForFunction(() => document.getElementById('scope-pill').textContent === '已暂停');
    const cleared = await snapshot();
    check('隐私上限：清空后旧报告核验失效、统计消失且禁止再次导出', !(await verify()).ok &&
      cleared.paused && !cleared.token && !cleared.files.length && !cleared.findings.length && await sourceHidden(popup) &&
      await popup.isHidden('#list') && await popup.isDisabled('#btn-export'));
    await popup.waitForSelector('#btn-rescan:enabled');
    const focused = () => popup.evaluate(() => document.activeElement.id);
    const atStatus = await focused() === 'scope-pill';
    await popup.keyboard.press('Tab');
    check('键盘：清空后聚焦页面状态，下一步可重新扫描', atStatus && await focused() === 'btn-rescan');
    await popup.reload();
    await popup.waitForFunction(() => document.getElementById('scope-pill').textContent === '已暂停');
    check('隐私上限：重新打开暂停的页面仍隐藏来源', await sourceHidden(popup));
    await popup.press('#btn-rescan', 'Enter');
    await popup.waitForSelector('#btn-export:enabled');
    await popup.waitForSelector('#btn-rescan:enabled');
    check('键盘：重新扫描完成后恢复触发按钮焦点', await focused() === 'btn-rescan');
    await target.reload();
    // 前一份匿名报告也可导出。等待新文档落盘且弹窗已切换到新计数，避免误读上一轮。
    await waitUntil(async () => {
      const state = await snapshot();
      return state?.documentId !== limited.documentId && state?.files.length === 1;
    }, '普通文档已生成新的会话');
    await popup.waitForFunction(() => !document.getElementById('btn-export').disabled &&
      document.querySelector('#tab-pii .count')?.textContent === '0');
    check('隐私上限：进入新的普通文档后恢复站点和导出前缀',
      await popup.textContent('#site-host') === host && await popup.inputValue('#export-base') === new URL(base).origin);
    await appendSample(target, host);
    await popup.waitForFunction(() => document.getElementById('notice').textContent.includes('保护隐私'));
    const privateOrigin = await snapshot();
    check('隐私保护：站点本身匹配敏感项时隐藏来源，保留匿名计数',
      privateOrigin.privacyLimited && !privateOrigin.files.some((file) => file.truncated) &&
      anonymous(JSON.stringify(privateOrigin)) && await sourceHidden(popup) && await popup.textContent('#tab-pii .count') === '1');
  } finally {
    await setSettings(original);
    await Promise.all([compare.close(), popup.close(), target.close(), sessions.close()]);
  }
}
