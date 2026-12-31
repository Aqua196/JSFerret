import { h } from '../shared/dom.js';
import { sameSettings } from '../shared/storage.js';
import { displayValue } from './backup.js';
import { fieldTitle } from './changes.js';

export const NETWORK_LIMITS = ['maxLoadedScripts', 'maxActiveFetches', 'requestIntervalMs', 'maxFileSizeMB'];

// 名单与运行模式、两类规则都按整组选择。开关不同才连同受它控制的字段一起比较，
// 避免合并后意外禁用本地正在编辑的数字框；独立修改的数值仍可分别保留。
function groups(local, saved) {
  const result = [
    { title: '运行范围', fields: ['enabled', 'scopeMode', 'whitelist', 'blacklist'] },
    { title: '检测规则', fields: ['disabledRules', 'customRules'] },
  ];
  const chunks = ['fetchChunks', 'chunkDepth'];
  const maps = ['parseSourcemap', 'guessSourcemap', 'sourcemapNodeModules'];
  if (local.localOnly !== saved.localOnly) {
    result.push({
      title: '仅本地处理及关联选项',
      fields: ['localOnly', 'analyzeInline', 'analyzeExternal', ...NETWORK_LIMITS, ...chunks, ...maps],
    });
  } else {
    if (local.fetchChunks !== saved.fetchChunks) result.push({ title: '分包选项', fields: chunks });
    if (local.parseSourcemap !== saved.parseSourcemap) result.push({ title: 'sourcemap 选项', fields: maps });
  }
  const grouped = new Set(result.flatMap(({ fields }) => fields));
  for (const name of Object.keys(saved)) {
    if (!grouped.has(name)) result.push({ fields: [name] });
  }
  return result;
}

export function planMerge(base, local, saved) {
  const keep = new Set();
  const conflicts = [];
  for (const { title, fields } of groups(local, saved)) {
    const different = fields.filter((key) => !sameSettings(local[key], saved[key]));
    if (!different.length || fields.every((key) => sameSettings(local[key], base[key]))) continue;
    if (fields.some((key) => !sameSettings(saved[key], base[key]))) {
      conflicts.push({ title, different });
    } else {
      for (const key of different) keep.add(key);
    }
  }
  return { keep, conflicts };
}

function describe(form, name, value, local, grouped) {
  if (name === 'disabledRules') return '内置规则停用 ' + value.length + ' 项';
  if (name === 'scopeMode') return value === 'all' ? '全部站点' : '仅白名单站点';
  const field = form.elements[name];
  const label = fieldTitle(field);
  if (name === 'customRules') return label + (value.trim() ? '已填写' : '为空');
  if (field.type === 'textarea') return label + ' ' + value.filter((line) => line.trim()).length + ' 行';
  const text = local && field.validity.badInput ? '未输入完整' : displayValue(field, value);
  return grouped ? label + ' · ' + text : text;
}

export function showMerge(form, { local, saved, keep, conflicts, reset }, apply) {
  const dialog = document.getElementById('merge');
  const list = document.getElementById('merge-list');
  const submit = document.getElementById('btn-merge-apply');
  const choices = [];
  document.getElementById('merge-reset').hidden = !reset;
  document.getElementById('merge-help').textContent = conflicts.length
    ? '两边都改过以下设置。逐项选择采用哪一版，同组设置一起保留。合并后仍需保存。'
    : '两边的修改可以合并。合并只更新本页草稿，点击保存后生效。';
  list.hidden = !conflicts.length;
  list.replaceChildren(...conflicts.map(({ title, different }, index) => {
    const label = title || fieldTitle(form.elements[different[0]]);
    function choice(draft) {
      const radio = h('input', {
        type: 'radio', name: 'merge-' + index, value: draft ? 'draft' : 'saved', checked: !draft,
      });
      if (draft) choices.push({ radio, different });
      const values = draft ? local : saved;
      const lines = different.map((name) => h('small', {}, describe(form, name, values[name], draft, title)));
      return h('label', {}, radio, h('span', {}, draft ? '本页草稿' : '已保存', lines));
    }
    return h('fieldset', {}, h('legend', {}, label), h('div', {}, choice(false), choice(true)));
  }));
  submit.onclick = () => {
    for (const { radio, different } of choices) {
      if (radio.checked) for (const name of different) keep.add(name);
    }
    dialog.close();
    apply(keep);
  };
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    submit.onclick = null;
    list.replaceChildren();
  }, { once: true });
  dialog.showModal();
  dialog.scrollTop = 0;
  list.scrollTop = 0;
}
