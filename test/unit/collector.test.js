import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { MSG } from '../../src/shared/messages.js';

const collector = readFileSync(new URL('../../src/content/collector.js', import.meta.url), 'utf8');

function createPage() {
  const observers = [];
  const resources = [];
  class Observer {
    constructor(callback) {
      this.callback = callback;
      observers.push(this);
    }
    observe() { this.connected = true; }
    disconnect() { this.connected = false; }
  }
  const requests = [];
  const timers = new Set();
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), {
    readyState: 'complete',
    baseURI: 'https://page.test/',
    scripts: [{ textContent: '// synthetic page data' }],
  });
  let listener;
  const runtime = {
    id: 'test',
    onMessage: { addListener(fn) { listener = fn; } },
    sendMessage(message) {
      return new Promise((resolve) => requests.push({ message, resolve }));
    },
  };
  runInNewContext(collector, {
    chrome: { runtime }, document, window, URL,
    MutationObserver: Observer, PerformanceObserver: Observer,
    performance: { getEntriesByType: () => resources },
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  });
  return {
    window, document, requests, timers, observers, resources,
    send(type, token) { listener({ type, token }, { id: runtime.id }, () => {}); },
    async authorize(token, options = {}) {
      const { message, resolve } = requests.shift();
      assert.equal(message.type, MSG.PAGE_INIT);
      resolve({ enabled: true, token, ...options });
      await setImmediate();
    },
    flush() {
      for (const timer of timers) {
        timers.delete(timer);
        timer();
      }
    },
  };
}

test('授权响应迟于停用消息时，收集器保持停止状态', async () => {
  const page = createPage();
  assert.equal(page.observers.length, 0);
  page.send(MSG.STOP, 'previous');
  await page.authorize('previous');
  page.window.dispatchEvent(new Event('load'));
  assert.equal(page.observers.length, 0);
  assert.equal(page.timers.size, 0);
  assert.equal(page.requests.length, 0);
});

test('超长内联脚本只发送截断前缀，边界长度和普通脚本维持旧消息格式', async () => {
  const page = createPage();
  const limit = 2_000_000;
  const exact = 'x'.repeat(limit);
  const prefix = 'y'.repeat(limit);
  page.document.scripts = [
    { textContent: exact },
    { textContent: prefix + 'omitted', type: 'APPLICATION/JSON' },
    { textContent: '// synthetic page data', type: 'Z'.repeat(100_000) },
    { textContent: 'short' },
  ];
  await page.authorize('current');
  page.flush();
  const { message } = page.requests.shift();
  assert.equal(message.type, MSG.SCRIPTS);
  assert.equal(message.inline.length, 3);
  assert.equal(message.inline[0].text, exact);
  assert.equal('truncated' in message.inline[0], false);
  assert.equal(message.inline[1].text, prefix);
  assert.equal(message.inline[1].truncated, true);
  assert.equal(message.inline[1].type, 'application/json');
  assert.equal(message.inline[2].type.length, 128);
  assert.equal('droppedFiles' in message, false);

  page.document.scripts = [
    { textContent: exact + 'different' },
    { textContent: ' '.repeat(limit) + 'omitted meaningful text' },
  ];
  page.window.dispatchEvent(new Event('load'));
  page.flush();
  assert.equal(page.requests.length, 1);
  assert.equal(page.requests[0].message.inline.length, 0);
  assert.equal(page.requests[0].message.droppedFiles, 2);
});

test('累计字符预算允许较小文件填满余量，跨批次和重复扫描只累计一次遗漏', async () => {
  const page = createPage();
  const scripts = Array.from({ length: 8 }, (_, i) => ({
    textContent: String(i).repeat(i === 7 ? 1_999_984 : 2_000_000),
  }));
  scripts.push(
    { textContent: '// too long for remaining budget' },
    { textContent: 'a'.repeat(16) },
    { textContent: '// budget already exhausted' },
  );
  page.document.scripts = scripts;
  await page.authorize('current');
  page.flush();
  assert.equal(page.requests.length, 2);
  for (const { message } of page.requests) {
    assert.equal(message.inline.reduce((n, item) => n + item.text.length, 0), 8_000_000);
  }
  assert.equal(page.requests[0].message.droppedFiles, 2);
  assert.equal('droppedFiles' in page.requests[1].message, false);
  page.window.dispatchEvent(new Event('load'));
  assert.equal(page.timers.size, 0);
});

