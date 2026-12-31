// 设置页：读写 chrome.storage.local 中的 settings。
// 关闭功能和撤销授权后，后台立即采用新设置。

import { h, toast } from '../shared/dom.js';
import { loadSettings, onSettingsChanged, sameSettings, saveSettings } from '../shared/storage.js';
import { DEFAULT_SETTINGS, normalizeSettings } from '../core/settings.js';
import { evaluateScope, parsePattern, parsePatternList } from '../core/scope.js';
import { safeURL } from '../core/domain.js';
import { parseCustomRules } from '../core/rules.js';
import { CATEGORY_LABELS } from '../core/findings.js';
import { CONFIDENCE_TEXT } from '../shared/format.js';
import { setupBackup } from './backup.js';
import { fieldTitle, isDeferredNumber, setupChanges } from './changes.js';
import { NETWORK_LIMITS, planMerge, showMerge } from './merge.js';
import { setupNavigation } from './navigation.js';
import { originalPatterns, patternLine, reviewPatterns } from './patterns.js';
import { setupPatternReview } from './pattern-review.js';

const form = document.getElementById('form');
const reloadButton = document.getElementById('btn-reload');
const mergeButton = document.getElementById('btn-merge');
const mergeDialog = document.getElementById('merge');
const resetButton = document.getElementById('btn-reset');
const undoButton = document.getElementById('btn-undo-reset');
const saveButton = document.getElementById('btn-save');
const saveStatus = document.getElementById('save-status');
const preview = document.getElementById('scope-preview');
const previewResult = document.getElementById('scope-preview-result');
const resetBackup = setupBackup(form, markDirty);
const refreshChanges = setupChanges(form, restoreChange, syncAfterRestore);
const alignInitialSection = setupNavigation(form);
const BOOL_FIELDS = ['localOnly', 'analyzeInline', 'analyzeExternal', 'fetchChunks', 'parseSourcemap', 'guessSourcemap', 'sourcemapNodeModules', 'accumulateAcrossPages'];
const NUM_FIELDS = ['maxLoadedScripts', 'maxActiveFetches', 'requestIntervalMs', 'maxFileSizeMB', 'maxSourcemapSizeMB', 'chunkDepth'];
const PATTERN_FIELDS = ['whitelist', 'blacklist'];
const patternSources = {};
const CONFLICT_MESSAGE = '其他页面已更新设置。可合并草稿，重新载入会替换草稿。';
const STALE_MERGE_MESSAGE = '其他页面再次更新设置。已保留草稿，请重新合并。';

let disabledRules = new Set();
let baseline = null;
let savedDraft = null;
let beforeReset = null;
let busy = false;
let dirty = false;
let conflict = false;
let pendingChange = null;

const refreshPatternReview = setupPatternReview(form, () => reviewPatterns({
  whitelist: form.elements.whitelist.value,
  blacklist: form.elements.blacklist.value,
}, baseline, patternSources));

const RULE_EXAMPLE = [
  {
    id: 'internal-ticket-id',
    name: '内部工单号',
    category: 'secret',
    pattern: '\\bTICKET-\\d{6}\\b',
    confidence: 'medium',
    description: '示例：匹配 TICKET-123456',
  },
  {
    id: 'corp-api-key',
    name: '公司内部 API Key（上下文）',
    category: 'secret',
    pattern: 'x-corp-key["\']?\\s{0,5}[:=]\\s{0,5}["\']([A-Za-z0-9]{24,48})["\']',
    flags: 'i',
    group: 1,
    confidence: 'high',
    validators: ['notPlaceholder', { name: 'minEntropy', value: 3.5 }],
  },
];

// 转成和 draftValues 相同的表单值，合并时无需先把其他页面的设置写入输入框。
function draftFromSettings(settings) {
  const draft = { ...settings };
  for (const name of PATTERN_FIELDS) {
    draft[name] = settings[name].length ? settings[name].map(patternLine) : [''];
  }
  for (const name of [...NUM_FIELDS, 'retentionMinutes']) draft[name] = String(settings[name]);
  draft.customRules = settings.customRules.replace(/\r\n?/g, '\n');
  draft.disabledRules = [...new Set(settings.disabledRules)].sort();
  return draft;
}

