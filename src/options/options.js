// 设置页：读写 chrome.storage.local 中的 settings。
// service worker 监听 storage 变化，保存后立即生效（已打开的页面需"重新扫描"或刷新）。

import { h, toast } from '../shared/dom.js';
import { loadSettings, saveSettings } from '../shared/storage.js';
import { DEFAULT_SETTINGS, normalizeSettings } from '../core/settings.js';
import { parsePatternList } from '../core/scope.js';
import { parseCustomRules } from '../core/rules.js';
import { CATEGORY_LABELS } from '../core/findings.js';
import { CONFIDENCE_TEXT } from '../shared/format.js';

const form = document.getElementById('form');
const BOOL_FIELDS = ['enabled', 'analyzeInline', 'analyzeExternal', 'fetchChunks', 'parseSourcemap', 'guessSourcemap', 'sourcemapNodeModules', 'accumulateAcrossPages'];
const NUM_FIELDS = ['maxLoadedScripts', 'maxActiveFetches', 'requestIntervalMs', 'maxFileSizeMB', 'maxSourcemapSizeMB', 'chunkDepth'];

let builtinRules = [];
let disabledRules = new Set();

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

function fill(s) {
  for (const k of BOOL_FIELDS) form.elements[k].checked = !!s[k];
  for (const k of NUM_FIELDS) form.elements[k].value = s[k];
  for (const r of form.elements.scopeMode) r.checked = r.value === s.scopeMode;
  form.elements.whitelist.value = s.whitelist.join('\n');
  form.elements.blacklist.value = s.blacklist.join('\n');
  form.elements.minConfidence.value = s.minConfidence;
  form.elements.customRules.value = s.customRules;
  disabledRules = new Set(s.disabledRules);
  renderRules();
  syncDependent();
}

/** 从表单读出设置；同时返回校验错误。 */
function read() {
  const errors = { patterns: [], rules: [] };
  const wl = parsePatternList(form.elements.whitelist.value);
  const bl = parsePatternList(form.elements.blacklist.value);
  if (wl.invalid.length) errors.patterns.push(`白名单中无法识别的行：${wl.invalid.join('、')}`);
  if (bl.invalid.length) errors.patterns.push(`黑名单中无法识别的行：${bl.invalid.join('、')}`);
  const custom = parseCustomRules(form.elements.customRules.value);
  errors.rules.push(...custom.errors);
  const raw = {
    scopeMode: form.elements.scopeMode.value,
    whitelist: wl.patterns,
    blacklist: bl.patterns,
    minConfidence: form.elements.minConfidence.value,
    customRules: form.elements.customRules.value,
    disabledRules: [...disabledRules],
  };
  for (const k of BOOL_FIELDS) raw[k] = form.elements[k].checked;
  for (const k of NUM_FIELDS) raw[k] = form.elements[k].value;
  return { settings: normalizeSettings(raw), errors };
}

function showErrors(errors) {
  const pe = document.getElementById('pattern-errors');
  pe.hidden = !errors.patterns.length;
  pe.textContent = errors.patterns.join('\n');
  const re = document.getElementById('rule-errors');
  re.hidden = !errors.rules.length;
  re.textContent = errors.rules.join('\n');
}

function syncDependent() {
  const sm = form.elements.parseSourcemap.checked;
  form.elements.guessSourcemap.disabled = !sm;
  form.elements.sourcemapNodeModules.disabled = !sm;
  form.elements.chunkDepth.disabled = !form.elements.fetchChunks.checked;
}

function setStatus(text, cls = '') {
  const el = document.getElementById('save-status');
  el.textContent = text;
  el.className = cls;
}

function renderRules() {
  const box = document.getElementById('rule-table');
  box.replaceChildren();
  if (!builtinRules.length) return;
  const rows = builtinRules.map((r) => {
    const on = !disabledRules.has(r.id);
    return h('tr', { class: on ? '' : 'off' },
      h('td', null, h('input', {
        type: 'checkbox',
        checked: on,
        'aria-label': `启用规则 ${r.id}`,
        onchange: (e) => {
          if (e.target.checked) disabledRules.delete(r.id);
          else disabledRules.add(r.id);
          renderRules();
          setStatus('有未保存的修改', 'dirty');
        },
      })),
      h('td', null, r.name, h('br'), h('code', null, r.id)),
      h('td', null, CATEGORY_LABELS[r.category] || r.category),
      h('td', null, CONFIDENCE_TEXT[r.confidence] || r.confidence),
      h('td', null, (r.validators || []).map((v) => (typeof v === 'string' ? v : `${v.name}(${v.value})`)).join(', ')),
    );
  });
  box.append(h('table', null,
    h('thead', null, h('tr', null, h('th', null, '启用'), h('th', null, '规则'), h('th', null, '类别'), h('th', null, '置信度'), h('th', null, '校验器'))),
    h('tbody', null, rows)));
}

async function init() {
  try {
    const res = await fetch(chrome.runtime.getURL('rules/rules.json'));
    builtinRules = (await res.json()).rules || [];
  } catch {
    builtinRules = [];
  }
  fill(await loadSettings());
  setStatus('');
}

form.addEventListener('input', () => {
  syncDependent();
  setStatus('有未保存的修改', 'dirty');
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const { settings, errors } = read();
  showErrors(errors);
  if (errors.patterns.length || errors.rules.length) {
    setStatus('有错误，未保存', 'dirty');
    return;
  }
  const saved = await saveSettings(settings);
  fill(saved);
  setStatus('已保存。已打开的页面需要在弹窗中点"重新扫描"或刷新后生效。', 'ok');
  toast('已保存');
});

document.getElementById('btn-reset').addEventListener('click', () => {
  if (!confirm('恢复所有默认设置？（白名单、黑名单和自定义规则也会被清空）')) return;
  fill(normalizeSettings({ ...DEFAULT_SETTINGS }));
  setStatus('已恢复默认值，点"保存"生效', 'dirty');
});

document.getElementById('btn-rule-example').addEventListener('click', () => {
  const ta = form.elements.customRules;
  if (ta.value.trim() && !confirm('替换当前的自定义规则为示例？')) return;
  ta.value = JSON.stringify(RULE_EXAMPLE, null, 2);
  setStatus('有未保存的修改', 'dirty');
});

document.getElementById('btn-rule-check').addEventListener('click', () => {
  const { rules, errors } = parseCustomRules(form.elements.customRules.value);
  showErrors({ patterns: [], rules: errors });
  if (!errors.length) toast(rules.length ? `${rules.length} 条自定义规则全部有效` : '没有自定义规则');
});

init();
