// 展示用的小工具函数（纯函数）。

export function formatBytes(n) {
  if (n === undefined || n === null || Number.isNaN(n)) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function timeAgo(ts, now = Date.now()) {
  if (!ts) return '';
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 5) return '刚刚';
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
  return `${Math.round(s / 3600)} 小时前`;
}

/** 长 URL 的紧凑显示：同源时只显示路径。 */
export function shortUrl(url, pageUrl) {
  try {
    const u = new URL(url);
    const p = pageUrl ? new URL(pageUrl) : null;
    if (p && u.origin === p.origin) return u.pathname + u.search + u.hash;
    return u.host + u.pathname + u.search + u.hash;
  } catch {
    return url;
  }
}

export const CONFIDENCE_TEXT = { high: '高', medium: '中', low: '低' };

export const FILE_KIND_TEXT = { inline: '内联', loaded: '已加载', chunk: '分包', sourcemap: 'Sourcemap' };

export const FILE_STATUS_TEXT = {
  queued: '排队',
  running: '处理中',
  ok: '完成',
  cached: '缓存',
  error: '失败',
  skipped: '跳过',
  blocked: '拦截',
};