function fill(draft, keep = new Set()) {
  resetBackup();
  for (const [name, value] of Object.entries(draft)) {
    // 未输入完整的数字只能留在原控件中，给 value 再次赋空字符串也会丢失原文。
    if (keep.has(name) || name === 'disabledRules') continue;
    const field = form.elements[name];
    if (typeof value === 'boolean') field.checked = value;
    else field.value = Array.isArray(value) ? value.join('\n') : value;
  }
  if (!keep.has('disabledRules')) {
    disabledRules = new Set(draft.disabledRules);
    for (const input of form.querySelectorAll('[data-rule-id]')) {
      input.checked = !disabledRules.has(input.dataset.ruleId);
      input.closest('tr').classList.toggle('off', !input.checked);
    }
  }
  syncDependent();
  clearErrors();
  updatePreview();
  refreshPatternReview();
}

// 保留用户正在编辑的原文，包括空白、无效输入和未保存的名单。快照只留在此页内存。
function draftValues() {
  const fields = form.elements;
  const values = {
    enabled: fields.enabled.checked,
    scopeMode: fields.scopeMode.value,
    whitelist: fields.whitelist.value.split('\n'),
    blacklist: fields.blacklist.value.split('\n'),
    minConfidence: fields.minConfidence.value,
    retentionMinutes: fields.retentionMinutes.value,
    customRules: fields.customRules.value,
    disabledRules: [...disabledRules].sort(),
  };
  for (const key of BOOL_FIELDS) values[key] = fields[key].checked;
  for (const key of NUM_FIELDS) values[key] = fields[key].value;
  return values;
}

// 历史名单按数组元素保存，同一行中的逗号可能原本属于一条无效规则。
// 即使用户编辑了相邻行，也只解析新输入的行，避免扩大授权范围。
function readPatterns(name) {
  const text = form.elements[name].value;
  // 合并后保留的名单可能来自更早的版本，继续沿用它的原始行边界。
  const saved = baseline[name];
  if (text === saved.map(patternLine).join('\n')) return { patterns: saved, invalid: [] };
  const original = originalPatterns(saved, patternSources[name]);
  const patterns = new Set();
  const invalid = [];
  for (const line of text.split('\n')) {
    const value = line.trim();
    if (original.has(value)) {
      patterns.add(original.get(value));
      continue;
    }
    const parsed = parsePatternList(value);
    for (const pattern of parsed.patterns) patterns.add(pattern);
    invalid.push(...parsed.invalid);
  }
  return { patterns: [...patterns], invalid };
}

function readScope(errors) {
  const wl = readPatterns('whitelist');
  const bl = readPatterns('blacklist');
  if (wl.invalid.length) errors.whitelist = `白名单有 ${wl.invalid.length} 项格式错误，请检查域名或 IP 地址。`;
  if (bl.invalid.length) errors.blacklist = `黑名单有 ${bl.invalid.length} 项格式错误，请检查域名或 IP 地址。`;
  return {
    enabled: form.elements.enabled.checked,
    scopeMode: form.elements.scopeMode.value,
    whitelist: wl.patterns,
    blacklist: bl.patterns,
  };
}

const PREVIEW_TEXT = {
  empty: '',
  'invalid-url': '请输入一个有效的 HTTP(S) 地址或主机名。',
  'invalid-pattern': '请先修正黑白名单中的格式错误。',
  disabled: '已停用。插件总开关已关闭。',
  blacklist: '不运行。黑名单优先于白名单。',
  'not-whitelisted': '不运行。仅白名单模式下，此站点未获授权。',
  'local-only': '仅本地处理。只分析内联脚本和已启用的内联 sourcemap。',
  'local-empty': '仅本地处理。内联脚本分析已关闭，当前没有可处理的内容。',
  whitelisted: '命中白名单。主动拉取还需开启对应的增强功能。',
  'all-sites': '仅被动分析。全部站点模式下，此站点未命中白名单。',
};

function showPreview(reason) {
  if (previewResult.dataset.reason === reason) return;
  previewResult.dataset.reason = reason;
  previewResult.textContent = PREVIEW_TEXT[reason];
}

