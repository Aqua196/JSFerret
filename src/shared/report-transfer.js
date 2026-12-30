// 扩展页面间的一次性交接。地址和历史记录只留下工具路径，接收方沿用文件导入的校验。
const pages = {
  redact: '/src/redact/redact.html',
  compare: '/src/compare/compare.html',
  trends: '/src/trends/trends.html',
};
const sessions = '/src/sessions/sessions.html';
const ready = 'jsferret:summary-ready';
const timeout = 10000;
export const transferFailure = '无法直接打开，请下载匿名摘要后手动导入。';

// 必须在点击事件内打开新标签。等接收方准备好后才读取报告，避免取样完成时已失去用户激活。
export async function sendSummaries(name, readText, resultSignal) {
  if (resultSignal.aborted || !Object.hasOwn(pages, name)) return false;
  let target;
  try {
    target = window.open(pages[name], '_blank');
  } catch {
    return false;
  }
  if (!target) return false;

  return new Promise((resolve) => {
    const lifetime = new AbortController();
    const { signal } = lifetime;
    let port;
    const timer = setTimeout(cancel, timeout);
    function finish(received) {
      clearTimeout(timer);
      lifetime.abort();
      port?.close();
      resolve(received);
    }
    function cancel() {
      port?.postMessage(null);
      finish(false);
    }
    resultSignal.addEventListener('abort', cancel, { signal });
    window.addEventListener('message', async (event) => {
      if (port || event.source !== target || event.origin !== location.origin ||
          event.data !== ready || event.ports.length !== 1) return;
      [port] = event.ports;
      port.onmessage = ({ data }) => finish(data === true);
      try {
        const text = await readText();
        if (signal.aborted) return;
        if (!text || target.closed) return cancel();
        port.postMessage(text);
      } catch {
        cancel();
      }
    }, { signal });
  });
}

function receive(importSummaryText) {
  const opener = window.opener;
  if (!opener) return;
  window.opener = null;
  try {
    if (opener.location.origin !== location.origin) return;
    const from = opener.location.pathname;
    const fromPreview = from === pages.redact && location.pathname !== pages.redact;
    const fromTimeline = location.pathname === pages.compare && from === pages.trends;
    if (from !== sessions && !fromPreview && !fromTimeline) return;
  } catch {
    return;
  }

  const { port1, port2 } = new MessageChannel();
  const status = document.createElement('p');
  status.className = 'hint';
  status.setAttribute('role', 'status');
  status.textContent = '正在接收匿名摘要…';
  document.getElementById('error').before(status);
  const timer = setTimeout(failed, timeout);
  function close(received = false) {
    clearTimeout(timer);
    status.remove();
    port1.postMessage(received);
    port1.close();
    window.removeEventListener('pagehide', cancel);
    document.removeEventListener('click', cancel, true);
    document.removeEventListener('change', cancel, true);
    document.removeEventListener('drop', cancel, true);
  }
  function cancel() {
    close();
  }
  function failed() {
    close();
    document.getElementById('error').textContent = '未收到匿名摘要，请返回原页面重试或手动导入。';
  }
  window.addEventListener('pagehide', cancel);
  document.addEventListener('click', cancel, true);
  document.addEventListener('change', cancel, true);
  document.addEventListener('drop', cancel, true);
  port1.onmessage = ({ data }) => {
    if (typeof data !== 'string') return failed();
    close(true);
    importSummaryText(data);
  };
  opener.postMessage(ready, location.origin, [port2]);
}

function bindLinks({ summaryText, summarySignal }, destinations) {
  for (const name of destinations) {
    const link = document.getElementById('btn-' + name);
    link.addEventListener('click', async (event) => {
      if (event.button || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      event.preventDefault();
      const signal = summarySignal();
      const status = document.getElementById('error');
      status.textContent = '';
      const received = await sendSummaries(name, summaryText, signal);
      if (!received && !signal.aborted) status.textContent = transferFailure;
    });
  }
}

if (location.pathname === pages.redact) {
  const preview = await import('../redact/redact.js');
  bindLinks(preview, ['compare', 'trends']);
  if (window.opener) receive(preview.importSummaryText);
} else if (location.pathname === pages.trends) {
  const timeline = await import('../trends/trends.js');
  bindLinks(timeline, ['compare']);
  if (window.opener) receive(timeline.importSummaryText);
} else if (window.opener && location.pathname === pages.compare) {
  receive((await import('../compare/compare.js')).importSummaryText);
}
