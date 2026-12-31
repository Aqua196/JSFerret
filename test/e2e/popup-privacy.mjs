import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { exportSummaryFile, parseSummary, parseSummaryFile } from '../../src/core/summary.js';
import { MSG } from '../../src/shared/messages.js';
import { exportReportHTML } from '../../src/shared/report-html.js';

const toggle = '#btn-stats-only';
const key = 'jsferret.statsOnly';
const anonymous = (text) => !/localhost|private-display-marker|\/api\//i.test(text);

async function downloadSequence(page) {
  const [file] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('Enter')]);
  const text = await readFile(await file.path(), 'utf8');
  const items = parseSummaryFile(text);
  return {
    text,
    valid: file.suggestedFilename() === 'jsferret-sequence.json' && anonymous(text) &&
      !text.includes('exportedAt') && items?.length === 1 && items[0].exportedAt === null,
  };
}

async function downloadHTML(page) {
  const [file] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('Enter')]);
  const text = await readFile(await file.path(), 'utf8');
  return {
    text,
    valid: file.suggestedFilename() === 'jsferret-report.html' && anonymous(text) &&
      !/<script|https?:\/\/|exportedAt|\d{4}-\d{2}-\d{2}T/i.test(text),
  };
}

async function concealed(page) {
  return anonymous(await page.content()) && await page.evaluate(() =>
    !document.querySelector('.row, #tabs button, #notice button') &&
    !document.getElementById('site-host').title && !document.getElementById('site-host').textContent &&
    !document.getElementById('search').value && !document.getElementById('export-base').value &&
    document.getElementById('btn-copy').disabled && document.getElementById('btn-export').disabled &&
    document.getElementById('export-menu').hidden && document.getElementById('btn-rescan').hidden);
}

function watchDetails() {
  window.detailsShown = false;
  new MutationObserver(() => {
    if (document.querySelector('.row, #site-host[title]:not([title=""])') ||
        document.getElementById('export-base')?.value) window.detailsShown = true;
  }).observe(document, { childList: true, subtree: true, attributes: true });
}

// 用工具栏弹窗的布局测试“新标签页”。仅向此窗口发送关闭事件，保留共用的原标签页。
async function checkHeaderFocus(context, extension, tabId, check) {
  const page = await context.newPage();
  try {
    await page.addInitScript((tabId) => {
      chrome.tabs.query = async () => [{ id: tabId }];
      const removed = chrome.tabs.onRemoved;
      const add = removed.addListener.bind(removed);
      removed.addListener = (listener) => {
        window.closeOriginal = () => listener(tabId);
        add(listener);
      };
    }, tabId);
    const open = async () => {
      await page.goto(extension + '/src/popup/popup.html');
      await page.waitForSelector('#btn-clear:enabled');
    };
    for (const id of ['btn-rescan', 'btn-expand']) {
      await open();
      await page.focus('#' + id);
      const moved = await page.evaluate((id) => {
        const button = document.getElementById(id);
        if (document.activeElement !== button) return false;
        window.closeOriginal();
        return button.disabled && document.activeElement.id === 'scope-pill' &&
          document.getElementById('notice').textContent.includes('已关闭');
      }, id);
      await page.keyboard.press('Tab');
      check(`弹窗键盘：原标签页关闭后，${await page.textContent('#' + id)}停用，焦点从状态移至隐私开关`,
        moved && await page.evaluate(() => document.activeElement.id === 'btn-stats-only'));
    }
    await open();
    await page.focus('#btn-rescan');
    await page.focus('#btn-options');
    await page.evaluate(() => window.closeOriginal());
    check('弹窗键盘：原标签页关闭时保留用户已移到设置的焦点',
      await page.isDisabled('#btn-rescan') && await page.evaluate(() => document.activeElement.id === 'btn-options'));
    await open();
    await page.focus('#btn-expand');
    check('弹窗键盘：原标签页关闭时焦点留在当前对话框内', await page.evaluate(() => {
      const dialog = document.createElement('dialog');
      const button = document.createElement('button');
      dialog.append(button);
      document.body.append(dialog);
      dialog.showModal();
      window.closeOriginal();
      return document.activeElement === button && document.getElementById('btn-expand').disabled;
    }));
  } finally {
    await page.close();
  }
}

