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
import { FAKE } from '../helpers/fake.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SHOTS = path.join(ROOT, 'test/e2e/output');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n      ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const site = createSiteServer();
const port = await site.listen(0);
const BASE = `http://localhost:${port}`;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jsferret-e2e-'));

let context;
try {
  context = await chromium.launchPersistentContext(profile, {
    headless: true,
    channel: 'chromium', // 默认的 headless shell 不支持扩展
    viewport: { width: 1100, height: 800 },
    acceptDownloads: true,
    args: [`--disable-extensions-except=${ROOT}`, `--load-extension=${ROOT}`],
  });
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
  const extId = new URL(sw.url()).host;
  check('插件加载，service worker 启动', !!extId);

  // 等 onInstalled 写完默认设置，再写测试设置（否则会被覆盖）
  await sleep(800);
  const testSettings = { whitelist: ['localhost'], fetchChunks: true, parseSourcemap: true, requestIntervalMs: 50 };
  await sw.evaluate((s) => chrome.storage.local.set({ settings: s }), testSettings);
  const stored = await sw.evaluate(async () => (await chrome.storage.local.get('settings')).settings);
  check('测试设置已写入', stored.whitelist[0] === 'localhost' && stored.fetchChunks);

  // —— 访问测试站点 ——
  const page = await context.newPage();
  await page.goto(`${BASE}/`);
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

  const secrets = vals('secret');
  for (const [name, v] of Object.entries({
    阿里云AK: FAKE.aliyunAkId(), 腾讯云SecretId: FAKE.tencentSecretId(), JWT: FAKE.jwt(), 华为云AK: FAKE.huaweiAk(),
    企业微信webhook: FAKE.wecomWebhook(), 钉钉webhook: FAKE.dingtalkWebhook(), 硬编码密码: FAKE.password(),
  })) check(`密钥：${name}`, secrets.has(v));
  const pii = vals('pii');
  check('个人信息：邮箱/手机号/身份证', pii.has('security@jsferret-demo.com') && pii.has('13912340987') && pii.has('11010519491231002X'), [...pii].join(', '));
  const ip = vals('ip');
  check('内网 IP：内联配置与跨域 CDN 脚本', ip.has('192.168.10.5:3306') && ip.has('10.20.30.40:8080'), [...ip].join(', '));
  const bucket = snap.findings.find((f) => f.value === 'demo-assets.oss-cn-hangzhou.aliyuncs.com');
  check('域名：OSS Bucket 识别', bucket && bucket.label === '阿里云 OSS Bucket');
  check('域名：跨域脚本中的内部域名', vals('domain').has('intranet-api.jsferret-demo.com'));

  const fileBy = (suffix) => snap.files.find((f) => f.url.endsWith(suffix) || f.id.endsWith(suffix));
  check('不存在的 chunk：识别 SPA 回退 HTML', fileBy('/static/js/99.ddd444.chunk.js')?.status === 'error' && /HTML/.test(fileBy('/static/js/99.ddd444.chunk.js')?.reason));
  check('JSONP 脚本：按边界规则跳过', fileBy('/api/jsonp?callback=cb')?.status === 'skipped');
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
  await popup.screenshot({ path: path.join(SHOTS, 'popup-secret.png') });
  await popup.click('#tabs button:nth-child(7)');
  await popup.screenshot({ path: path.join(SHOTS, 'popup-files.png') });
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

  // 弹窗尺寸下的截图（780×580）
  const small = await context.newPage();
  await small.setViewportSize({ width: 780, height: 580 });
  await small.goto(`chrome-extension://${extId}/src/popup/popup.html?tabId=${tabId}`);
  await small.evaluate(() => document.body.classList.remove('full'));
  await small.waitForSelector('.row');
  await small.screenshot({ path: path.join(SHOTS, 'popup.png') });

  // —— 设置页 ——
  const opts = await context.newPage();
  await opts.setViewportSize({ width: 1000, height: 1100 });
  await opts.goto(`chrome-extension://${extId}/src/options/options.html`);
  await opts.waitForSelector('#rule-table table');
  check('设置页：读取到已保存的白名单', (await opts.inputValue('textarea[name="whitelist"]')) === 'localhost');
  await opts.screenshot({ path: path.join(SHOTS, 'options.png') });
  await opts.fill('textarea[name="whitelist"]', 'localhost\nbad host');
  await opts.click('#btn-save');
  check('设置页：非法白名单行被拒绝', await opts.isVisible('#pattern-errors'));
  await opts.fill('textarea[name="whitelist"]', 'localhost\n*.jsferret-demo.com');
  await opts.click('#btn-save');
  await sleep(300);
  const saved = await sw.evaluate(async () => (await chrome.storage.local.get('settings')).settings.whitelist);
  check('设置页：保存生效', JSON.stringify(saved) === JSON.stringify(['localhost', '*.jsferret-demo.com']), JSON.stringify(saved));

  // —— 非白名单站点：127.0.0.1 ——
  site.log.length = 0;
  const other = await context.newPage();
  await other.goto(`http://127.0.0.1:${port}/`);
  await sleep(3000);
  const otherTab = await sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url && t.url.startsWith(u)).id, `http://127.0.0.1:${port}`);
  const otherSnap = await snapshot(otherTab);
  check('非白名单站点：插件未运行', otherSnap && !otherSnap.scope.enabled && otherSnap.findings.length === 0);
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

  // —— 重新扫描 ——
  const before = snap.findings.length;
  await popup.bringToFront();
  await popup.click('#btn-rescan');
  await sleep(5000);
  const after = await snapshot(tabId);
  check('重新扫描：结果重新生成', after && after.findings.length >= before * 0.9, `${before} → ${after?.findings.length}`);

  await sw.evaluate(async () => {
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
  check('关闭总开关立即阻止已有页面收集新内容', disabled?.scope.enabled === false &&
    !disabled.findings.some((f) => f.value === '/api/regression/disabled'));
} catch (e) {
  check('E2E 运行未出现异常', false, e.stack || String(e));
} finally {
  await context?.close();
  await site.close();
  fs.rmSync(profile, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
