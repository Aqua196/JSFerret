import { readFile } from 'node:fs/promises';
import { MSG, tabKey } from '../../src/shared/messages.js';
import { parseSummaryFile } from '../../src/core/summary.js';

async function checkDirectTransfer({ sessions, box, first, second, third, visible, hidden, check }) {
  const preview = sessions.locator('#btn-preview-selected');
  const compare = sessions.locator('#btn-compare-selected');
  const trends = sessions.locator('#btn-trends-selected');
  const omitTime = sessions.locator('#omit-time');
  const status = sessions.locator('#summary-status');
  const open = async (action) => {
    const [tool] = await Promise.all([sessions.waitForEvent('popup'), action.press('Enter')]);
    return tool;
  };
  const anonymous = async (tool) => {
    const content = await tool.content();
    return !content.includes(visible) && !content.includes(hidden) && await tool.evaluate(() =>
      !opener && !location.search && !location.hash && !history.state &&
      ![...Object.values(sessionStorage), ...Object.values(localStorage)].some((value) => value.includes('exportedAt')));
  };
  const baseline = await open(compare);
  try {
    await baseline.waitForSelector('#meta-a time');
    check('会话直达：单选用作对比基准，趋势入口仍禁用', await trends.isDisabled() &&
      await baseline.isHidden('#comparison') && await anonymous(baseline));
  } finally {
    await baseline.close();
  }
  const single = await open(preview);
  try {
    await single.waitForSelector('#result');
    check('会话直达：单选直接预览匿名统计，支持下载 CSV 和打印', await anonymous(single) &&
      await single.isEnabled('#btn-csv') && await single.isEnabled('#btn-print') && await single.isHidden('#preview') &&
      (await single.innerText('#feedback')).includes('1 份会话摘要'));
  } finally {
    await single.close();
  }
  await box(third).check();
  await box(second).check();
  await sessions.selectOption('#sort-order', 'updated');
  await sessions.click('#btn-refresh');
  await sessions.getByText('已刷新', { exact: true }).waitFor();
  const order = await sessions.locator('.order:visible').evaluateAll((elements) =>
    elements.sort((a, b) => Number(a.textContent) - Number(b.textContent)).map((el) => Number(el.closest('tr').dataset.tabId)));
  await sessions.evaluate((type) => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    window.sampled = [];
    chrome.runtime.sendMessage = (message) => {
      if (message.type === type) window.sampled.push(message.tabId);
      return send(message);
    };
  }, MSG.SESSION_SUMMARY);
  const pair = await open(compare);
  try {
    await pair.waitForSelector('#comparison');
    const sampled = await sessions.evaluate(() => window.sampled);
    check('会话直达：排序与刷新保留勾选顺序，按编号取样并自动对比首尾',
      order.join() === [first, third, second].join() && order.join() === sampled.join() && await anonymous(pair) &&
      await pair.inputValue('#collection-a') === '0' && await pair.inputValue('#collection-b') === '2');
  } finally {
    await pair.close();
  }
  const timeline = await open(trends);
  try {
    await timeline.waitForSelector('#timeline');
    check('会话直达：趋势仅包含所选的匿名统计，地址、历史和存储中省略报告',
      await timeline.locator('#points tr').count() === 3 && await anonymous(timeline));
  } finally {
    await timeline.close();
  }
  const batch = await open(preview);
  try {
    await batch.waitForSelector('#preview');
    await batch.check('#print-all');
    await batch.emulateMedia({ media: 'print' });
    check('会话直达：多选按勾选顺序转入合并打印，省略站点信息',
      await batch.locator('#print-batch article:visible').count() === 3 && await anonymous(batch) &&
      await sessions.evaluate((order) => window.sampled.slice(-3).join() === order.join(), order));
    await batch.emulateMedia({ media: 'screen' });
    await batch.click('#btn-clear');
    check('会话直达：清空预览只影响临时摘要', await batch.isHidden('#result') &&
      !await batch.locator('#print-batch article, #summary option').count() &&
      await sessions.locator('.select-session:checked').count() === 3);
  } finally {
    await batch.close();
  }

  await sessions.evaluate(() => {
    const open = window.open;
    window.open = () => {
      window.open = open;
      return null;
    };
  });
  await compare.click();
  check('会话直达：打开受阻时保留勾选和下载入口，并跳过取样', (await status.innerText()).includes('手动导入') &&
    await sessions.isEnabled('#btn-summary') && await sessions.evaluate(() => window.sampled.length === 9));

  const delaySample = () => sessions.evaluate((type) => {
    const send = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = async (message) => {
      const reply = await send(message);
      if (message.type === type) {
        chrome.runtime.sendMessage = send;
        await new Promise((resolve) => { window.nextSample = resolve; });
        delete window.nextSample;
      }
      return reply;
    };
  }, MSG.SESSION_SUMMARY);
  const destinations = [[preview, '预览', '#result'], [compare, '对比', '#comparison'], [trends, '趋势', '#timeline']];
  for (const [button, title, results] of destinations) {
    await delaySample();
    const target = await open(button);
    try {
      await sessions.waitForFunction(() => !!window.nextSample);
      await target.click('h1');
      await target.press('#hide-time', 'Space');
      const waiting = await target.getByText('正在接收匿名摘要…', { exact: true }).isVisible();
      await sessions.evaluate(() => window.nextSample());
      await target.waitForSelector(results);
      await status.filter({ hasText: '已在新标签页打开' }).waitFor();
      check(`会话直达：等待${title}时点击标题及隐藏时间仍能接收，按新隐私选项显示`,
        waiting && await target.isChecked('#hide-time') && !await target.locator('time, [datetime]').count() &&
        await target.isEnabled('#btn-collection') && (await target.innerText('#btn-collection')).includes('无时间') &&
        await anonymous(target));
    } finally {
      await target.close();
    }
  }
  await delaySample();
  const interrupted = await open(preview);
  try {
    await sessions.waitForFunction(() => !!window.nextSample);
    await omitTime.press('Space');
    await interrupted.locator('#error:not(:empty)').waitFor();
    await sessions.evaluate(() => window.nextSample());
    check('会话直达：更改时间选项取消旧取样，保留勾选并允许重试',
      (await status.innerText()).includes('时间选项已变化') && await preview.isEnabled() &&
      await sessions.locator('.select-session:checked').count() === 3 && await interrupted.isHidden('#result'));
  } finally {
    await interrupted.close();
  }
  for (const [button, title, results] of destinations) {
    const tool = await open(button);
    try {
      await tool.waitForSelector(results);
      await status.filter({ hasText: '已省略取样时间' }).waitFor();
      check(`会话直达：${title}只收到按勾选顺序取样的无时间序列`,
        await tool.isChecked('#hide-time') && await tool.isDisabled('#hide-time') &&
        !await tool.locator('time, [datetime]').count() && await anonymous(tool) &&
        !(await tool.innerText('body')).includes('时间为本次取样时间') &&
        await sessions.evaluate((order) => window.sampled.slice(-3).join() === order.join(), order));
    } finally {
      await tool.close();
    }
  }
  await omitTime.uncheck();
  await delaySample();
  const cancelled = await open(trends);
  try {
    await sessions.waitForFunction(() => !!window.nextSample);
    await box(third).uncheck();
    await cancelled.locator('#error:not(:empty)').waitFor();
    await sessions.evaluate(() => window.nextSample());
    check('会话直达：改选立即取消旧取样并通知接收页', (await status.innerText()).includes('已变化') &&
      await cancelled.isHidden('#timeline') && await anonymous(cancelled));
    await cancelled.press('#btn-clear', 'Enter');
    check('会话直达：接收失败提示可以用键盘清除', !await cancelled.textContent('#error') &&
      await cancelled.evaluate(() => document.activeElement.id === 'btn-pick'));
  } finally {
    await cancelled.close();
  }
  await delaySample();
  const replacement = await open(compare);
  try {
    await sessions.waitForFunction(() => !!window.nextSample);
    await replacement.setInputFiles('#file-a', { name: 'invalid.json', mimeType: 'application/json', buffer: Buffer.from('{}') });
    await replacement.locator('#error-a:not(:empty)').waitFor();
    await status.filter({ hasText: '手动导入' }).waitFor();
    await sessions.evaluate(() => window.nextSample());
    check('会话直达：接收页先操作时断开交接，迟到的取样无法覆盖新内容',
      await replacement.isHidden('#comparison') && !await replacement.locator('time').count() &&
      await replacement.isVisible('#error-a') && await compare.isEnabled());
  } finally {
    await replacement.close();
  }
  await box(second).uncheck();
  await omitTime.check();
  const undated = await open(compare);
  try {
    await undated.waitForSelector('#meta-a:not(:empty)');
    await status.filter({ hasText: '已省略取样时间' }).waitFor();
    check('会话直达：无时间的单份基准可继续补入 B，默认锁定时间隐藏',
      await undated.isDisabled('#hide-time') && await undated.isChecked('#hide-time') &&
      await undated.isHidden('#comparison') && await undated.isEnabled('#pick-b') && await anonymous(undated));
  } finally {
    await undated.close();
  }
  await omitTime.uncheck();
}