test('内联脚本数量达到上限后重复 DOM 回调去重，遗漏记录本身也有上限', async () => {
  const page = createPage();
  page.document.scripts = Array.from({ length: 501 }, (_, i) => ({
    nodeType: 1, nodeName: 'SCRIPT', textContent: '// synthetic script ' + i,
  }));
  await page.authorize('current', { analyzeExternal: false });
  const [mutations] = page.observers;
  mutations.callback([{ addedNodes: page.document.scripts }]);
  page.flush();
  assert.equal(page.requests.length, 1);
  const first = page.requests.shift().message;
  assert.equal(first.inline.length, 500);
  assert.equal(first.droppedFiles, 1);
  const extra = Array.from({ length: 2600 }, (_, i) => ({
    nodeType: 1, nodeName: 'SCRIPT', textContent: '// extra synthetic script ' + i,
  }));
  mutations.callback([{ addedNodes: [...page.document.scripts, ...extra] }]);
  page.flush();
  assert.equal(page.requests.length, 1);
  const second = page.requests.shift().message;
  assert.equal(second.droppedFiles, 2499);
  assert.equal(second.inline.length, 0);
  assert.equal(second.external.length, 0);
  mutations.callback([{ addedNodes: [{
    nodeType: 1, nodeName: 'SCRIPT', get textContent() { assert.fail('耗尽预算后不应再读正文'); },
  }] }]);
  assert.equal(page.timers.size, 0);
});

test('外链长度、规范化长度和数量上限共用去重计数，失效记录和重复资源不计入', async () => {
  const page = createPage();
  const resource = (name) => ({ name, responseStatus: 200, initiatorType: 'script' });
  const oversized = resource('https://page.test/' + 'a'.repeat(4097));
  page.resources.push(
    oversized,
    resource(oversized.name + '#fragment'),
    resource('https://page.test/' + '字'.repeat(600)),
    resource('data:,' + 'a'.repeat(4097)),
    { ...oversized, name: oversized.name + 'failed', responseStatus: 404 },
    ...Array.from({ length: 2001 }, (_, i) => resource('/scripts/' + i + '.js')),
    resource('/scripts/1.js#again'),
    resource('https://page.test/scripts/1.js#' + 'a'.repeat(4097)),
    resource('/scripts/2000.js#again'),
  );
  await page.authorize('current', { analyzeInline: false });
  const [performance] = page.observers;
  performance.callback({ getEntries: () => page.resources });
  page.flush();
  assert.equal(page.requests.length, 16);
  assert.equal(page.requests[0].message.droppedFiles, 3);
  assert.ok(page.requests.slice(1).every(({ message }) => !('droppedFiles' in message)));
  assert.ok(page.requests.every(({ message }) => !message.inline.length && message.external.length <= 128));
  const urls = page.requests.flatMap(({ message }) => message.external);
  assert.equal(new Set(urls).size, 2000);
  assert.ok(urls.every((url) => url.length <= 4096));
  page.window.dispatchEvent(new Event('load'));
  assert.equal(page.timers.size, 0);
});

test('停用会清空待发遗漏，新授权从零计数，禁用对应来源时跳过计数', async () => {
  const page = createPage();
  const resource = { name: 'https://page.test/' + 'z'.repeat(4097), responseStatus: 200, initiatorType: 'script' };
  page.resources.push(resource);
  await page.authorize('previous', { analyzeInline: false });
  assert.equal(page.timers.size, 1);
  page.send(MSG.STOP, 'previous');
  assert.equal(page.timers.size, 0);
  page.send(MSG.RESEND);
  await page.authorize('disabled', { analyzeInline: false, analyzeExternal: false });
  page.window.dispatchEvent(new Event('load'));
  assert.equal(page.timers.size, 0);
  page.send(MSG.RESEND);
  await page.authorize('current', { analyzeInline: false });
  page.flush();
  assert.equal(page.requests.length, 1);
  const message = page.requests[0].message;
  assert.equal(message.token, 'current');
  assert.equal(message.droppedFiles, 1);
  assert.equal(message.inline.length, 0);
  assert.equal(message.external.length, 0);
});

test('停止断开观察并取消待发批次，旧回调无法把内容带到新一轮', async () => {
  const page = createPage();
  await page.authorize('previous');
  const previous = page.observers.slice();
  assert.equal(previous.length, 2);
  assert.equal(page.timers.size, 1);
  page.send(MSG.STOP, 'previous');
  assert.ok(previous.every((observer) => !observer.connected));
  assert.equal(page.timers.size, 0);
  page.document.scripts = [];
  page.send(MSG.RESEND);
  await page.authorize('current');
  const node = { nodeType: 1, nodeName: 'SCRIPT', textContent: '// delayed mutation callback' };
  const records = [{ addedNodes: [node] }];
  records.getEntries = () => [{ name: '/old.js', initiatorType: 'script', responseStatus: 200 }];
  for (const observer of previous) observer.callback(records);
  page.flush();
  assert.equal(page.requests.length, 0);
});

test('上一轮的拒绝回复和停止消息不会影响新一轮，离开页面立即丢弃待发批次', async () => {
  const page = createPage();
  await page.authorize('previous');
  page.flush();
  const previous = page.requests.shift();
  assert.equal(previous.message.type, MSG.SCRIPTS);
  page.send(MSG.RESEND);
  await page.authorize('current');
  page.send(MSG.STOP, 'previous');
  previous.resolve({ ok: false, reason: 'stale' });
  await setImmediate();
  assert.equal(page.timers.size, 1);
  page.window.dispatchEvent(new Event('pagehide'));
  assert.ok(page.observers.every((observer) => !observer.connected));
  assert.equal(page.timers.size, 0);
});
