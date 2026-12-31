// 统计模式在扩展窗口间同步。开启时也记住当前标签页的遮蔽偏好，
// 这样在其他窗口退出统计模式不会让正在演示的来源自动重现。
const key = 'jsferret.hideOrigins';
const statsKey = 'jsferret.statsOnly';

export function originMask() {
  let reason = '';
  try {
    if (localStorage.getItem(statsKey) === '1') {
      reason = '已开启「仅显示统计」。如需查看来源，请先在弹窗中关闭此模式。';
    }
  } catch {
    reason = '无法读取隐私偏好，已自动隐藏来源。';
  }
  if (reason) rememberOriginMask(true);
  try {
    return { hidden: Boolean(reason) || sessionStorage.getItem(key) === '1', reason };
  } catch {
    return { hidden: true, reason };
  }
}

export function watchOriginMask(update) {
  const sync = () => update(originMask());
  window.addEventListener('storage', (event) => {
    if (event.key !== statsKey && event.key !== null) return;
    // 连续快速切换时，读取到的当前值可能已经是关闭状态。
    if (event.key === statsKey && event.newValue === '1') rememberOriginMask(true);
    sync();
  });
  window.addEventListener('pageshow', sync);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) sync();
  });
  sync();
}

export function rememberOriginMask(hidden) {
  try {
    if (hidden) sessionStorage.setItem(key, '1');
    else sessionStorage.removeItem(key);
  } catch {
    // 存储被禁用时仍可在当前页面切换显示。
  }
}