async function checkStatsMask({ sessions, controller, visible, hidden, first, check }) {
  const mask = sessions.locator('#hide-origins');
  const search = sessions.locator('#site-search');
  const key = 'jsferret.statsOnly';
  const setMode = (value) => controller.evaluate(([name, mode]) => {
    if (mode === null) localStorage.removeItem(name);
    else localStorage.setItem(name, mode);
  }, [key, value]);
  const previous = await controller.evaluate((name) => localStorage.getItem(name), key);
  const hiddenSources = async () => {
    const html = await sessions.content();
    return !html.includes(visible) && !html.includes(hidden) && html.includes('标签页 ' + first);
  };
  try {
    await sessions.check('#select-visible');
    await sessions.click('#btn-clear-selected');
    await setMode('1');
    await sessions.waitForSelector('#hide-origins:disabled:checked');
    check('统计模式：其他窗口开启后立即隐藏会话来源、移除筛选、勾选和清空确认',
      await hiddenSources() && await search.isHidden() && !await search.inputValue() &&
      !await sessions.locator('.select-session:checked').count() && await sessions.isHidden('#confirm') &&
      (await sessions.innerText('#privacy-hint')).includes('仅显示统计') &&
      await sessions.evaluate(() => document.activeElement.id === 'btn-refresh'));
    await sessions.reload();
    await sessions.locator('#session-list tr').first().waitFor();
    check('统计模式：重载后继续锁定来源遮蔽', await hiddenSources() && await mask.isDisabled());
    await setMode('0');
    await sessions.waitForSelector('#hide-origins:enabled');
    check('统计模式：其他窗口退出后保持遮蔽，允许用户手动恢复',
      await mask.isChecked() && await hiddenSources() && await sessions.isHidden('#privacy-hint'));
    await mask.uncheck();
    await sessions.click('#btn-compare');
    await sessions.click('#session-a');
    await sessions.locator('.candidate').first().waitFor();
    const before = await sessions.innerText('#picker-list');
    await setMode('1');
    await sessions.locator('#session-picker').waitFor({ state: 'hidden' });
    check('统计模式：清除已打开的对比候选及辅助标签', before.includes(visible) &&
      !await sessions.locator('.candidate').count() && !(await sessions.content()).includes(visible));
    await sessions.click('#session-b');
    await sessions.locator('.candidate').first().waitFor();
    check('统计模式：对比页重新选择时只显示标签页编号和统计', await hiddenSources());
    await sessions.keyboard.press('Escape');
    await setMode('0');
    await sessions.click('#btn-sessions');
    await sessions.locator('#session-list tr').first().waitFor();
    await mask.uncheck();
    await search.fill(visible);
  } finally {
    await setMode(previous);
  }
}

