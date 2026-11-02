// 测试公共函数：读取规则/过滤表、创建引擎。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEngine } from '../../src/core/extractor.js';
import { compileFilters } from '../../src/core/filters.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
}

export function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

export const RULES = readJson('rules/rules.json').rules;
export const FILTERS = readJson('rules/filters.json');

export function engine(opts = {}) {
  return createEngine({ rules: RULES, filters: FILTERS, ...opts });
}

export function filters() {
  return compileFilters(FILTERS);
}

/** 只启用一条规则的引擎（用于逐条规则测试）。 */
export function engineForRule(id) {
  const rule = RULES.find((r) => r.id === id);
  if (!rule) throw new Error(`no rule ${id}`);
  return createEngine({ rules: [rule], filters: FILTERS });
}

/** 便捷：分析文本，返回 findings。 */
export function analyze(text, opts = {}) {
  return engine().analyze(text, { file: 'test.js', ...opts }).findings;
}

export function values(findings, category) {
  return findings.filter((f) => !category || f.category === category).map((f) => f.value);
}