// 只替换当前测试窗口的回复，避免修改共用的授权设置和原标签页。
async function checkRevalidation(page, tabId, check) {
  await page.evaluate((type) => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = async (message) => {
      if (message.type !== type) return send(message);
      const reply = await send(message);
      return new Promise((resolve) => { window.finishVerification = () => resolve(reply); });
    };
  }, MSG.VERIFY_REPORT);
  await page.press(toggle, 'Enter');
  await page.waitForFunction(() => !!window.finishVerification);
  check('仅显示统计：恢复明细前重新核验，等待期间不显示旧站点及详情',
    await page.isHidden('#statistics') && await page.isDisabled('#btn-html') && !await page.locator('.row').count() &&
    anonymous(await page.content()) && !await page.inputValue('#export-base'));
  await page.evaluate(({ type, tabId }) => {
    chrome.webNavigation.getFrame = async () => ({
      documentId: 'new-document', documentLifecycle: 'active', url: 'about:blank',
    });
    const channel = new BroadcastChannel(type);
    channel.postMessage(tabId);
    channel.close();
  }, { type: MSG.TAB_NAVIGATED, tabId });
  await page.waitForFunction(() => document.getElementById('notice').textContent.includes('HTTP'));
  await page.evaluate(() => window.finishVerification());
  check('仅显示统计：换页后迟到的核验回复无法重新显示旧报告',
    await page.isHidden('#list') && !await page.locator('.row').count() &&
    anonymous(await page.content()) && await page.isDisabled('#btn-export'));

  await page.press(toggle, 'Enter');
  await page.reload();
  await page.waitForSelector('#statistics');
  await page.evaluate(() => {
    chrome.storage.local.get = async () => ({ settings: { enabled: false } });
  });
  await page.press(toggle, 'Enter');
  await page.waitForFunction(() => document.getElementById('notice').textContent.includes('已停用'));
  check('仅显示统计：撤权后退出统计模式不恢复原报告',
    await page.isHidden('#list') && !await page.locator('.row').count() && await page.isDisabled('#btn-export') &&
    !await page.inputValue('#export-base') && anonymous(await page.content()));
}