async function checkSummaryDownload({ sessions, visible, hidden, master, selected, box, first, check }) {
  const action = sessions.locator('#btn-summary');
  const omitTime = sessions.locator('#omit-time');
  const masking = sessions.locator('#hide-origins');
  const search = sessions.locator('#site-search');
  const status = sessions.locator('#summary-status');
  const download = async () => {
    const [file] = await Promise.all([sessions.waitForEvent('download'), action.press('Enter')]);
    const text = await readFile(await file.path(), 'utf8');
    const items = parseSummaryFile(text);
    return { name: file.suggestedFilename(), items, text };
  };
  const single = await download();
  await sessions.selectOption('#sort-order', 'updated');
  check('会话导出：单选仅下载一份匿名摘要，保留勾选', single.name === 'jsferret-summary.json' &&
    single.items?.length === 1 && single.items[0].files.ok === 1 && await box(first).isChecked() &&
    (await status.innerText()).includes('已请求下载 1 份'));
  await omitTime.check();
  const undated = await download();
  await master.check();
  const sequence = await download();
  check('会话导出：单份和全选均可省略取样时间，文件名和内容仅保留匿名统计',
    undated.items?.length === 1 && sequence.items?.length === 3 && [undated, sequence].every(({ name, items, text }) =>
      name === 'jsferret-sequence.json' && items.every((item) => item.exportedAt === null && item.files.ok === 1) &&
      !['exportedAt', visible, hidden, 'tabId', 'documentId', 'reportId'].some((word) => text.includes(word))));
  await omitTime.uncheck();
  const batch = await download();
  check('会话导出：全选只导出筛选内的三份计数，文件名与内容省略来源和标识',
    batch.items?.length === 3 && batch.items.every((item) => item.files.ok === 1) &&
    batch.name === 'jsferret-collection.json' && ![visible, hidden, 'tabId', 'documentId', 'reportId'].some((word) =>
      (single.text + batch.text).includes(word)));

  // 暂停第二份响应，改变勾选。不得下载新旧选择混合的合集。
  await sessions.evaluate((type) => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    let count = 0;
    chrome.runtime.sendMessage = async (message) => {
      const reply = await send(message);
      if (message.type === type && ++count === 2) {
        chrome.runtime.sendMessage = send;
        await new Promise((resolve) => { window.continueSummary = resolve; });
      }
      return reply;
    };
  }, MSG.SESSION_SUMMARY);
  let extra = 0;
  const record = () => extra++;
  sessions.on('download', record);
  await action.click();
  await sessions.waitForFunction(() => !!window.continueSummary);
  await box(first).uncheck();
  await status.filter({ hasText: '已变化' }).waitFor();
  await sessions.evaluate(() => window.continueSummary());
  check('会话导出：中途改选会取消下载，保留最新选择', !extra && await selected.count() === 2 && await action.isEnabled());

  // 用已通过后台核对的回复复现界面到期定时器晚于下载回调的情形。
  await sessions.evaluate((types) => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    const deadline = Date.now() + 30000;
    chrome.runtime.sendMessage = async (message) => {
      const reply = await send(message);
      if (message.type === types.SESSIONS) {
        for (const item of reply.sessions) item.expiresAt = deadline;
        if (window.restoreSessionClock) window.recheckedUsage = true;
      }
      if (message.type === types.SESSION_SUMMARY) {
        const now = Date.now;
        Date.now = () => deadline;
        window.restoreSessionClock = () => {
          Date.now = now;
          chrome.runtime.sendMessage = send;
        };
      }
      return reply;
    };
  }, MSG);
  await sessions.click('#btn-refresh');
  await sessions.locator('.expires').first().waitFor();
  await action.press('Enter');
  await status.filter({ hasText: '已到期' }).waitFor();
  await sessions.waitForFunction(() => window.recheckedUsage);
  check('会话导出：回包时报告到期，停止下载并移除过期记录、旧用量和勾选',
    !extra && await action.isDisabled() && !await selected.count() && await sessions.isVisible('#empty') &&
    !await sessions.locator('#session-list tr').count() && !await sessions.textContent('#usage') &&
    await sessions.isHidden('#meter') && await sessions.isVisible('#btn-refresh:focus'));
  await sessions.evaluate(() => window.restoreSessionClock());
  sessions.off('download', record);

  await sessions.click('#btn-refresh');
  await box(first).waitFor();
  await omitTime.check();
  await masking.check();
  await sessions.click('#btn-refresh');
  await sessions.getByText('已刷新', { exact: true }).waitFor();
  const html = await sessions.content();
  check('会话隐私：刷新后仍隐藏来源，清空搜索与勾选，站点从辅助标签移除',
    !html.includes(visible) && !html.includes(hidden) && !await selected.count() &&
    await search.isHidden() && !await search.inputValue() && await action.isDisabled() && await omitTime.isChecked() &&
    await sessions.locator('#session-list tr').count() === 4);
  await sessions.click('#btn-compare');
  await sessions.click('#session-a');
  await sessions.locator('.candidate').first().waitFor();
  const picker = await sessions.content();
  await sessions.keyboard.press('Escape');
  await sessions.click('#btn-sessions');
  await box(first).waitFor();
  check('会话隐私：离开管理页再返回会重置取样时间选项', !await omitTime.isChecked());
  check('会话隐私：同一标签页的摘要选择器和返回后的列表沿用隐藏来源',
    !picker.includes(visible) && !picker.includes(hidden) && picker.includes('标签页 ' + first) &&
    await masking.isChecked() && await search.isHidden() && !(await sessions.content()).includes(visible));
  await masking.uncheck();
  await search.fill(visible);
}

