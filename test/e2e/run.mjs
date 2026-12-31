// 端到端测试：在真实 Chromium 中加载插件，访问本地测试站点，检查结果与"边界"。
//
//   npm run test:e2e
//
// 先运行 npm ci 和 npx playwright install chromium。
// 只访问 test/site 启动的本地服务器，不访问任何真实网站。
//
// 检查内容：
//   1. 各场景（内联、外链、分包、sourcemap、iframe、SPA……）的发现都被提取出来
//   2. 边界：插件发出的请求（Sec-Fetch-Dest: empty）全部是 .js/.map；提取出的接口从未被请求；
//      越界的 JS 引用被拦截；JSONP 接口不被重新请求；非白名单站点上插件不发任何请求
//   3. 角标、弹窗（搜索、导出）、设置页可用；截图保存到 test/e2e/output/

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createSiteServer } from '../site/server.mjs';
import { stageExtension } from '../helpers/extension.mjs';
import { FAKE } from '../helpers/fake.js';
import { checkLifecycle } from './lifecycle.mjs';
import { checkLocalOnly, checkPreferences } from './preferences.mjs';
import { checkComparison } from './compare.mjs';
import { checkLiveComparison } from './live-compare.mjs';
import { checkRedaction } from './redact.mjs';
import { checkTrends } from './trends.mjs';
import { checkLimits } from './limits.mjs';
import { checkSelection } from './selection.mjs';
import { checkPopupPrivacy } from './popup-privacy.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SHOTS = path.join(ROOT, 'test/e2e/output');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cleanup(name, release) {
  try {
    await release();
  } catch (error) {
    check(name, false, error.stack || String(error));
  }
}

