import { h } from '../shared/dom.js';
import { sameSettings } from '../shared/storage.js';
import { displayValue } from './backup.js';

function changedRuleIds(saved, draft) {
  const different = new Set(saved);
  for (const id of draft) {
    if (!different.delete(id)) different.add(id);
  }
  return different;
}

// 只在查看时查找对应控件。重置也可能移除已停用的旧版规则。
function ruleRows(form, ids) {
  if (!ids.size) return [];
  const different = new Set(ids);
  const changes = [];
  const fields = form.querySelectorAll('[data-rule-id]');
  fields.forEach((field, index) => {
    const id = field.dataset.ruleId;
    if (different.delete(id)) changes.push({ id, field, label: `内置规则 · 第 ${index + 1} 项` });
  });
  let index = 0;
  for (const id of different) {
    changes.push({ id, field: document.getElementById('rule-table'), label: `旧版内置规则 · 第 ${++index} 项` });
  }
  return changes;
}

export function fieldTitle(field) {
  return field.closest('label').querySelector('span').firstChild.textContent.trim();
}

// 数字框停用后不参与表单校验，连 required 的空值也可能被视为有效。
export function isDeferredNumber(field) {
  return field.type === 'number' && field.disabled && (!Number.isInteger(field.valueAsNumber) || !field.validity.valid);
}

function fieldRow(form, name, previous, current) {
  if (name === 'scopeMode') {
    return { name, label: '运行范围模式', field: form.querySelector('[name="scopeMode"]:checked') };
  }
  const field = form.elements[name];
  const label = fieldTitle(field);
  // 名单和自定义规则的原文只留在对应输入框中。
  if (field.type === 'textarea') return { name, label, field };
  const value = field.validity.badInput ? '未输入完整' : displayValue(field, current);
  const hint = isDeferredNumber(field) ? '（仅保留在本页）' : '';
  return { name, label, field, detail: `${displayValue(field, previous)} → ${value}${hint}` };
}

function locate(field) {
  const target = field.disabled ? field.closest('label') : field;
  if (field.disabled) {
    target.tabIndex = -1;
    target.addEventListener('blur', () => target.removeAttribute('tabindex'), { once: true });
  }
  target.scrollIntoView({ block: 'center', inline: 'nearest' });
  target.focus({ preventScroll: true });
}

export function setupChanges(form, restore, afterLastRestore) {
  const open = document.getElementById('btn-changes');
  const dialog = document.getElementById('changes');
  const title = document.getElementById('changes-title');
  const list = document.getElementById('change-list');
  const status = document.getElementById('change-status');
  const names = [...new Set([...form.querySelectorAll('[name]')].map((field) => field.name))];
  let saved;
  let draft;
  let changed;
  let rules;
  let count;

  function render() {
    const rows = [];
    for (const name of names) {
      if (name === 'customRules') rows.push(...ruleRows(form, rules));
      if (changed.has(name)) rows.push(fieldRow(form, name, saved[name], draft[name]));
    }
    title.textContent = `未保存的修改（${count}）`;
    list.replaceChildren(...rows.map((row, index) => {
      const { label, detail } = row;
      return h('li', {},
        h('div', {}, h('strong', {}, label), detail && h('small', {}, detail)),
        h('button', { type: 'button', class: 'locate', 'aria-label': '定位' + label, onclick: () => {
          dialog.close();
          locate(row.field);
        } }, '定位'),
        h('button', { type: 'button', class: 'restore', 'aria-label': '还原' + label,
          onclick: (event) => {
            if (event.detail <= 1) restoreRow(row, index);
          },
        }, '还原'),
      );
    }));
  }

  open.addEventListener('click', () => {
    render();
    status.textContent = '';
    dialog.showModal();
    dialog.scrollTop = 0;
    list.scrollTop = 0;
  });
  document.getElementById('btn-close-changes').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    if (!dialog.open) list.replaceChildren();
  });
  list.addEventListener('keydown', (event) => {
    if (event.repeat && event.key === 'Enter') event.preventDefault();
  });

  function restoreRow(change, index) {
    restore(change);
    if (count) {
      status.textContent = `已还原${change.label}，还剩 ${count} 项修改。`;
      list.children[Math.min(index, count - 1)].querySelector('.restore').focus();
    } else {
      dialog.close();
      document.getElementById('save-status').focus();
      afterLastRestore();
    }
  }

  return function refreshChanges(baseline, current) {
    saved = baseline;
    draft = current;
    changed = new Set(names.filter((name) => Array.isArray(saved[name])
      ? !sameSettings(saved[name], draft[name])
      : saved[name] !== draft[name]));
    rules = changedRuleIds(saved.disabledRules, draft.disabledRules);
    const next = changed.size + rules.size;
    open.hidden = !next;
    if (next && next !== count) open.textContent = `查看修改（${next}）`;
    count = next;
    if (dialog.open) render();
    return count;
  };
}