async function checkStatusFilters({ context, extension, check }) {
  const page = await context.newPage();
  try {
    await page.setViewportSize({ width: 320, height: 340 });
    // 在独立的会话页提供固定概览，只记录该页的清理请求。
    await page.addInitScript((types) => {
      const now = Date.now();
      const flags = [
        { pending: true, incomplete: true, expiresAt: now + 120000 },
        { frozen: true, slim: true, incomplete: true },
        { storageError: true, incomplete: true, expiresAt: now + 60000 },
        { cleanupFailed: true, incomplete: true },
        { frozen: true },
      ];
      window.reports = flags.map((state, index) => ({
        tabId: index + 1, documentId: 'doc-' + index, reportId: 'report-' + index, updatedAt: now - index,
        bytes: (index + 1) * 1024, origin: index < 3 ? 'https://one.invalid' : 'https://two.invalid', ...state,
      }));
      window.cleared = [];
      chrome.runtime.sendMessage = async ({ type, tabId }) => {
        if (type === types.SESSIONS) return { ok: true, sessions: structuredClone(window.reports), totalBytes: 15360 };
        if (type !== types.CLEAR) throw new Error('意外请求');
        window.cleared.push(tabId);
        window.reports = window.reports.filter((item) => item.tabId !== tabId);
        return { ok: true };
      };
    }, MSG);
    await page.goto(extension + '/src/sessions/sessions.html');
    await page.locator('#session-list tr').first().waitFor();
    const ids = () => page.locator('#session-list tr').evaluateAll((rows) => rows.map((row) => row.dataset.tabId).join());
    const toggle = (key) => page.press(`#status-filters input[value="${key}"]`, 'Space');
    const clear = page.locator('#btn-clear-selected');
    const selected = page.locator('#selected-count');
    await page.focus('#omit-time');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Space');
    check('状态筛选：窄屏勾选后展开批量操作，键盘焦点仍在视口内', await page.evaluate(() => {
      const input = document.activeElement;
      const rect = input.getBoundingClientRect();
      return input.matches('.select-session:checked') && rect.top >= 0 && rect.bottom <= innerHeight;
    }));
    await page.press('[data-tab-id="3"] input', 'Space');
    await page.selectOption('#sort-order', 'expires');
    check('状态筛选：先列出最早到期的会话，无期限排在后面，所选占用和编号保留',
      await ids() === '3,1,2,4,5' && (await selected.innerText()).includes('4.0 KB') &&
      await page.textContent('[data-tab-id="1"] .order') === '1' && await page.textContent('[data-tab-id="3"] .order') === '2');
    await clear.press('Enter');
    await toggle('pending');
    check('状态筛选：切换状态撤销清空确认和原勾选', await ids() === '1' &&
      await page.isHidden('#confirm') && await clear.isDisabled() && !await selected.textContent());
    await toggle('slim');
    await page.fill('#site-search', 'two');
    check('状态筛选：来源和状态须同时匹配，空结果可继续筛选',
      await page.isVisible('#empty') && await page.isHidden('#selection') &&
      (await page.innerText('#session-count')).includes('0 / 5'));
    await toggle('frozen');
    check('状态筛选：多项状态匹配其一即可', await ids() === '5');
    await page.press('#btn-reset-filters', 'Enter');
    check('状态筛选：一键清除来源和状态，保留到期排序，焦点回到搜索',
      await ids() === '3,1,2,4,5' && await page.evaluate(() => document.activeElement.id === 'site-search'));
    await toggle('incomplete');
    check('状态筛选：不完整覆盖仍在处理或已精简的会话', await ids() === '3,1,2,4');
    await toggle('incomplete');
    await toggle('storageError');
    await toggle('cleanupFailed');
    await page.check('#hide-origins');
    await page.press('#select-visible', 'Space');
    check('状态筛选：隐藏来源后可选中两类故障，允许清理，禁止取样，窄屏无溢出',
      await ids() === '3,4' && !(await page.content()).includes('.invalid') && (await selected.innerText()).includes('7.0 KB') &&
      await clear.isEnabled() && await page.isDisabled('#btn-summary') &&
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await clear.press('Enter');
    await page.evaluate(() => {
      window.reports[2].storageError = false;
      window.reports[3].bytes = 8192;
    });
    await page.click('#btn-refresh');
    await page.locator('#confirm').waitFor({ state: 'hidden' });
    check('状态筛选：刷新后排除已恢复的会话，撤销确认并重新计算剩余占用',
      await ids() === '4' && (await selected.innerText()).includes('已选 1 项，占用 8.0 KB') &&
      (await page.innerText('#feedback')).includes('重新确认'));
    await clear.press('Enter');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#empty');
    await page.press('#btn-reset-filters', 'Enter');
    check('状态筛选：重新确认后只清理仍符合条件的会话，隐藏来源时重置焦点可见',
      await ids() === '3,1,2,5' && await page.evaluate(() => window.cleared.join() === '4' &&
        document.activeElement === document.querySelector('#status-filters input')));

    // 模拟其他窗口关闭标签页后重新读取。用程序点击刷新，保留键盘用户当前的焦点。
    const removeReport = (tabId) => page.evaluate((tabId) => {
      window.reports = window.reports.filter((item) => item.tabId !== tabId);
      document.getElementById('btn-refresh').click();
    }, tabId);
    const visibleFocus = (id) => page.evaluate((id) => {
      const focused = document.activeElement;
      const rect = focused.getBoundingClientRect();
      return focused.id === id && rect.top >= 0 && rect.bottom <= innerHeight;
    }, id);
    const refreshReport = (patch) => page.evaluate((patch) => {
      Object.assign(window.reports.find((item) => item.tabId === 5), patch);
      document.getElementById('btn-refresh').click();
    }, patch);
    await page.press('[data-tab-id="5"] input', 'Tab');
    await refreshReport({ updatedAt: Date.now() });
    await page.waitForSelector('[data-tab-id="5"]:nth-child(3)');
    check('会话刷新：同一份报告重排后保留行内清空按钮的焦点',
      await page.locator('[data-tab-id="5"] .clear-session:focus').count() === 1);
    await refreshReport({ reportId: 'replacement', files: 17 });
    await page.locator('[data-tab-id="5"] [data-label="文件"]').filter({ hasText: '17' }).waitFor();
    await page.keyboard.press('Enter');
    check('会话刷新：原文档换成新报告后焦点回到刷新，按回车保留新报告',
      await visibleFocus('btn-refresh') && await page.evaluate(() => window.cleared.join() === '4'));

    await page.press('[data-tab-id="2"] input', 'Space');
    await page.focus('#btn-preview-selected');
    await removeReport(2);
    await page.waitForSelector('[data-tab-id="2"]', { state: 'detached' });
    check('会话刷新：唯一所选项失效后焦点回到全选，仍隐藏来源',
      await visibleFocus('select-visible') && !await selected.textContent() && !(await page.content()).includes('.invalid'));
    await page.press('#btn-clear-all', 'Enter');
    await page.focus('#sort-order');
    await removeReport(3);
    await page.waitForSelector('#confirm', { state: 'hidden' });
    check('会话刷新：后台撤销清空确认时保留用户已移到排序框的焦点', await visibleFocus('sort-order'));
    await page.focus('#omit-time');
    await removeReport(1);
    await page.waitForSelector('[data-tab-id="1"]', { state: 'detached' });
    check('会话刷新：仍有可选报告时保留省略时间选项的焦点', await visibleFocus('omit-time'));
    const lastReport = await page.evaluate(() => window.reports[0]);
    await removeReport(5);
    await page.waitForSelector('#empty');
    check('会话刷新：最后一项失效后焦点回到刷新', await visibleFocus('btn-refresh'));
    await page.evaluate((report) => { window.reports.push(report); }, lastReport);
    await page.press('#btn-refresh', 'Enter');
    await page.waitForSelector('#btn-clear-all:enabled');
    await page.focus('#btn-clear-all');
    await removeReport(5);
    await page.waitForSelector('#empty');
    check('会话刷新：清空全部按钮停用后焦点回到刷新', await visibleFocus('btn-refresh'));
    await checkRowClear(page, lastReport, check);
  } finally {
    await page.close();
  }
}

async function checkRowClear(page, report, check) {
  // 复用独立会话页的模拟列表，避免清理真实标签页。先手动按 3、1、2 的顺序选择。
  await page.evaluate(({ report, type }) => {
    window.reports = [1, 2, 3, 4].map((tabId) => ({
      ...report, tabId, documentId: 'doc-' + tabId, reportId: 'report-' + tabId,
    }));
    const send = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = async (message) => {
      if (message.type !== type) return send(message);
      chrome.runtime.sendMessage = send;
      await new Promise((resolve) => { window.resumeSample = resolve; });
      return { ok: false };
    };
  }, { report, type: MSG.SESSION_SUMMARY });
  await page.press('#btn-refresh', 'Enter');
  const row = (tabId) => page.locator(`[data-tab-id="${tabId}"]`);
  for (const tabId of [3, 1, 2]) await row(tabId).locator('input').press('Space');
  await page.press('#btn-summary', 'Enter');
  await page.waitForFunction(() => !!window.resumeSample);
  await row(4).locator('.clear-session').press('Enter');
  await row(4).waitFor({ state: 'detached' });
  await page.evaluate(() => window.resumeSample());
  const order = () => page.locator('.order:visible').evaluateAll((badges) =>
    badges.sort((a, b) => Number(a.textContent) - Number(b.textContent)).map((el) => el.closest('tr').dataset.tabId).join());
  check('单页清理：清空未选项保留原勾选顺序，迟到的取样回复不能重写反馈',
    await order() === '3,1,2' && await page.isChecked('#select-visible') && await page.isEnabled('#btn-summary') &&
    !await page.textContent('#summary-status') && (await page.innerText('#feedback')).includes('已清空 1 个'));
  await row(1).locator('.clear-session').press('Enter');
  await row(1).waitFor({ state: 'detached' });
  check('单页清理：清空选中项仅移除对应报告，其余编号依次前移',
    await order() === '3,2' && await row(3).locator('.order').textContent() === '1' &&
    await row(2).locator('.order').textContent() === '2' && await page.isEnabled('#btn-trends-selected'));
  await page.evaluate(() => {
    window.reports.find((item) => item.tabId === 2).reportId = 'new-report';
  });
  await row(3).locator('.clear-session').press('Enter');
  await row(3).waitFor({ state: 'detached' });
  check('单页清理：其他标签页已替换的报告不会继承原来的勾选',
    !await row(2).locator('input').isChecked() && !await order() && await page.isDisabled('#btn-summary'));
}

export async function checkSelection({ context, extension, check, waitUntil }) {
  await checkStatusFilters({ context, extension, check });
  const sessions = await context.newPage();
  const popup = await context.newPage();
  const targets = [];
  await sessions.goto(extension + '/src/sessions/sessions.html');
  const original = await sessions.evaluate(async () => (await chrome.storage.local.get('settings')).settings);
  const settings = (value) => sessions.evaluate((settings) => chrome.storage.local.set({ settings }), value);
  const visible = '127.0.0.2';
  const hidden = '127.0.0.3';
  try {
    await settings({ whitelist: [visible, hidden], localOnly: true });
    // 三份同站点报告和一份筛选外的报告。页面全部由 Playwright 在本地提供。
    async function addPage(host) {
      const page = await context.newPage();
      targets.push(page);
      await page.route('**/*', (route) => route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><script type="application/json">{"fixture":"session selection"}</script>',
      }));
      await page.goto(`http://${host}/test-${targets.length}`);
    }
    for (const host of [visible, visible, visible, hidden]) await addPage(host);
    const ids = await sessions.evaluate(async (urls) => {
      const tabs = await chrome.tabs.query({});
      return urls.map((url) => tabs.find((tab) => tab.url === url).id);
    }, targets.map((page) => page.url()));
    const snapshot = (id) => sessions.evaluate(async (key) => (await chrome.storage.session.get(key))[key], tabKey(id));
    const row = (id) => sessions.locator(`[data-tab-id="${id}"]`);
    const box = (id) => row(id).locator('.select-session');
    const master = sessions.locator('#select-visible');
    const selected = sessions.locator('.select-session:checked');
    const button = sessions.locator('#btn-clear-selected');
    const [first, second, third, other] = ids;
    for (const id of ids) await row(id).waitFor();
    await sessions.fill('#site-search', visible);
    await box(first).press('Space');
    await sessions.selectOption('#sort-order', 'bytes');
    await sessions.click('#btn-refresh');
    await sessions.getByText('已刷新', { exact: true }).waitFor();
    check('选择清理：键盘勾选、排序和刷新保留同一份报告，主复选框显示部分选中',
      await box(first).isChecked() && await master.evaluate((el) => el.indeterminate) && await button.isEnabled());
    await checkDirectTransfer({ sessions, box, first, second, third, visible, hidden, check });
    await checkSummaryDownload({ sessions, visible, hidden, master, selected, box, first, check });
    await popup.goto(extension + '/src/redact/redact.html');
    await checkStatsMask({ sessions, controller: popup, visible, hidden, first, check });
    await master.check();
    await button.click();
    check('选择清理：全选只覆盖当前筛选结果，确认显示实际数量并默认聚焦取消',
      await selected.count() === 3 && (await sessions.innerText('#confirm-text')).includes('3 个标签页') &&
      await sessions.evaluate(() => document.activeElement.id === 'btn-cancel'));
    await sessions.keyboard.press('Escape');
    check('选择清理：Esc 取消并恢复操作焦点', await sessions.isHidden('#confirm') &&
      await sessions.evaluate(() => document.activeElement.id === 'btn-clear-selected'));
    await button.click();
    await sessions.fill('#site-search', hidden);
    await sessions.fill('#site-search', visible);
    check('选择清理：切换筛选词移除旧勾选和确认状态', !await selected.count() &&
      await button.isDisabled() && await sessions.isHidden('#confirm'));

    const old = await snapshot(first);
    await box(first).check();
    await button.click();
    await popup.goto(`${extension}/src/popup/popup.html?tabId=${first}`);
    await popup.click('#btn-rescan');
    await waitUntil(async () => {
      const latest = await snapshot(first);
      return latest?.reportId !== old.reportId && latest?.files.length;
    }, '重新扫描后生成新报告');
    await sessions.click('#btn-refresh');
    await sessions.waitForSelector('#confirm', { state: 'hidden' });
    await row(first).waitFor();
    check('选择清理：原文档重扫后旧勾选失效', await button.isDisabled() && !await box(first).isChecked());

    // 让一条清理消息持有上一轮的标识，核对后台拒绝、部分成功和刷新后的真实报告。
    await sessions.evaluate(({ type, tabId, reportId }) => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (message) => {
        if (message.type === type && message.tabId === tabId) {
          chrome.runtime.sendMessage = send;
          return send({ ...message, reportId });
        }
        return send(message);
      };
    }, { type: MSG.CLEAR, tabId: first, reportId: old.reportId });
    await sessions.setViewportSize({ width: 320, height: 340 });
    await box(first).check();
    await box(second).check();
    await button.press('Enter');
    await sessions.keyboard.press('Tab');
    await sessions.keyboard.press('Enter');
    await row(second).waitFor({ state: 'hidden' });
    check('选择清理：窄屏键盘清空后，刷新按钮和清理结果都在视口中',
      await sessions.evaluate(() => document.activeElement.id === 'btn-refresh' &&
        document.activeElement.getBoundingClientRect().top >= 0 &&
        document.getElementById('feedback').getBoundingClientRect().bottom <= innerHeight));
    const feedback = await sessions.innerText('#feedback');
    check('选择清理：旧报告被拒绝，显示成功和失败数量，刷新后保留新报告与未选项',
      feedback.includes('已清空 1 个') && feedback.includes('1 个清空失败') && !await selected.count() &&
      (await snapshot(first)).files.length === 1 && (await snapshot(second)).paused &&
      !(await snapshot(third)).paused && !(await snapshot(other)).paused);

    await sessions.emulateMedia({ colorScheme: 'dark' });
    await sessions.setViewportSize({ width: 340, height: 740 });
    await master.check();
    await button.click();
    check('选择清理：暗色窄屏确认可读，全选只覆盖剩下的两份报告',
      await sessions.evaluate(() => document.documentElement.scrollWidth <= innerWidth) &&
      (await sessions.innerText('#confirm-text')).includes('2 个标签页'));
    await sessions.click('#btn-confirm');
    await sessions.waitForSelector('#empty');
    await sessions.fill('#site-search', '');
    await row(other).waitFor();
    check('选择清理：仅清空所选报告，筛选外的报告仍可用',
      (await snapshot(first)).paused && (await snapshot(third)).paused && (await snapshot(other)).files.length === 1 &&
      !await box(other).isChecked() && await button.isDisabled());

    // 通信中断时，清理失败与刷新失败都应可见，并允许重新读取实际状态。
    await sessions.evaluate(({ clear, list }) => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      let interrupted = false;
      chrome.runtime.sendMessage = (message) => {
        if (message.type === clear) {
          interrupted = true;
          throw new Error('清理请求中断');
        }
        if (interrupted && message.type === list) {
          chrome.runtime.sendMessage = send;
          throw new Error('读取请求中断');
        }
        return send(message);
      };
    }, { clear: MSG.CLEAR, list: MSG.SESSIONS });
    await box(other).check();
    await button.click();
    await sessions.click('#btn-confirm');
    await sessions.locator('#error:not(:empty)').waitFor();
    check('选择清理：清理与刷新同时失败时保留操作反馈，移除旧站点和用量',
      (await sessions.innerText('#feedback')).includes('清空未完成') && !await row(other).count() &&
      !await sessions.innerText('#usage') && await sessions.evaluate(() => document.activeElement.id === 'btn-refresh'));
    await sessions.click('#btn-refresh');
    await row(other).waitFor();
    check('选择清理：重试后显示保留的报告并清空勾选', !await box(other).isChecked() &&
      !await sessions.innerText('#error') && await button.isDisabled());

    await sessions.setViewportSize({ width: 900, height: 900 });
    await Promise.all(targets.slice(0, 3).map((page) => page.reload()));
    for (const id of ids) await row(id).waitFor();
    await sessions.fill('#site-search', visible);
    await sessions.click('#btn-clear-all');
    const before = await sessions.innerText('#confirm-text');
    await addPage(hidden);
    await sessions.bringToFront();
    await sessions.locator('#session-count').filter({ hasText: '3 / 5' }).waitFor();
    check('全部清理：确认数量包含筛选外的报告，新增隐藏报告后撤销确认',
      before.includes('4 份报告') && await sessions.isHidden('#confirm') &&
      (await sessions.innerText('#feedback')).includes('报告列表已变化'));

    await sessions.fill('#site-search', '');
    await sessions.click('#btn-refresh');
    await sessions.getByText('已刷新', { exact: true }).waitFor();
    const rows = sessions.locator('#session-list tr');
    const target = Number(await rows.nth(1).getAttribute('data-tab-id'));
    await rows.nth(1).locator('.clear-session').dblclick({ delay: 95 });
    await row(target).waitFor({ state: 'hidden' });
    await sessions.waitForSelector('#btn-refresh:enabled');
    check('单页清理：双击第 2 行只清空目标，上移的下一行保持可用',
      await rows.count() === 4 && (await snapshot(target)).paused);

    await sessions.click('#btn-clear-all');
    await sessions.selectOption('#sort-order', 'updated');
    await sessions.click('#btn-refresh');
    await sessions.getByText('已刷新', { exact: true }).waitFor();
    check('全部清理：只改变排序和刷新同一批报告时保留确认', await sessions.isVisible('#confirm'));
    // 模拟列表刷新与提交之间有一个标识过期，核对后台实际拒绝旧的整批请求。
    await sessions.evaluate((type) => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (message) => {
        if (message.type !== type) return send(message);
        chrome.runtime.sendMessage = send;
        return send({ ...message, expectedReports: [crypto.randomUUID(), ...message.expectedReports.slice(1)] });
      };
    }, MSG.CLEAR_ALL);
    await sessions.click('#btn-confirm');
    await sessions.locator('#feedback').filter({ hasText: '报告列表已变化' }).waitFor();
    check('全部清理：过期确认被拒绝，报告数量相同时也须重新确认',
      await sessions.isHidden('#confirm') && await rows.count() === 4);
    await sessions.fill('#site-search', hidden);
    await sessions.click('#btn-clear-all');
    await sessions.click('#btn-confirm');
    await sessions.waitForSelector('#empty');
    check('全部清理：重新确认后清理当前全部报告，覆盖筛选外的站点',
      await rows.count() === 0 && await sessions.isDisabled('#btn-clear-all') &&
      (await sessions.innerText('#feedback')).includes('已清空 4 个'));
  } finally {
    await settings(original);
    await Promise.all([sessions, popup, ...targets].map((page) => page.close()));
  }
}