let workspace, site, context;
try {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'jsferret-e2e-'));
  const extensionDir = stageExtension(ROOT, workspace);
  site = createSiteServer();
  const port = await site.listen(0);
  const BASE = `http://localhost:${port}`;
  context = await chromium.launchPersistentContext(path.join(workspace, 'profile'), {
    headless: true,
    channel: 'chromium', // 默认的 headless shell 不支持扩展
    viewport: { width: 1100, height: 800 },
    acceptDownloads: true,
    args: [
      '--host-resolver-rules=MAP localhost 127.0.0.1, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND',
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
    ],
  });
  // 合成页面由各测试的 page.route 直接响应，真实 HTTP 请求仅允许本轮的回环端口。
  const origins = new Set([BASE, `http://127.0.0.1:${port}`]);
  await context.route(/^https?:\/\//, (route) => {
    if (origins.has(new URL(route.request().url()).origin)) return route.continue();
    check('浏览器请求仅限本地测试站点', false);
    return route.abort('blockedbyclient');
  });
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
  const extId = new URL(sw.url()).host;
  const extension = `chrome-extension://${extId}`;
  check('插件加载，service worker 启动', !!extId);

  async function waitUntil(read, description, timeout = 10000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const value = await read();
      if (value) return value;
      await sleep(100);
    }
    throw new Error('等待超时 ' + description);
  }
  await waitUntil(() => sw.evaluate(async () => (await chrome.storage.local.get('settings')).settings), '初始化设置');
  const testSettings = { whitelist: ['localhost'], fetchChunks: true, parseSourcemap: true, requestIntervalMs: 50 };
  await sw.evaluate((s) => chrome.storage.local.set({ settings: s }), testSettings);
  const stored = await sw.evaluate(async () => (await chrome.storage.local.get('settings')).settings);
  check('测试设置已写入', stored.whitelist[0] === 'localhost' && stored.fetchChunks);

  // —— 访问测试站点 ——
  const page = await context.newPage();
  await page.goto(`${BASE}/private-route-marker?session=private-query-marker#private-fragment-marker`);
  const tabId = await sw.evaluate(async (base) => (await chrome.tabs.query({})).find((t) => t.url && t.url.startsWith(base)).id, BASE);

  async function snapshot(id) {
    return sw.evaluate(async (tid) => (await chrome.storage.session.get(`tab:${tid}`))[`tab:${tid}`] || null, id);
  }
  // 等待：至少 4 秒（SPA 脚本 1.5 秒后才插入），且连续两次没有进行中的任务、文件数不再变化
  let snap = null;
  let lastFiles = -1;
  let stable = 0;
  const t0 = Date.now();
  while (Date.now() - t0 < 40000) {
    await sleep(700);
    snap = await snapshot(tabId);
    if (!snap) continue;
    const n = snap.files.length;
    if (Date.now() - t0 > 4000 && snap.stats.pending === 0 && n === lastFiles) stable++;
    else stable = 0;
    lastFiles = n;
    if (stable >= 2) break;
  }
  if (!snap || stable < 2) throw new Error('等待标签页结果稳定超时');
  check('收到标签页结果快照', !!snap);
  check('作用域：白名单站点，允许主动拉取', snap?.scope?.enabled && snap?.scope?.active);

  const vals = (cat) => new Set(snap.findings.filter((f) => f.category === cat).map((f) => f.value));
  const api = vals('api');
  const expectApi = {
    '/api/v1/user/info': '外链 main.js',
    '/api/v1/order/{orderId}/cancel': '模板字符串',
    '/api/v1/user/{id}/profile': '字符串拼接',
    '/api/v1/report/export': '页面加载后删除 script 标签的 chunk（Resource Timing）',
    '/api/admin/users/delete': '未加载的 webpack chunk',
    '/api/chunk55/list': '未加载的 webpack chunk（无名字）',
    '/api/deep/nested-endpoint': 'chunk 中引用的 JS（递归）',
    '/api/internal/debug/dump': 'sourcemap（注释）',
    '/api/vendor/from-header-map': 'sourcemap（SourceMap 响应头）',
    '/api/inline-map/secret-route': '内联 data: sourcemap',
    '/api/frame/inner-notify': 'iframe 内联脚本',
    '/api/spa/late-endpoint': 'SPA 动态插入的脚本',
  };
  for (const [v, why] of Object.entries(expectApi)) check(`接口 ${v}（${why}）`, api.has(v), [...api].join(', '));
  check('sourcemap 中 node_modules 源码默认跳过', !api.has('/api/should-not-appear-node-modules'));
  check('JSONP 响应内容未被分析', !api.has('/api/jsonp/should-not-be-refetched'));

  const privateValues = [
    FAKE.aliyunAkId(), FAKE.tencentSecretId(), FAKE.jwt(), FAKE.huaweiAk(), FAKE.googleKey(),
    FAKE.wecomWebhook(), FAKE.dingtalkWebhook(), FAKE.password(), 'security@jsferret-demo.com',
    '13912340987', '11010519491231002X', 'private-query-marker', 'private-fragment-marker', 'private-route-marker',
  ];
  const protectedText = (text) => privateValues.every((v) => !text.includes(v));
  const isMasked = (ruleId) => snap.findings.some((f) => f.ruleId === ruleId && f.redacted && f.value === '已脱敏');
  for (const id of ['aliyun-ak-id', 'tencent-secret-id', 'jwt', 'accesskey-20-context', 'wecom-webhook', 'dingtalk-webhook', 'password-assignment']) {
    check(`敏感项只保留脱敏标记及规则信息 ${id}`, isMasked(id));
  }
  check('个人信息：邮箱、手机号、身份证均已脱敏', ['email', 'phone-cn', 'idcard-cn'].every(isMasked));
  check('整个会话快照无样例明文、页面参数和源码片段', protectedText(JSON.stringify(snap)) &&
    snap.pageUrl === BASE && snap.findings.every((f) => f.sources.every((s) => !s.snippet)));
  const ip = vals('ip');
  check('内网 IP：内联配置与跨域 CDN 脚本', ip.has('192.168.10.5:3306') && ip.has('10.20.30.40:8080'), [...ip].join(', '));
  const bucket = snap.findings.find((f) => f.value === 'demo-assets.oss-cn-hangzhou.aliyuncs.com');
  check('域名：OSS Bucket 识别', bucket && bucket.label === '阿里云 OSS Bucket');
  check('域名：跨域脚本中的内部域名', vals('domain').has('intranet-api.jsferret-demo.com'));

  const fileBy = (suffix) => snap.files.find((f) => f.url.endsWith(suffix) || f.id.endsWith(suffix));
  check('不存在的 chunk：识别 SPA 回退 HTML', fileBy('/static/js/99.ddd444.chunk.js')?.status === 'error' && /HTML/.test(fileBy('/static/js/99.ddd444.chunk.js')?.reason));
  check('JSONP 脚本：按边界规则跳过且移除参数', fileBy('/api/jsonp')?.status === 'skipped');
  check('越界 JS 引用：被拉取闸门拦截', fileBy('/cdn/should-not-fetch.js')?.status === 'blocked');
  check('跨域 CDN 脚本：已重新获取并分析', fileBy('/cdn/lib.js')?.status === 'ok');

  // —— 边界：服务器请求日志 ——
  const log = site.log.slice();
  const extRequests = log.filter((e) => e.dest === 'empty');
  check('插件确实发出了请求（用于下面的断言）', extRequests.length >= 5, `共 ${extRequests.length}`);
  const badExt = extRequests.filter((e) => !/\.(?:m?js|map)$/.test(e.path));
  check('插件发出的请求全部是 .js / .map', badExt.length === 0, badExt.map((e) => e.path + e.search).join(', '));
  const apiPaths = [...api].filter((v) => !v.includes('{'));
  const touched = log.filter((e) => apiPaths.includes(e.path));
  check('提取出的接口从未被请求（任何来源）', touched.length === 0, touched.map((e) => `${e.dest} ${e.path}`).join(', '));
  check('越界 JS 从未被请求', !log.some((e) => e.path === '/cdn/should-not-fetch.js'));
  check('JSONP 接口只被页面自己请求过一次', log.filter((e) => e.path === '/api/jsonp').length === 1);
  check('同一个文件没有被插件重复请求', new Set(extRequests.map((e) => e.host + e.path)).size === extRequests.length);

  // —— 角标 ——
  const badge = await sw.evaluate((tid) => chrome.action.getBadgeText({ tabId: tid }), tabId);
  check('角标显示发现数量', badge === String(snap.findings.length), `角标 ${badge}，实际 ${snap.findings.length}`);

  // —— 弹窗（以独立页面方式打开） ——
  fs.mkdirSync(SHOTS, { recursive: true });
  const popup = await context.newPage();
  await popup.setViewportSize({ width: 960, height: 720 });
  await popup.goto(`chrome-extension://${extId}/src/popup/popup.html?tabId=${tabId}`);
  await popup.waitForSelector('.row');
  const tabTexts = await popup.$$eval('#tabs button', (bs) => bs.map((b) => b.textContent));
  check('弹窗：分类标签带数量', tabTexts.length === 7 && /接口\d+/.test(tabTexts[0]), tabTexts.join(' | '));
  await popup.click('#tabs button:nth-child(1)');
  await popup.screenshot({ path: path.join(SHOTS, 'popup-api.png') });
  await popup.click('#tabs button:nth-child(5)');
  await popup.click('.row .row-main');
  check('弹窗：密钥展开后 DOM 及属性均无明文，禁止单条和批量复制', protectedText(await popup.content()) &&
    await popup.locator('.row .copy').first().isDisabled() && await popup.isDisabled('#btn-copy'));
  await popup.screenshot({ path: path.join(SHOTS, 'popup-secret.png') });
  await popup.click('#tabs button:nth-child(6)');
  check('弹窗：个人信息仅显示脱敏摘要', protectedText(await popup.content()) && await popup.isDisabled('#btn-copy'));
  await popup.click('#tabs button:nth-child(7)');
  await popup.screenshot({ path: path.join(SHOTS, 'popup-files.png') });
  for (const status of ['blocked', 'error', 'skipped']) {
    await popup.selectOption('#file-status', status);
    const count = snap.files.filter((file) => file.status === status).length;
    check(`文件处理概况与筛选一致 ${status}`, count > 0 && await popup.locator('#list .row').count() === count &&
      Number(await popup.textContent(`#status [data-status="${status}"] strong`)) === count);
  }
  await popup.selectOption('#file-status', 'all');
  await popup.click('#status');
  check('展开概况可查看处理和脱敏说明', await popup.isVisible('#report-info') && (await popup.textContent('#report-info')).includes('脱敏'));
  await popup.click('#status');
  await popup.click('#tabs button:nth-child(1)');
  await popup.fill('#search', 'admin');
  const rows = await popup.$$eval('.row .value', (els) => els.map((e) => e.textContent));
  check('弹窗：搜索过滤', rows.length > 0 && rows.every((r) => /admin/i.test(r)), rows.join(', '));
  // 渲染安全：值中如果有 HTML，必须作为文本显示
  const htmlInjected = await popup.$$eval('.list img, .list script, .list iframe', (els) => els.length);
  check('弹窗：没有注入任何来自网页的 HTML 元素', htmlInjected === 0);
  await popup.fill('#search', '');
  await popup.click('#btn-export');
  const [download] = await Promise.all([popup.waitForEvent('download'), popup.click('[data-export="paths"]')]);
  const exported = fs.readFileSync(await download.path(), 'utf8');
  check('弹窗：导出接口路径列表', exported.includes('/api/admin/users/delete\n') && download.suggestedFilename().endsWith('.paths.txt'));
  await popup.click('#btn-export');
  const [download2] = await Promise.all([popup.waitForEvent('download'), popup.click('[data-export="urls"]')]);
  const exportedUrls = fs.readFileSync(await download2.path(), 'utf8');
  check('弹窗：导出完整 URL 列表', exportedUrls.includes(`${BASE}/api/admin/users/delete\n`), exportedUrls.slice(0, 200));
  check('路径与 URL 导出没有明文样例和参数', protectedText(exported + exportedUrls));
  const exports = {};
  for (const kind of ['summary', 'json', 'txt']) {
    await popup.click('#btn-export');
    const [report] = await Promise.all([popup.waitForEvent('download'), popup.click(`[data-export="${kind}"]`)]);
    const text = fs.readFileSync(await report.path(), 'utf8');
    exports[kind] = text;
    if (kind === 'summary') {
      const summary = JSON.parse(text);
      check('统计摘要只含计数，内容与文件名均不包含站点或来源', summary.counts.api === api.size &&
        protectedText(text) && !text.includes('localhost') && !text.includes('/api/') && !text.includes('ruleId') &&
        /^jsferret-summary-\d{8}-\d{6}\.json$/.test(report.suggestedFilename()));
    } else {
      check(`弹窗：${kind} 报告只保留脱敏信息`, protectedText(text) && text.includes('已脱敏') && !text.includes('snippet'));
    }
  }
  await popup.click('#btn-export');
  await popup.keyboard.press('Escape');
  check('键盘：Escape 收起导出菜单并归还焦点', await popup.isHidden('#export-menu') &&
    await popup.evaluate(() => document.activeElement.id === 'btn-export'));
  await popup.focus('[role="tab"][aria-selected="true"]');
  await popup.keyboard.press('End');
  await popup.keyboard.press('Home');
  await popup.locator('.row-main').first().focus();
  await popup.keyboard.press('Enter');
  check('键盘：Home、End、回车切换分类并展开列表', await popup.locator('.row-main').first().getAttribute('aria-expanded') === 'true' &&
    await popup.locator('#tabs button').first().getAttribute('aria-selected') === 'true');
  await popup.keyboard.press('Enter');

  // 弹窗尺寸下的截图（780×580）
  const small = await context.newPage();
  await small.setViewportSize({ width: 780, height: 580 });
  await small.goto(`chrome-extension://${extId}/src/popup/popup.html?tabId=${tabId}`);
  await small.evaluate(() => document.body.classList.remove('full'));
  await small.waitForSelector('.row');
  await small.screenshot({ path: path.join(SHOTS, 'popup.png') });
  await small.emulateMedia({ colorScheme: 'dark' });
  await small.screenshot({ path: path.join(SHOTS, 'popup-dark.png') });
  await checkPopupPrivacy({ context, extension, popup, tabId, check, shots: SHOTS });

  // —— 设置页 ——
  const opts = await context.newPage();
  await opts.setViewportSize({ width: 1000, height: 900 });
  await opts.goto(`chrome-extension://${extId}/src/options/options.html`);
  await opts.waitForSelector('#rule-table table');
  check('设置页：读取到已保存的白名单', (await opts.inputValue('textarea[name="whitelist"]')) === 'localhost');
  const logBeforePreview = site.log.length;
  await opts.fill('#scope-preview', BASE + '/?session=private-query-marker');
  await opts.press('#scope-preview', 'Enter');
  check('授权预览：使用草稿并消除预览参数', await opts.getAttribute('#scope-preview-result', 'data-reason') === 'whitelisted' &&
    protectedText(await opts.inputValue('#scope-preview')));
  await opts.check('[name="localOnly"]');
  await opts.screenshot({ path: path.join(SHOTS, 'options.png') });
  await opts.uncheck('[name="localOnly"]');
  await opts.fill('[name="blacklist"]', 'localhost');
  check('授权预览：黑名单优先，预览没有请求也没有保存', await opts.getAttribute('#scope-preview-result', 'data-reason') === 'blacklist' &&
    site.log.length === logBeforePreview && !(await sw.evaluate(async () => (await chrome.storage.local.get('settings')).settings.blacklist?.length)));
  await opts.fill('[name="blacklist"]', '');
  await opts.fill('textarea[name="whitelist"]', 'localhost\nbad host');
  await opts.click('#btn-save');
  check('设置页：非法白名单行被拒绝', await opts.isVisible('#pattern-errors'));
  await opts.fill('textarea[name="whitelist"]', 'localhost\n*.jsferret-demo.com');
  await opts.click('#btn-save');
  await opts.waitForSelector('#save-status.ok');
  const saved = await sw.evaluate(async () => (await chrome.storage.local.get('settings')).settings.whitelist);
  check('设置页：保存生效', JSON.stringify(saved) === JSON.stringify(['localhost', '*.jsferret-demo.com']), JSON.stringify(saved));

  // —— 非白名单站点：127.0.0.1 ——
  site.log.length = 0;
  const other = await context.newPage();
  await other.goto(`http://127.0.0.1:${port}/`);
  await sleep(3000);
  const otherTab = await sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url && t.url.startsWith(u)).id, `http://127.0.0.1:${port}`);
  const otherSnap = await snapshot(otherTab);
  check('非白名单站点：没有创建分析记录', !otherSnap);
  check('非白名单站点：插件没有发出任何请求', !site.log.some((e) => e.dest === 'empty'), site.log.filter((e) => e.dest === 'empty').map((e) => e.path).join(', '));
  const otherBadge = await sw.evaluate((tid) => chrome.action.getBadgeText({ tabId: tid }), otherTab);
  check('非白名单站点：角标为空', otherBadge === '');
  const otherPopup = await context.newPage();
  await otherPopup.setViewportSize({ width: 780, height: 360 });
  await otherPopup.goto(`chrome-extension://${extId}/src/popup/popup.html?tabId=${otherTab}`);
  await otherPopup.evaluate(() => document.body.classList.remove('full'));
  await otherPopup.waitForSelector('#notice:not([hidden]) button');
  check('非白名单站点：弹窗提示并提供"加入白名单"按钮', /加入白名单：127\.0\.0\.1/.test(await otherPopup.textContent('#notice')));
  await otherPopup.screenshot({ path: path.join(SHOTS, 'popup-not-whitelisted.png') });
  await otherPopup.close();

  // 开启会话管理。用两个本地标签页检查单页清空、全部清空与关闭的行为。
  const second = await context.newPage();
  await second.goto(BASE + '/frame.html?session=private-query-marker');
  const secondId = await sw.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url).id, second.url());
  await waitUntil(async () => (await snapshot(secondId))?.findings?.length, '第二个标签页有结果');
  const [sessions] = await Promise.all([context.waitForEvent('page'), popup.click('#btn-sessions')]);
  await sessions.waitForSelector(`[data-tab-id="${secondId}"]`);
  check('会话管理：仅显示有结果的页面及统计', await sessions.locator('#session-list tr').count() === 2 &&
    protectedText(await sessions.content()) && !(await sessions.content()).includes('/api/') && sessions.url().startsWith(extension));
  await sessions.check('#select-visible');
  await sessions.locator('body').screenshot({ path: path.join(SHOTS, 'sessions.png') });
  await sessions.uncheck('#select-visible');
  await sessions.selectOption('#sort-order', 'bytes');
  check('会话管理：按占用降序排列', await sessions.locator('#session-list tr').first().getAttribute('data-tab-id') === String(tabId));
  await sessions.fill('#site-search', 'other.invalid');
  check('会话管理：根据来源站点过滤', !await sessions.locator('#session-list tr').count());
  await sessions.fill('#site-search', 'LOCALHOST');
  check('会话管理：忽略站点大小写', await sessions.locator('#session-list tr').count() === 2);
  await sessions.fill('#site-search', '');
  await sessions.click(`[data-tab-id="${secondId}"] .clear-session`);
  await waitUntil(async () => (await snapshot(secondId))?.paused, '单页清空');
  check('单独清理一个页面不影响其他页面', (await snapshot(tabId)).findings.length === snap.findings.length);
  await second.reload();
  await waitUntil(async () => (await snapshot(secondId))?.findings.length, '刷新后恢复');
  await sessions.waitForSelector(`[data-tab-id="${secondId}"]`);
  await sessions.click('#btn-clear-all');
  await sessions.keyboard.press('Escape');
  check('会话管理：Esc 取消批量清空', await sessions.isHidden('#confirm') && !(await snapshot(secondId)).paused);
  await sessions.click('#btn-clear-all');
  await sessions.click('#btn-confirm');
  await sessions.waitForSelector('#empty');
  await popup.waitForFunction(() => document.getElementById('scope-pill').textContent === '已暂停');
  const cleared = await Promise.all([snapshot(tabId), snapshot(secondId)]);
  check('批量清空：同时移除两页的所有结果、地址、标识与文件', cleared.every((s) =>
    s.paused && !s.token && !s.pageUrl && !s.files.length && !s.findings.length && !s.seen.length));
  await page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.src = '/frame.html';
    document.body.append(frame);
  });
  await sleep(1250);
  check('清空后新加入的同源子页面无法重新填入结果', (await snapshot(tabId)).paused && !(await snapshot(tabId)).files.length);
  await second.close();
  await waitUntil(async () => !(await snapshot(secondId)), '关闭标签页后清理快照');
  await sessions.close();

  // 合并测试会临时关闭关联选项，按撤权策略会清除含相关文件的会话。
  // 在清空之后执行，避免改变会话管理用例的输入。
  await opts.bringToFront();
  await checkPreferences({ opts, check });
  await opts.reload();
  await opts.waitForSelector('#rule-table table');
  const afterPreferences = await snapshot(tabId);
  check('设置合并与还原后，已清空的会话继续暂停', afterPreferences?.paused && !afterPreferences.files.length && !afterPreferences.findings.length);

  // —— 重新扫描 ——
  const before = snap.findings.length;
  await popup.bringToFront();
  await popup.click('#btn-rescan');
  await waitUntil(async () => {
    const state = await snapshot(tabId);
    return state?.findings.length >= before * 0.9 && !state.stats.pending;
  }, '主动重新扫描');
  const after = await snapshot(tabId);
  check('重新扫描：结果重新生成', after && after.findings.length >= before * 0.9, `${before} → ${after?.findings.length}`);

  await checkLifecycle({ context, extension, tabId, popup, opts, waitUntil, check, protectedText });
  await checkLocalOnly({ opts, popup, page, site, tabId, waitUntil, check });
  const comparison = { context, popup, original: exports.summary, report: exports.json, shots: SHOTS, check, protectedText };
  await checkComparison(comparison);
  await checkLiveComparison(comparison);
  await checkRedaction(comparison);
  await checkTrends({ context, extension, shots: SHOTS, check, protectedText });
  await popup.evaluate(async () => {
    const { settings } = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({ settings: { ...settings, enabled: false } });
  });
  await popup.waitForFunction(() => document.getElementById('scope-pill').textContent === '未运行');
  await page.evaluate(() => {
    const script = document.createElement('script');
    script.textContent = 'window.__disabledFixture = "/api/regression/disabled";';
    document.body.append(script);
  });
  await sleep(1100);
  const disabled = await snapshot(tabId);
  check('关闭总开关清空快照，阻止已有页面收集新内容', disabled?.scope.enabled === false &&
    disabled.paused && !disabled.token && !disabled.files.length && !disabled.findings.length);
  check('关闭总开关同步隐藏已打开弹窗的旧数据', await popup.isHidden('#list') && !await popup.locator('.row').count());
  await page.close();
  await popup.waitForFunction(() => document.getElementById('notice').textContent.includes('已关闭'));
  check('关闭目标页后独立弹窗不保留站点信息', (await popup.textContent('#site-host')) === '' && await popup.isDisabled('#btn-rescan'));
  await checkLimits({ context, extension, check, waitUntil });
  await checkSelection({ context, extension, check, waitUntil });
} catch (e) {
  check('执行浏览器测试', false, e.stack || String(e));
} finally {
  if (context) await cleanup('关闭浏览器', () => context.close());
  if (site) await cleanup('关闭本地测试站点', () => site.close());
  if (workspace) await cleanup('移除临时扩展和浏览器配置', () => {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 3 });
  });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exitCode = failed.length ? 1 : 0;