// 仅预览顶层页面的授权范围。保存时沿用同一份名单解析逻辑。
function updatePreview(typedCharacter = false) {
  const address = preview.value.trim();
  if (!address) return showPreview('empty');
  const explicit = /^https?:\/\/[^/]/i.test(address);
  const bareHost = /^(?:\[[a-f\d:.]+\]|[^:/?#@]+)(?::\d+)?$/i.test(address);
  const url = safeURL(explicit ? address : 'https://' + address);
  const host = url && parsePattern(url.hostname);
  if (!host || host.wildcard || (!explicit && !bareHost) || /[\s\\]/.test(address)) {
    const hasPath = /[\\/]/.test(address.replace(/^https?:\/\//i, ''));
    if (/[?#@]/.test(address) || (!typedCharacter && hasPath)) preview.value = '';
    return showPreview('invalid-url');
  }
  if (url.username || url.password || /[?#@]/.test(address) || (!typedCharacter && explicit && url.pathname !== '/')) {
    // 逐字输入时保留分隔符，防止下一字符拼进主机名。粘贴或失焦只保留来源。
    const separator = typedCharacter ? address.match(/[?#]/)?.[0] : '';
    preview.value = url.origin + (separator || '');
  }
  const errors = {};
  const scope = readScope(errors);
  if (errors.whitelist || errors.blacklist) return showPreview('invalid-pattern');
  const result = evaluateScope(url.origin, scope);
  if (result.enabled && form.elements.localOnly.checked) {
    return showPreview(form.elements.analyzeInline.checked ? 'local-only' : 'local-empty');
  }
  showPreview(result.reason);
}

// 让临时输入留在原控件内，保存其他改动时沿用上次存储的数字。
function deferredNumbers() {
  return NUM_FIELDS.filter((name) => isDeferredNumber(form.elements[name]));
}

/** 从表单读出设置；同时返回校验错误。 */
function read() {
  const errors = {};
  const custom = parseCustomRules(form.elements.customRules.value);
  if (custom.errors.length) errors.customRules = custom.errors.join('\n');
  const raw = {
    ...readScope(errors),
    minConfidence: form.elements.minConfidence.value,
    retentionMinutes: Number(form.elements.retentionMinutes.value),
    customRules: form.elements.customRules.value,
    disabledRules: [...disabledRules],
  };
  for (const k of BOOL_FIELDS) raw[k] = form.elements[k].checked;
  const keep = new Set(deferredNumbers());
  for (const k of NUM_FIELDS) raw[k] = keep.has(k) ? baseline[k] : form.elements[k].value;
  return { settings: normalizeSettings(raw), errors, keep };
}

function showErrors(id, messages) {
  const box = document.getElementById(id);
  box.textContent = messages.filter(Boolean).join('\n');
  box.hidden = !box.textContent;
}

function setFieldError(name, message = '') {
  const input = form.elements[name];
  input.setCustomValidity(message);
  if (message) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
  const group = input.getAttribute('aria-errormessage');
  const fields = form.querySelectorAll(`[aria-errormessage="${group}"]`);
  showErrors(group, [...fields].map((field) => field.validationMessage));
}

function clearErrors() {
  for (const input of form.querySelectorAll('[aria-invalid]')) setFieldError(input.name);
}

function validate(errors) {
  clearErrors();
  for (const [name, message] of Object.entries(errors)) setFieldError(name, message);
  const invalid = form.querySelector('textarea:invalid, input:invalid');
  if (!invalid) return true;
  invalid.focus();
  if (!invalid.validity.customError) invalid.reportValidity();
  setStatus('请检查标出的设置后再保存。', 'failed');
  return false;
}

function syncDependent() {
  const fields = form.elements;
  const local = fields.localOnly.checked;
  const sm = fields.parseSourcemap.checked;
  fields.analyzeExternal.disabled = local;
  fields.fetchChunks.disabled = local;
  fields.guessSourcemap.disabled = local || !sm;
  fields.sourcemapNodeModules.disabled = !sm;
  document.getElementById('network-hint').hidden = local;
  document.getElementById('local-hint').hidden = !local;
  document.getElementById('local-only-warning').hidden = !local || fields.analyzeInline.checked;
  for (const name of [...NETWORK_LIMITS, 'chunkDepth']) {
    fields[name].disabled = local || (name === 'chunkDepth' && !fields.fetchChunks.checked);
  }
}

function setStatus(text, cls = '') {
  if (saveStatus.textContent !== text) saveStatus.textContent = text;
  saveStatus.className = cls;
}

function renderRules(builtinRules) {
  const box = document.getElementById('rule-table');
  box.replaceChildren();
  if (!builtinRules.length) return;
  const rows = builtinRules.map((r) => {
    const on = !disabledRules.has(r.id);
    return h('tr', { class: on ? '' : 'off' },
      h('td', null, h('input', {
        type: 'checkbox',
        dataset: { ruleId: r.id },
        checked: on,
        'aria-label': `启用规则 ${r.id}`,
        onchange: (e) => {
          if (e.target.checked) disabledRules.delete(r.id);
          else disabledRules.add(r.id);
          e.target.closest('tr').classList.toggle('off', !e.target.checked);
          markDirty();
        },
      })),
      h('td', null, r.name, h('br'), h('code', null, r.id)),
      h('td', null, CATEGORY_LABELS[r.category] || r.category),
      h('td', null, CONFIDENCE_TEXT[r.confidence] || r.confidence),
      h('td', null, (r.validators || []).map((v) => (typeof v === 'string' ? v : `${v.name}(${v.value})`)).join(', ')),
    );
  });
  box.append(h('table', { 'aria-label': '内置规则' },
    h('thead', null, h('tr', null, h('th', null, '启用'), h('th', null, '规则'), h('th', null, '类别'), h('th', null, '置信度'), h('th', null, '校验器'))),
    h('tbody', null, rows)));
}

async function loadRules() {
  try {
    const res = await fetch(chrome.runtime.getURL('rules/rules.json'));
    renderRules((await res.json()).rules);
  } catch {
    document.getElementById('rule-table').textContent = '内置规则读取失败，请重新加载扩展。';
  }
}

function syncActions() {
  form.inert = busy || !baseline;
  form.setAttribute('aria-busy', String(busy));
  saveButton.disabled = busy || !baseline || conflict;
  resetButton.disabled = saveButton.disabled;
  resetButton.hidden = !!beforeReset;
  undoButton.hidden = !beforeReset;
  undoButton.disabled = busy;
  document.getElementById('btn-changes').disabled = busy;
  document.getElementById('changes-conflict').hidden = !conflict;
  document.getElementById('btn-backup-import').disabled = saveButton.disabled;
  reloadButton.hidden = !conflict && (busy || !!baseline);
  reloadButton.disabled = busy;
  mergeButton.hidden = !conflict;
  mergeButton.disabled = busy;
}

function warnOnLeave(event) {
  event.preventDefault();
  event.returnValue = true;
}

function setDirty(value) {
  if (value === dirty) return;
  dirty = value;
  if (dirty) window.addEventListener('beforeunload', warnOnLeave);
  else window.removeEventListener('beforeunload', warnOnLeave);
}

function markDirty(message) {
  const count = refreshChanges(savedDraft, draftValues());
  setDirty(!!beforeReset || count > 0);
  if (conflict) {
    setStatus(CONFLICT_MESSAGE, 'failed');
  } else if (beforeReset && !count) {
    setStatus('当前值与已保存的内容一致。仍可撤销重置。', 'dirty');
  } else if (dirty) {
    const pending = deferredNumbers().length;
    const hint = pending ? `${pending} 个停用项的数字无效，草稿仅保留在本页，保存时沿用原值。` : '';
    setStatus((message ?? '有未保存的修改。') + hint, 'dirty');
  } else {
    setStatus(message ?? '当前设置与已保存的内容一致。', 'ok');
  }
}

function restoreChange({ name, id, field }) {
  if (id !== undefined) {
    if (savedDraft.disabledRules.includes(id)) disabledRules.add(id);
    else disabledRules.delete(id);
    if (field.matches('input')) {
      field.checked = !disabledRules.has(id);
      field.closest('tr').classList.toggle('off', !field.checked);
    }
    markDirty();
    return;
  }

  const value = savedDraft[name];
  if (PATTERN_FIELDS.includes(name)) patternSources[name] = baseline[name];
  if (field.type === 'checkbox') field.checked = value;
  else form.elements[name].value = Array.isArray(value) ? value.join('\n') : value;
  // 沿用手动编辑的联动、校验、预览和备份失效逻辑。
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

// 只在用户明确还原后同步。键入数字时可能短暂与原值相同，此时应保留正在编辑的输入框。
function syncAfterRestore() {
  if (conflict && !dirty && document.getElementById('backup-preview').hidden) {
    updateSettings({ reloadMessage: '已还原本页修改并同步最新设置。' });
  }
}

function showConflict(message = CONFLICT_MESSAGE) {
  const losingFocus = document.activeElement.closest('#backup-preview, #btn-backup-import, #btn-save, #btn-reset');
  resetBackup();
  conflict = true;
  setStatus(message, 'failed');
  syncActions();
  if (losingFocus) saveStatus.focus();
}

function useSettings(settings, message, keep = new Set()) {
  baseline = settings;
  conflict = false;
  beforeReset = null;
  for (const name of PATTERN_FIELDS) {
    if (!keep.has(name)) patternSources[name] = settings[name];
  }
  savedDraft = draftFromSettings(settings);
  fill({ ...savedDraft, disabledRules: settings.disabledRules }, keep);
  markDirty(message);
  syncActions();
}

function settingsChanged(next) {
  // 异步读写期间的通知可能来自本页。操作结束后用最新通知和新基线比较。
  if (busy) {
    pendingChange = next;
    return;
  }
  const reviewing = mergeDialog.open;
  if (reviewing) mergeDialog.close();
  const atConflict = reviewing || document.activeElement === mergeButton || document.activeElement === reloadButton;
  if (sameSettings(next, baseline)) {
    if (conflict) {
      conflict = false;
      syncActions();
      setStatus(dirty ? '其他页面已还原设置，当前草稿可继续保存。' : '当前设置已同步。', dirty ? 'dirty' : 'ok');
      if (atConflict) saveStatus.focus();
    }
    return;
  }
  if (dirty) {
    showConflict(reviewing ? STALE_MERGE_MESSAGE : CONFLICT_MESSAGE);
    if (reviewing) mergeButton.focus();
    return;
  }
  const reviewingBackup = document.activeElement.closest('#backup-preview');
  useSettings(next, '已同步其他页面保存的设置。');
  if (reviewingBackup) document.getElementById('btn-backup-import').focus();
  else if (atConflict) saveStatus.focus();
}

function mergeDraft(latest, decision) {
  if (sameSettings(latest, baseline)) {
    conflict = false;
    markDirty();
    return;
  }
  if (decision.expected && !sameSettings(decision.expected, latest)) {
    setStatus(STALE_MERGE_MESSAGE, 'failed');
    return;
  }
  let keep = decision.keep;
  if (!keep) {
    const local = draftValues();
    const saved = draftFromSettings(latest);
    const plan = planMerge(savedDraft, local, saved);
    if (plan.conflicts.length || beforeReset) {
      setStatus(CONFLICT_MESSAGE, 'failed');
      return { ...plan, local, saved, expected: latest, reset: !!beforeReset };
    }
    keep = plan.keep;
  }
  const message = keep.size ? '已合并草稿。请核对修改，点击保存生效。' : '草稿与最新设置一致。';
  useSettings(latest, message, keep);
}

async function updateSettings({ draft, merge, reloadMessage = '' } = {}) {
  if (busy) return;
  const focused = document.activeElement;
  let review;
  resetBackup();
  busy = true;
  syncActions();
  setStatus(draft ? '正在保存…' : '正在读取设置…');
  try {
    if (draft) {
      const saved = await saveSettings(draft.settings, { expected: baseline });
      const message = draft.keep.size ? '其他设置已保存。' : '已保存。刷新页面或重新扫描可启用新功能。';
      useSettings(saved, saved.enabled ? message : '已保存。插件已停用。', draft.keep);
    } else if (merge) {
      const latest = await loadSettings();
      if (!pendingChange || sameSettings(latest, pendingChange)) {
        pendingChange = null;
        review = mergeDraft(latest, merge);
      }
    } else {
      const settings = await loadSettings();
      useSettings(settings, reloadMessage);
    }
  } catch (error) {
    if (error.name === 'SettingsConflictError') showConflict();
    else if (draft) setStatus('保存失败。已保留修改，请检查扩展存储后重试。', 'failed');
    else if (merge) setStatus('读取设置失败。已保留草稿，请重试合并。', 'failed');
    else setStatus('读取设置失败，请重新载入。', 'failed');
  } finally {
    busy = false;
    syncActions();
    if (pendingChange) {
      settingsChanged(pendingChange);
      pendingChange = null;
    }
    if (merge || (draft && conflict)) {
      (conflict ? mergeButton : saveStatus).focus();
      if (review) showMerge(form, review, (keep) => updateSettings({ merge: { expected: review.expected, keep } }));
    } else if (focused === reloadButton && reloadButton.hidden) form.elements.enabled.focus();
    else if (document.activeElement === document.body) focused.focus({ preventScroll: true });
  }
}

form.addEventListener('input', (e) => {
  if (e.target.hasAttribute('data-rule-id') || e.target.closest('#backup-preview')) return;
  if (e.target === preview) {
    updatePreview(e.inputType === 'insertText' && e.data?.length === 1);
    return;
  }
  if (['enabled', 'scopeMode', 'whitelist', 'blacklist', 'localOnly', 'analyzeInline'].includes(e.target.name)) updatePreview();
  if (PATTERN_FIELDS.includes(e.target.name)) refreshPatternReview();
  if (['localOnly', 'analyzeInline', 'parseSourcemap', 'fetchChunks'].includes(e.target.name)) syncDependent();
  if (e.target.validity?.customError) setFieldError(e.target.name);
  markDirty();
});

// 手动切换选项后再同步。逐项还原仅派发 input，等弹窗关闭后自行同步。
form.addEventListener('change', (event) => {
  if (event.target.matches('select, input[type="radio"], input[type="checkbox"]')) syncAfterRestore();
});

preview.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) e.preventDefault();
});
preview.addEventListener('blur', () => updatePreview());

form.addEventListener('submit', (e) => {
  e.preventDefault();
  if (saveButton.disabled) return;
  const draft = read();
  if (validate(draft.errors)) updateSettings({ draft });
});

mergeButton.addEventListener('click', () => updateSettings({ merge: {} }));
document.getElementById('btn-merge-cancel').addEventListener('click', () => mergeDialog.close());

reloadButton.addEventListener('click', () => {
  if (dirty && !confirm('重新载入会覆盖本页尚未保存的修改。确定继续？')) return;
  updateSettings({ reloadMessage: '已载入最新设置。' });
});

resetButton.addEventListener('click', () => {
  // 原生数字框不会暴露未输完的值（如 1e），覆盖后无法通过快照恢复。
  const incomplete = NUM_FIELDS.map((name) => form.elements[name]).find((field) => field.validity.badInput);
  if (incomplete) {
    if (incomplete.disabled) {
      setStatus(`请先在「查看修改」中还原「${fieldTitle(incomplete)}」，再恢复默认。`, 'failed');
      document.getElementById('btn-changes').focus();
      return;
    }
    incomplete.reportValidity();
    setStatus('请先补全或清空未输入完的数字，再恢复默认。', 'failed');
    return;
  }
  if (!confirm('将当前草稿恢复为默认设置？白名单、黑名单和自定义规则会清空。保存前可撤销。')) return;
  const draft = draftValues();
  fill(draftFromSettings(DEFAULT_SETTINGS));
  const defaults = draftValues();
  if (sameSettings(draft, defaults)) {
    setStatus(dirty ? '草稿已经是默认设置，点击保存生效。' : '当前已是默认设置。', dirty ? 'dirty' : 'ok');
    return;
  }
  beforeReset = { draft, defaults, patternSources: { ...patternSources } };
  markDirty();
  setStatus('已恢复默认值。保存前可撤销重置。', 'dirty');
  syncActions();
  undoButton.focus();
});

undoButton.addEventListener('click', () => {
  if (!beforeReset || busy) return;
  if (!sameSettings(draftValues(), beforeReset.defaults) &&
      !confirm('撤销重置将替换重置后的修改，恢复重置前的草稿。确定继续？')) return;
  Object.assign(patternSources, beforeReset.patternSources);
  fill(beforeReset.draft);
  beforeReset = null;
  markDirty('已恢复重置前的草稿，点击保存生效。');
  syncActions();
  if (!conflict && !dirty) setStatus('已撤销重置。', 'ok');
  if (conflict && !dirty) {
    saveStatus.focus();
    syncAfterRestore();
  } else {
    (conflict ? reloadButton : resetButton).focus();
  }
});

document.getElementById('btn-rule-example').addEventListener('click', () => {
  const ta = form.elements.customRules;
  if (ta.value.trim() && !confirm('替换当前的自定义规则为示例？')) return;
  ta.value = JSON.stringify(RULE_EXAMPLE, null, 2);
  ta.dispatchEvent(new Event('input', { bubbles: true }));
});

document.getElementById('btn-rule-check').addEventListener('click', () => {
  const { rules, errors } = parseCustomRules(form.elements.customRules.value);
  setFieldError('customRules', errors.join('\n'));
  if (errors.length) form.elements.customRules.focus();
  else toast(rules.length ? `${rules.length} 条自定义规则全部有效` : '没有自定义规则');
});

onSettingsChanged(settingsChanged);
await updateSettings();
await loadRules();
if (dirty) refreshChanges(savedDraft, draftValues());
alignInitialSection();
