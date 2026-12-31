import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchText } from '../../src/background/fetcher.js';

test('下载使用拒绝重定向与禁用 HTTP 缓存的选项', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('export const value = 1;'));
  const result = await fetchText('https://example.test/app.js', { credentials: 'include' });

  assert.equal(result.ok, true);
  assert.equal(fetch.mock.callCount(), 1);
  const [, opts] = fetch.mock.calls[0].arguments;
  assert.equal(opts.redirect, 'error');
  assert.equal(opts.cache, 'no-store');
  assert.equal(opts.credentials, 'include');
});

test('取消请求会中止正在等待的下载', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    await new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  const controller = new AbortController();
  const pending = fetchText('https://example.test/app.js', { signal: controller.signal });
  controller.abort();
  assert.equal((await pending).ok, false);
});
