// 网络层：请求队列（Lane）+ 带大小上限的文本下载。
//
// 两条队列：
//   loadedLane  重新拉取页面已加载的脚本。这些请求页面刚刚发过，并发 4、不限速。
//   activeLane  主动拉取（chunk、sourcemap）。页面没有发过这些请求，串行 + 设置里的请求间隔。
// 所有请求在进入队列之前都已经过 core/fetch-policy.js 的 checkFetch() 检查。

import { formatBytes } from '../shared/format.js';

const MAX_LANE_JOBS = 512;

export class Lane {
  /**
   * @param {object} o
   * @param {number} o.concurrency  最大并发
   * @param {() => number} o.interval  两次请求开始之间的最小间隔（毫秒），每次读取（设置可能变化）
   */
  constructor({ concurrency = 1, interval = () => 0 } = {}) {
    this.concurrency = concurrency;
    this.interval = interval;
    this.queue = [];
    this.running = 0;
    this.lastStart = 0;
    this.timer = null;
    this.seq = 0;
  }

  /** 加入任务。priority 越小越先执行；tag 用于批量取消（例如标签页跳转后丢弃旧任务）。 */
  push(fn, { priority = 0, tag = null } = {}) {
    if (this.size >= MAX_LANE_JOBS) return false;
    const job = { fn, priority, tag, seq: this.seq++ };
    let i = this.queue.length;
    while (i > 0 && this.queue[i - 1].priority > priority) i--;
    this.queue.splice(i, 0, job);
    this.pump();
    return true;
  }

  /** 丢弃尚未开始的任务，返回被丢弃的 tag 列表。 */
  drop(predicate) {
    const dropped = [];
    this.queue = this.queue.filter((j) => {
      if (predicate(j.tag)) {
        dropped.push(j.tag);
        return false;
      }
      return true;
    });
    if (!this.queue.length && this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    return dropped;
  }

  get size() {
    return this.queue.length + this.running;
  }

  pump() {
    if (this.timer) return;
    while (this.running < this.concurrency && this.queue.length) {
      const wait = this.lastStart + this.interval() - Date.now();
      if (wait > 0) {
        this.timer = setTimeout(() => {
          this.timer = null;
          this.pump();
        }, wait);
        return;
      }
      const job = this.queue.shift();
      this.running++;
      this.lastStart = Date.now();
      Promise.resolve()
        .then(job.fn)
        .catch(() => console.warn('[JSFerret] 后台任务失败'))
        .finally(() => {
          this.running--;
          this.pump();
        });
    }
  }
}

const HTML_SNIFF_RE = /^\s*(?:<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>])/i;

/**
 * 下载文本，带大小上限与 HTML 识别。
 * 返回 { ok: true, text, bytes, status, finalUrl, contentType, sourcemapHeader }
 *   或 { ok: false, reason, status? }
 * HTML 识别的原因：SPA 服务器对不存在的路径常常返回 index.html + 200，不识别的话会把首页当成 chunk 分析。
 */
export async function fetchText(url, { credentials = 'omit', maxBytes = 10 * 1024 * 1024, timeoutMs = 20000, signal } = {}) {
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(() => controller.abort(new DOMException('超时', 'TimeoutError')), timeoutMs);
  try {
    return await downloadText(url, { credentials, maxBytes, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
  }
}

async function downloadText(url, { credentials, maxBytes, signal }) {
  let res;
  try {
    res = await fetch(url, {
      method: 'GET',
      credentials,
      cache: 'no-store',
      redirect: 'error',
      signal,
    });
  } catch (e) {
    return { ok: false, reason: e?.name === 'TimeoutError' ? '超时' : '网络错误' };
  }
  const contentType = res.headers.get('content-type') || '';
  const meta = {
    status: res.status,
    finalUrl: res.url || url,
    contentType,
    sourcemapHeader: res.headers.get('sourcemap') || res.headers.get('x-sourcemap') || null,
  };
  if (!res.ok) {
    cancel(res);
    return { ok: false, reason: `HTTP ${res.status}`, ...meta };
  }
  if (/text\/html/i.test(contentType)) {
    cancel(res);
    return { ok: false, reason: '返回的是 HTML（可能是 SPA 回退页或登录页）', ...meta };
  }
  const declared = Number(res.headers.get('content-length'));
  if (declared && declared > maxBytes) {
    cancel(res);
    return { ok: false, reason: `文件过大（${formatBytes(declared)}，上限 ${formatBytes(maxBytes)}）`, ...meta };
  }
  // 流式读取，超过上限立即中止（content-length 可能缺失或不准确）
  const reader = res.body ? res.body.getReader() : null;
  const chunks = [];
  let total = 0;
  if (reader) {
    for (;;) {
      let r;
      try {
        r = await reader.read();
      } catch (e) {
        return { ok: false, reason: e?.name === 'TimeoutError' ? '超时' : '读取失败', ...meta };
      }
      if (r.done) break;
      total += r.value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        return { ok: false, reason: `文件过大（超过 ${formatBytes(maxBytes)}）`, ...meta };
      }
      chunks.push(r.value);
    }
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    buf.set(c, offset);
    offset += c.byteLength;
  }
  const text = new TextDecoder('utf-8').decode(buf);
  if (HTML_SNIFF_RE.test(text.slice(0, 512))) {
    return { ok: false, reason: '返回的是 HTML（可能是 SPA 回退页或登录页）', ...meta };
  }
  return { ok: true, text, bytes: total, ...meta };
}

function cancel(res) {
  try {
    if (res.body) res.body.cancel().catch(() => {});
  } catch {
    /* ignore */
  }
}
