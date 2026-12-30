import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { cancelBadge } from '../../src/background/badge.js';
import { createPipeline } from '../../src/background/pipeline.js';
import { TabState } from '../../src/background/tab-state.js';
import { evaluateScope } from '../../src/core/scope.js';
import { normalizeSettings } from '../../src/core/settings.js';

const pageUrl = 'https://fixture.test/';
const settings = normalizeSettings({ whitelist: ['fixture.test'], parseSourcemap: true, requestIntervalMs: 60000 });

function page(id) {
  const tab = new TabState(id);
  const documentId = 'doc-' + id;
  tab.reset({ documentId, pageUrl, scope: evaluateScope(pageUrl, settings) });
  const context = { frameId: 0, frameUrl: pageUrl, documentId, topDocumentId: documentId };
  return { tab, context };
}

// 先占住下载槽，再取消部分任务。放行时只推进一个请求间隔，避免靠实际耗时判断出队次序。
function fixture(t) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    calls.push({ url, signal });
    await pending;
    throw new Error('本地模拟下载结束');
  });
  const pipeline = createPipeline({
    getSettings: async () => settings,
    getEngine: async () => ({
      analyze: () => ({ findings: [], jsRefs: [], stats: { droppedFindings: 0 } }),
    }),
    isCurrentDocument: async () => true,
  });
  async function resume() {
    now += settings.requestIntervalMs;
    release();
    await setImmediate();
  }
  t.after(async () => {
    pipeline.cancelTab(1);
    pipeline.cancelTab(2);
    release();
    await setImmediate();
    cancelBadge(1);
    cancelBadge(2);
  });
  return { pipeline, calls, resume };
}

function inlineMap(index) {
  const text = '//# sourceMappingURL=fixture-' + index + '.js.map';
  return { hash: index + ':' + text.length, text };
}

function assertSettled(tab) {
  assert.equal(tab.stats.pending, 0);
  assert.ok(tab.files.every((file) => file.status !== 'running' && file.status !== 'queued'));
}

test('子文档离开时立即移除排队任务，下一次间隔留给仍有效的标签页', async (t) => {
  const { pipeline, calls, resume } = fixture(t);
  const first = page(1);
  const second = page(2);
  const child = { ...first.context, frameId: 1, documentId: 'child' };
  const inline = Array.from({ length: 6 }, (_, i) => inlineMap(i));
  await pipeline.handleScripts(first.tab, { inline, context: child });
  await pipeline.handleScripts(second.tab, { inline: [inlineMap(6)], context: second.context });
  assert.equal(first.tab.stats.pending, 6);
  assert.equal(second.tab.stats.pending, 1);
  assert.equal(calls.length, 1);
  pipeline.abortRequests((request) => request.tabId === 1 && request.context.documentId === 'child');
  assert.ok(calls[0].signal.aborted);
  assert.ok(!first.tab.files.some((file) => file.status === 'queued'));
  await resume();
  assert.deepEqual(calls.map((call) => call.url), [pageUrl + 'fixture-0.js.map', pageUrl + 'fixture-6.js.map']);
  assertSettled(first.tab);
  assertSettled(second.tab);
});

test('关闭标签页时中断在途下载并丢弃排队外链，另一标签页可继续处理', async (t) => {
  const { pipeline, calls, resume } = fixture(t);
  const first = page(1);
  const second = page(2);
  const external = Array.from({ length: 8 }, (_, i) => pageUrl + 'file-' + i + '.js');
  await pipeline.handleScripts(first.tab, { external, context: first.context });
  await pipeline.handleScripts(second.tab, { external: [pageUrl + 'other.js'], context: second.context });
  await setImmediate();
  assert.equal(calls.length, 4);
  assert.equal(first.tab.stats.pending, external.length);
  pipeline.cancelTab(first.tab.tabId);
  assert.ok(calls.every((call) => call.signal.aborted));
  await resume();
  assert.deepEqual(calls.map((call) => call.url), [...external.slice(0, 4), pageUrl + 'other.js']);
  assertSettled(first.tab);
  assertSettled(second.tab);
});
