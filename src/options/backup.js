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
  const applyButton = document.getElementById('btn-backup-apply');
  const selectAll = document.getElementById('backup-all');
  const preview = document.getElementById('backup-preview');
  const rows = preview.querySelector('tbody');
  const status = document.getElementById('backup-status');
  const exportStatus = document.getElementById('backup-export-status');
  let pending = [];
  let revision = 0;

  function showExportStatus(message, error = false) {
    exportStatus.textContent = message;
    exportStatus.className = error ? 'error' : '';
  }

  // 切换文件、编辑偏好或重新填表时，丢弃已显示的差异以及尚未返回的读取结果。
  function reset(message = '', error = false) {
    revision++;
    pending = [];
    selectAll.checked = false;
    selectAll.indeterminate = false;
    applyButton.disabled = true;
    preview.hidden = true;
    rows.replaceChildren();
    showExportStatus('');
    status.textContent = message;
    status.className = error ? 'error' : '';
  }

  function updateSelection() {
    const count = pending.filter(({ checkbox }) => checkbox.checked).length;
    selectAll.checked = count === pending.length;
    selectAll.indeterminate = count > 0 && count < pending.length;
    applyButton.disabled = !count;
    status.textContent = `已选 ${count} / ${pending.length} 项差异。应用到草稿后，点击保存生效。`;
  }

  function showChanges(preferences) {
    for (const key of BACKUP_FIELDS) {
      const field = form.elements[key];
      const current = draftValue(field);
      const value = preferences[key];
      if (current === value) continue;
      const checkbox = h('input', {
        type: 'checkbox', checked: true,
        'aria-describedby': `draft-heading draft-${key} backup-heading backup-${key}`,
      });
      pending.push({ field, value, checkbox });
      rows.append(h('tr', null,
        h('th', { scope: 'row' }, h('label', null, checkbox, LABELS[key])),
        h('td', { id: 'draft-' + key }, field.validity.badInput ? '未输入完整' : displayValue(field, current)),
        h('td', { id: 'backup-' + key }, displayValue(field, value)),
      ));
    }
    if (!pending.length) return reset('备份与当前草稿一致。');
    updateSelection();
    preview.hidden = false;
    preview.focus();
    // 在矮窗口中聚焦整张表可能直接滚到中间，确保先看到选择计数和列标题。
    status.scrollIntoView({ block: 'nearest' });
  }

  preview.addEventListener('change', (event) => {
    if (event.target === selectAll) {
      for (const { checkbox } of pending) checkbox.checked = selectAll.checked;
    }
    updateSelection();
  });
  preview.addEventListener('keydown', (event) => {
    if (event.target.type === 'checkbox' && event.key === 'Enter') event.preventDefault();
  });

  document.getElementById('btn-backup-export').addEventListener('click', () => {
    const draft = {};
    for (const key of BACKUP_FIELDS) draft[key] = draftValue(form.elements[key]);
    let text;
    try {
      text = exportPreferences(draft);
    } catch {
      showExportStatus('请先修正缺失或超出范围的偏好值。', true);
      form.querySelector('input[type="number"]:invalid')?.reportValidity();
      return;
    }
    try {
      downloadText('jsferret-preferences.json', text, 'application/json');
      showExportStatus('已请求下载当前草稿的偏好备份。');
    } catch {
      showExportStatus('无法下载备份，请检查浏览器下载设置后重试。', true);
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

  applyButton.addEventListener('click', () => {
    if (importButton.disabled) return;
    const selected = pending.filter(({ checkbox }) => checkbox.checked);
    if (!selected.length) return;
    for (const { field, value } of selected) field.value = value;
    reset(`已将 ${selected.length} 项偏好应用到草稿，点击保存生效。`);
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
