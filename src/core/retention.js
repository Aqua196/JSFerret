// 固定起点，后续收集、浏览器唤醒和同源跨页累积均不延长保留时间。
export function expiresAt(snapshot, settings) {
  const minutes = settings?.retentionMinutes;
  if (!minutes || !snapshot || snapshot.paused || (!snapshot.pageUrl && !snapshot.privacyLimited)) return 0;
  const start = snapshot.startedAt;
  // 缺失起始时间的旧报告在开启自动清理后直接过期。
  return Number.isFinite(start) && start > 0 ? start + minutes * 60000 : 1;
}

export function isExpired(snapshot, settings, now = Date.now()) {
  const deadline = expiresAt(snapshot, settings);
  return deadline > 0 && deadline <= now;
}
