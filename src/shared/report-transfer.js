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
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const error = document.getElementById('error');
  const status = document.createElement('p');
  status.className = 'hint';
  status.setAttribute('role', 'status');
  status.textContent = '正在接收匿名摘要…';
  error.before(status);
  const timer = setTimeout(failed, timeout);
  function close(received = false) {
    if (signal.aborted) return;
    lifetime.abort();
    clearTimeout(timer);
    status.remove();
    port1.postMessage(received);
    port1.close();
  }
  function failed() {
    if (signal.aborted) return;
    close();
    error.textContent = '未收到匿名摘要，请返回原页面重试或手动导入。';
    document.getElementById('btn-clear').disabled = false;
  }
  // 用户改用其他数据源时才取消。点击标题、调整隐私选项或取消选文件均可继续接收。
  window.addEventListener('pagehide', () => close(), { signal });
  const capture = { capture: true, signal };
  document.addEventListener('click', ({ target }) => {
    if (target.closest('#btn-clear, #session-a, #session-b')) close();
  }, capture);
  document.addEventListener('change', ({ target }) => {
    if (target.matches('input[type=file]') && target.files.length) close();
  }, capture);
  document.addEventListener('drop', ({ target, dataTransfer }) => {
    if (dataTransfer?.files.length && target.closest('.drop-area')) close();
  }, capture);
  port1.onmessage = async ({ data }) => {
    if (signal.aborted) return;
    if (typeof data !== 'string') return failed();
    try {
      close(await importSummaryText(data));
    } catch {
      failed();
    }
  };
  port1.onmessageerror = failed;
  try {
    opener.postMessage(ready, location.origin, [port2]);
  } catch {
    failed();
  }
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
