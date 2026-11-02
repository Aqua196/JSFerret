// 规则的校验与编译：把 rules.json 里的声明式规则变成可执行的 RegExp + 校验器列表。
//
// 规则格式（详见 DESIGN.md「规则格式」）：
// {
//   "id": "aliyun-ak-id",              必填，唯一，小写字母/数字/连字符
//   "name": "阿里云 AccessKey ID",      必填，展示用
//   "category": "secret",              必填：api url domain ip secret pii
//   "pattern": "\\bLTAI[A-Za-z0-9]{12,20}\\b",   必填，JS 正则源码（JSON 里反斜杠要写两次）
//   "flags": "i",                      可选，只允许 i m s u；g 会自动加上
//   "group": 1,                        可选，取第几个捕获组作为值，默认 0（整个匹配）
//   "confidence": "high",              必填：high medium low
//   "validators": ["notPlaceholder", {"name": "minEntropy", "value": 3.5}],   可选
//   "description": "...",              可选，说明
//   "enabled": true                    可选，false 表示默认禁用
// }

import { normalizeValidatorSpec } from './validators.js';
import { CATEGORIES, CONFIDENCE_RANK } from './findings.js';

const ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;

/** 校验并编译单条规则，出错时抛出带规则 id 的错误。 */
export function compileRule(rule) {
  if (!rule || typeof rule !== 'object') throw new Error('规则必须是对象');
  const id = rule.id;
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new Error(`规则 id 不合法: ${JSON.stringify(id)}（只能用小写字母、数字、连字符）`);
  if (typeof rule.name !== 'string' || !rule.name) throw new Error(`规则 ${id}: 缺少 name`);
  if (!CATEGORIES.includes(rule.category)) throw new Error(`规则 ${id}: category 必须是 ${CATEGORIES.join('/')} 之一`);
  if (!CONFIDENCE_RANK[rule.confidence]) throw new Error(`规则 ${id}: confidence 必须是 high/medium/low`);
  if (typeof rule.pattern !== 'string' || !rule.pattern) throw new Error(`规则 ${id}: 缺少 pattern`);
  const flags = rule.flags || '';
  if (!/^[imsu]*$/.test(flags)) throw new Error(`规则 ${id}: flags 只允许 i m s u（g 会自动加上）`);
  let regex;
  try {
    regex = new RegExp(rule.pattern, flags + 'g');
  } catch (e) {
    throw new Error(`规则 ${id}: 正则不合法: ${e.message}`);
  }
  const group = rule.group === undefined ? 0 : rule.group;
  if (!Number.isInteger(group) || group < 0) throw new Error(`规则 ${id}: group 必须是非负整数`);
  // 检查捕获组数量：用一个永远匹配空串的技巧拿到 group 总数
  const groupCount = new RegExp(`${rule.pattern}|`, flags).exec('').length - 1;
  if (group > groupCount) throw new Error(`规则 ${id}: group=${group} 但正则只有 ${groupCount} 个捕获组`);
  return {
    id,
    name: rule.name,
    category: rule.category,
    confidence: rule.confidence,
    group,
    regex,
    validators: normalizeValidatorSpec(rule.validators, id),
    enabled: rule.enabled !== false,
    description: rule.description || '',
  };
}

/**
 * 编译一组规则。返回 { rules, errors }：单条规则出错不影响其他规则（自定义规则写错时插件仍可用）。
 * 重复 id：后出现的覆盖先出现的（自定义规则可以覆盖内置规则）。
 */
export function compileRules(list) {
  const byId = new Map();
  const errors = [];
  for (const rule of list || []) {
    try {
      const c = compileRule(rule);
      byId.set(c.id, c);
    } catch (e) {
      errors.push(e.message);
    }
  }
  return { rules: [...byId.values()], errors };
}

/** 解析设置页里的"自定义规则"文本（JSON 数组，或 { "rules": [...] }）。 */
export function parseCustomRules(text) {
  const t = (text || '').trim();
  if (!t) return { rules: [], errors: [] };
  let data;
  try {
    data = JSON.parse(t);
  } catch (e) {
    return { rules: [], errors: [`自定义规则不是合法 JSON: ${e.message}`] };
  }
  const list = Array.isArray(data) ? data : data && Array.isArray(data.rules) ? data.rules : null;
  if (!list) return { rules: [], errors: ['自定义规则必须是数组，或 {"rules": [...]}'] };
  const { errors } = compileRules(list);
  return { rules: list, errors };
}