export async function checkPopupPrivacy({ context, extension, tabId, popup, shots, check }) {
  await checkHeaderFocus(context, extension, tabId, check);
  const url = `${extension}/src/popup/popup.html?tabId=${tabId}`;
  const original = await popup.evaluate((key) => localStorage.getItem(key), key);
  const existing = context.pages().filter((p) => p.url() === url);
  const page = await context.newPage();
  const reopened = await context.newPage();
  try {
    await page.setViewportSize({ width: 780, height: 580 });
    await page.goto(url);
    await page.waitForSelector('.row');
    await page.press('#btn-export', 'Tab');
    await page.keyboard.press('Enter');
    check('弹窗键盘：跳过结果列表，直接聚焦会话管理入口',
      await page.evaluate(() => document.activeElement.id === 'btn-sessions'));
    await page.locator('.row-main').first().click();
    await page.selectOption('#min-conf', 'medium');
    const counts = await page.locator('#tabs .count').allTextContents();
    await page.fill('#search', 'private-display-marker');
    await page.press('#btn-export', 'Enter');
    await page.keyboard.press('Tab');
    check('弹窗键盘：带时间的摘要之后可直接选择无时间摘要',
      await page.locator('[data-export="sequence"]:focus').count() === 1);
    const menuSequence = await downloadSequence(page);
    check('弹窗：无时间摘要省略时间和页面标识，下载后收起菜单并归还焦点',
      menuSequence.valid && await page.isHidden('#export-menu') &&
      await page.evaluate(() => document.activeElement.id === 'btn-export'));
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    check('弹窗键盘：无时间 JSON 后紧接无时间 HTML', await page.locator('[data-export="html"]:focus').count() === 1);
    const menuHTML = await downloadHTML(page);
    check('弹窗：匿名 HTML 与无时间摘要一致，下载后收起菜单并归还焦点',
      menuHTML.valid && menuHTML.text === exportReportHTML(parseSummaryFile(menuSequence.text)) &&
      await page.isHidden('#export-menu') && await page.evaluate(() => document.activeElement.id === 'btn-export'));
    await page.click('#btn-export');
    await page.fill('#export-base', 'https://private-display-marker.invalid');
    await popup.focus('#btn-rescan');
    await page.press(toggle, 'Space');
    await page.waitForSelector('#statistics');
    await popup.waitForSelector('#statistics');
    check('仅显示统计：其他窗口中聚焦的控件隐藏后，焦点回到隐私开关',
      await popup.evaluate(() => document.activeElement.id === 'btn-stats-only'));
    check('仅显示统计：清空搜索、导出前缀、站点、明细及辅助标签，其他窗口同步遮蔽',
      await concealed(page) && await concealed(popup) && await page.getAttribute(toggle, 'aria-pressed') === 'true' &&
      await page.evaluate(() => document.activeElement.id === 'btn-stats-only'));
    const shown = await page.locator('.stats-group:first-child dd').allTextContents();
    check('仅显示统计：分类计数与正常视图一致，停用复制',
      shown.join() === counts.slice(0, -1).join() &&
      await page.evaluate(() => !document.dispatchEvent(new Event('copy', { cancelable: true }))));
    await page.keyboard.press('/');
    check('仅显示统计：快捷键不会移入隐藏控件', await page.evaluate(() => document.activeElement.id === 'btn-stats-only'));
    await page.screenshot({ path: path.join(shots, 'popup-statistics.png') });
    const [file] = await Promise.all([page.waitForEvent('download'), page.press('#btn-summary', 'Enter')]);
    const text = await readFile(await file.path(), 'utf8');
    const summary = parseSummary(text);
    check('仅显示统计：下载的匿名 JSON 与屏幕计数一致，文件名和内容均无站点',
      summary?.minConfidence === 'medium' && anonymous(file.suggestedFilename() + text) &&
      Object.values(summary.counts).join() === shown.join() &&
      Object.values(summary.files).reduce((sum, value) => sum + value, 0) === Number(counts.at(-1)));
    await page.keyboard.press('Tab');
    const statsSequence = await downloadSequence(page);
    check('仅显示统计：两种视图的无时间摘要一致，保留全部计数和下载按钮焦点',
      statsSequence.valid && statsSequence.text === menuSequence.text &&
      statsSequence.text === exportSummaryFile([summary], { hideTime: true }) &&
      await page.evaluate(() => document.activeElement.id === 'btn-sequence'));
    await page.keyboard.press('Tab');
    const statsHTML = await downloadHTML(page);
    check('仅显示统计：两种视图的匿名 HTML 一致，省略时间、来源和脚本，保留按钮焦点',
      statsHTML.valid && statsHTML.text === menuHTML.text && statsHTML.text === exportReportHTML([summary]) &&
      await page.evaluate(() => document.activeElement.id === 'btn-html'));

    await reopened.addInitScript(watchDetails);
    await reopened.setViewportSize({ width: 320, height: 540 });
    await reopened.emulateMedia({ colorScheme: 'dark' });
    await reopened.goto(url);
    await reopened.waitForSelector('#statistics');
    check('仅显示统计：新窗口首次加载没有明细闪回，320 像素宽度下可用',
      await concealed(reopened) && await reopened.evaluate(() =>
        !window.detailsShown && document.documentElement.scrollWidth <= innerWidth &&
        [...document.querySelectorAll('.stats-exports button')].every((button) =>
          button.clientWidth > 0 && button.scrollWidth <= button.clientWidth && button.getBoundingClientRect().right <= innerWidth)));
    await reopened.screenshot({ path: path.join(shots, 'popup-statistics-dark.png') });
    await checkRevalidation(reopened, tabId, check);
    check('仅显示统计：其他窗口关闭开关后，共享中的窗口继续隐藏',
      await page.isVisible('#statistics') && await concealed(page));
    await page.addInitScript(watchDetails);
    await page.reload();
    await page.waitForSelector('#statistics');
    check('仅显示统计：共享窗口刷新仍隐藏明细，保留其他窗口关闭的全局偏好',
      await concealed(page) && await page.isHidden('#btn-sessions') &&
      await page.evaluate((key) => !window.detailsShown && localStorage.getItem(key) === '0', key));
    await page.press(toggle, 'Enter');
    await page.waitForSelector('.row');
    await page.reload();
    await page.waitForSelector('.row');
    check('仅显示统计：本页主动恢复后再次刷新仍使用明细视图',
      await page.getAttribute(toggle, 'aria-pressed') === 'false' && await page.isHidden('#statistics'));
    await page.focus('#btn-clear');
    await reopened.evaluate((key) => localStorage.setItem(key, '1'), key);
    await page.waitForSelector('#statistics');
    check('仅显示统计：其他窗口开启统计使清空暂时停用时，焦点回到隐私开关',
      await concealed(page) && await page.evaluate(() => document.activeElement.id === 'btn-stats-only'));
    await page.press(toggle, 'Enter');
    await page.waitForSelector('.row');
    await page.focus('#btn-sessions');
    await reopened.evaluate((key) => {
      localStorage.setItem(key, '1');
      localStorage.setItem(key, '0');
    }, key);
    await page.waitForSelector('#statistics');
    check('仅显示统计：其他窗口快速开关仍能遮住已打开的报告',
      await concealed(page) && await page.isHidden('#btn-sessions') &&
      await page.evaluate(() => document.activeElement.id === 'btn-stats-only'));

    await reopened.reload();
    await reopened.waitForSelector('.row');
    await reopened.evaluate((type) => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = async (message) => message.type === type ? { ok: false } : send(message);
    }, MSG.VERIFY_REPORT);
    await reopened.press(toggle, 'Enter');
    await reopened.waitForFunction(() => document.getElementById('notice').textContent.includes('核验失败'));
    const warning = await reopened.textContent('#notice');
    check('仅显示统计：核验失败提示可执行的恢复操作，继续隐藏站点和明细',
      warning.includes('刷新原页面') && !warning.includes('重新扫描') && await concealed(reopened) &&
      await reopened.isDisabled('#btn-html'));

    // 仅在这个窗口模拟清空后的暂停快照，不动后续测试共用的报告。
    await page.evaluate((type) => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = async (message) => {
        if (message.type !== type) return send(message);
        chrome.storage.session.get = async (key) => ({
          [key]: { tabId: message.tabId, documentId: message.documentId, paused: true, privacyLimited: true },
        });
        return { ok: true };
      };
    }, MSG.CLEAR);
    await page.press('#btn-clear', 'Enter');
    await page.waitForFunction(() => document.getElementById('scope-pill').textContent === '已暂停');
    check('仅显示统计：清空暂停后移除计数和匿名下载，保留隐私开关',
      await concealed(page) && !await page.locator('#stats-counts dd').count() && await page.isDisabled('#btn-summary') &&
      await page.isDisabled('#btn-sequence') && await page.isDisabled('#btn-html') &&
      await page.getAttribute(toggle, 'aria-pressed') === 'true');
    await page.press(toggle, 'Enter');
    await page.waitForFunction(() => document.getElementById('scope-pill').textContent === '已暂停');
    const paused = await page.textContent('#notice');
    check('仅显示统计：手动恢复后说明结果已清空和恢复方式，来源继续隐藏',
      paused.includes('已清空') && paused.includes('重新扫描') && await page.isVisible('#btn-rescan') &&
      await page.isHidden('#list') && anonymous(await page.content()));

    // 只在这个窗口模拟启用自动清理，并在窗口恢复焦点时越过截止时间。
    await page.addInitScript(() => {
      const get = chrome.storage.local.get.bind(chrome.storage.local);
      chrome.storage.local.get = async (key) => {
        const data = await get(key);
        if (data.settings) data.settings.retentionMinutes = 1440;
        return data;
      };
    });
    await page.reload();
    await page.waitForSelector('.row');
    await page.focus('#btn-clear');
    const expired = await page.evaluate(() => {
      const now = Date.now;
      try {
        Date.now = () => now() + 2 * 86400000;
        window.dispatchEvent(new Event('focus'));
        return document.activeElement.id === 'scope-pill' && document.getElementById('btn-clear').disabled &&
          document.getElementById('notice').textContent.includes('已到期');
      } finally {
        Date.now = now;
      }
    });
    await page.keyboard.press('Tab');
    check('报告到期：清空按钮停用后焦点回到暂停状态，Tab 可继续移至重新扫描',
      expired && await page.evaluate(() => document.activeElement.id === 'btn-rescan'));
  } finally {
    await Promise.all([page.close(), reopened.close()]);
    for (const previous of existing) {
      if (await previous.getAttribute(toggle, 'aria-pressed') === 'true') await previous.press(toggle, 'Enter');
      await previous.waitForSelector('#btn-export:enabled');
    }
    await popup.evaluate(({ key, original }) => {
      if (original === null) localStorage.removeItem(key);
      else localStorage.setItem(key, original);
    }, { key, original });
  }
}
