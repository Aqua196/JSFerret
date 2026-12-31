import { MAX_REPORT_BYTES, STRUCTURE_LIMIT_MESSAGE } from '../core/anonymize.js';
import { MAX_SUMMARIES, parseSummaryFile } from '../core/summary.js';

const errors = {
  read: '读取失败，请重新选择文件。',
  encoding: '无法按 UTF-8 解码，请使用 UTF-8 编码的 JSON。',
  duplicate: '含有重复的 JSON 字段，请检查文件。',
  size: '超过 16 MiB，请选择较小的报告。',
  structure: '的' + STRUCTURE_LIMIT_MESSAGE,
  invalid: '损坏或格式不符。完整报告上限为 16 MiB，摘要、合集和无时间序列上限为 32 KiB。',
  limit: `会使摘要总数超过 ${MAX_SUMMARIES} 份（按合集或序列展开后的份数计算）。请减少文件后重试。`,
  collection: '包含多份摘要，请单独导入这份合集或序列。',
  processing: '暂时无法处理，请重新选择或刷新页面。',
};

export function reportInputError(error) {
  return Object.hasOwn(errors, error) ? errors[error] : errors.processing;
}

// 进度和读取共用本次导入的生命周期。短任务只更新文字，单文件的耗时未知。
export function trackImport(page, signal) {
  const progress = page.querySelector('#import-progress');
  const bar = page.querySelector('#file-progress');
  const feedback = page.querySelector('#feedback');
  const timer = setTimeout(() => { progress.hidden = false; }, 180);
  signal.addEventListener('abort', () => {
    clearTimeout(timer);
    progress.hidden = true;
    bar.removeAttribute('max');
    bar.removeAttribute('value');
  }, { once: true });
  return (number, total) => {
    bar.max = total;
    if (total > 1) bar.value = number - 1;
    feedback.textContent = `正在本地处理第 ${number} / ${total} 个文件…`;
  };
}

// 单文件 HTML 和扩展使用同一份转换代码。Worker 只返回匿名摘要或固定的错误标识。
function createWorker() {
  const source = document.getElementById('offline-worker');
  if (!source) return new Worker(new URL('../redact/worker.js', import.meta.url), { type: 'module' });
  const url = URL.createObjectURL(new Blob([source.textContent], { type: 'text/javascript' }));
  try {
    return new Worker(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

// 在拖放事件结束前取出无文件名的 Blob。一份校验完毕再读取下一份，整批成功才交付统计。
export async function readReportFiles(files, {
  signal, capacity = MAX_SUMMARIES, onProgress, singlePerFile = false,
} = {}) {
  if (signal?.aborted) return null;
  const total = files.length;
  if (!total) return { error: 'invalid', fileNumber: 1 };
  const length = Math.min(total, capacity);
  const blobs = [];
  for (let index = 0; index < length; index++) {
    try {
      blobs.push(files[index].slice());
    } catch {
      return { error: 'read', fileNumber: index + 1 };
    }
  }
  const summaries = [];
  let converted = 0;
  let index = 0;
  let worker;
  let reader;
  return new Promise((resolve) => {
    let finished = false;
    function finish(result) {
      if (finished) return;
      finished = true;
      signal?.removeEventListener('abort', cancel);
      reader?.abort();
      worker?.terminate();
      resolve(result);
    }

    function cancel() {
      finish(null);
    }

    function fail(error) {
      finish({ error, fileNumber: index + 1 });
    }

    function readNext() {
      if (index === total) return finish({ summaries, converted });
      if (index >= length || summaries.length === capacity) return fail('limit');
      const blob = blobs[index];
      if (blob.size > MAX_REPORT_BYTES) return fail('size');
      onProgress?.(index + 1, total);
      if (finished) return;
      try {
        reader = new FileReader();
        reader.onerror = () => fail('read');
        reader.onload = () => {
          if (finished) return;
          const bytes = reader.result;
          reader = null;
          try {
            // WebKit 的本地文件页中 Worker 无法直接读取跨上下文的 Blob。
            worker.postMessage(bytes, [bytes]);
          } catch {
            fail('processing');
          }
        };
        reader.readAsArrayBuffer(blob);
      } catch {
        fail('read');
      }
    }

    signal?.addEventListener('abort', cancel, { once: true });
    try {
      worker = createWorker();
    } catch {
      return fail('processing');
    }
    worker.onmessage = ({ data }) => {
      if (finished) return;
      if (data?.error) return fail(data.error);
      const items = parseSummaryFile(data?.text);
      if (!items) return fail('invalid');
      if (singlePerFile && items.length !== 1) return fail('collection');
      if (summaries.length + items.length > capacity) return fail('limit');
      summaries.push(...items);
      if (data.converted) converted++;
      index++;
      readNext();
    };
    worker.onerror = worker.onmessageerror = (event) => {
      event.preventDefault();
      fail('processing');
    };
    readNext();
  });
}
