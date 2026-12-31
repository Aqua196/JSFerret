import { BACKUP_FIELDS, MAX_BACKUP_BYTES, exportPreferences, parsePreferences } from '../core/settings-backup.js';
import { downloadText, h } from '../shared/dom.js';

const LABELS = {
  minConfidence: '最低置信度',
  retentionMinutes: '会话自动清理',
  maxLoadedScripts: '已加载脚本上限',
  maxActiveFetches: '主动拉取次数上限',
  requestIntervalMs: '请求间隔（毫秒）',
  maxFileSizeMB: 'JS 上限（MB）',
  maxSourcemapSizeMB: 'sourcemap 上限（MB）',
  chunkDepth: '分包递归深度',
};

function draftValue(field) {
  if (field.type === 'number') return field.valueAsNumber;
  if (field.name === 'retentionMinutes') return Number(field.value);
  return field.value;
}

export function displayValue(field, value) {
  if (field.options) return [...field.options].find((option) => option.value === String(value))?.text;
  if (typeof value === 'boolean') return value ? '开' : '关';
  return Number.isNaN(value) || value === '' ? '未填写' : value;
}

export function setupBackup(form, markDirty) {
  const fileInput = document.getElementById('backup-file');
  const importButton = document.getElementById('btn-backup-import');
  const preview = document.getElementById('backup-preview');
  const rows = preview.querySelector('tbody');
  const status = document.getElementById('backup-status');
  let pending = null;
  let revision = 0;

  // 切换文件、编辑偏好或重新填表时，丢弃已显示的差异以及尚未返回的读取结果。
  function reset(message = '', error = false) {
    revision++;
    pending = null;
    preview.hidden = true;
    rows.replaceChildren();
    status.textContent = message;
    status.className = error ? 'error' : '';
  }

  function showChanges(preferences) {
    const changes = BACKUP_FIELDS.filter((key) => draftValue(form.elements[key]) !== preferences[key]);
    if (!changes.length) return reset('备份与当前草稿一致。');
    pending = preferences;
    rows.replaceChildren(...changes.map((key) => {
      const field = form.elements[key];
      return h('tr', null,
        h('th', { scope: 'row' }, LABELS[key]),
        h('td', null, displayValue(field, draftValue(field))),
        h('td', null, displayValue(field, preferences[key])),
      );
    }));
    status.textContent = `有 ${changes.length} 项差异。应用到草稿后，点击保存生效。`;
    preview.hidden = false;
    preview.focus();
  }

  document.getElementById('btn-backup-export').addEventListener('click', () => {
    const draft = {};
    for (const key of BACKUP_FIELDS) draft[key] = draftValue(form.elements[key]);
    let text;
    try {
      text = exportPreferences(draft);
    } catch {
      reset('请先修正缺失或超出范围的偏好值。', true);
      form.querySelector('input[type="number"]:invalid')?.reportValidity();
      return;
    }
    try {
      downloadText('jsferret-preferences.json', text, 'application/json');
      reset('已请求下载当前草稿的偏好备份。');
    } catch {
      reset('无法下载备份，请检查浏览器下载设置后重试。', true);
    }
  });

  importButton.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files[0];
    fileInput.value = '';
    if (!file || importButton.disabled) return;
    if (file.size > MAX_BACKUP_BYTES) return reset('偏好文件大小上限为 16 KiB。', true);
    reset('正在读取备份…');
    const current = revision;
    let text;
    try {
      text = await file.text();
    } catch {
      if (current === revision) reset('文件读取失败，请重新选择备份。', true);
      return;
    }
    if (current !== revision) return;
    try {
      showChanges(parsePreferences(text));
    } catch (error) {
      reset(error.message, true);
    }
  });

  document.getElementById('btn-backup-apply').addEventListener('click', () => {
    if (!pending || importButton.disabled) return;
    for (const key of BACKUP_FIELDS) form.elements[key].value = pending[key];
    reset('偏好已应用到草稿，点击保存生效。');
    markDirty();
    importButton.focus();
  });
  document.getElementById('btn-backup-cancel').addEventListener('click', () => {
    reset('已取消导入。');
    importButton.focus();
  });
  form.addEventListener('input', (event) => {
    if (BACKUP_FIELDS.includes(event.target.name)) reset();
  });
  return reset;
}
