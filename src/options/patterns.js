import { parsePatternList } from '../core/scope.js';

// 一个旧数组元素始终占一行，嵌入的换行符不能变成独立授权。
export function patternLine(value) {
  return value.replace(/[\r\n]+/g, '↵');
}

// 合并后保留的名单可能来自更早的版本，预览、检查和保存均沿用原始行边界。
export function originalPatterns(saved, source = saved) {
  const rows = source === saved ? saved : [...source, ...saved];
  return new Map(rows.map((value) => [patternLine(value), value]));
}

function indexRows(text, saved, source) {
  const original = originalPatterns(saved, source);
  const rows = [];
  const firstRow = new Map();
  const firstPattern = new Map();
  for (const [index, raw] of text.split('\n').entries()) {
    const value = raw.trim();
    if (!value || value.startsWith('#')) continue;
    const line = index + 1;
    // 历史元素内的逗号也属于该条记录。格式不完整的行不作为其他行的参照。
    const stored = original.has(value);
    const { patterns, invalid } = parsePatternList(stored ? [original.get(value)] : value);
    if (invalid.length) {
      rows.push({ line, error: stored ? '旧格式，保留原记录并跳过检查' : '格式有误，保存前请修改' });
      continue;
    }
    if (!patterns.length) continue;
    // 标准化后的主机模式中没有逗号。同一行多项的排列次序不影响重复判断。
    const key = patterns.sort().join(',');
    const duplicate = firstRow.get(key);
    if (!duplicate) firstRow.set(key, line);
    for (const pattern of patterns) {
      if (!firstPattern.has(pattern)) firstPattern.set(pattern, line);
    }
    rows.push({ line, patterns, duplicate });
  }
  return { rows, firstPattern };
}

// 仅按完整域名标签查找更宽泛的通配项。*.a 包含 a 本身，不包含 ba。
function broaderWildcard(pattern, index) {
  const wildcard = pattern.startsWith('*.');
  const host = wildcard ? pattern.slice(2) : pattern;
  if (!wildcard && index.has('*.' + host)) return index.get('*.' + host);
  for (let dot = host.indexOf('.'); dot !== -1; dot = host.indexOf('.', dot + 1)) {
    const line = index.get('*' + host.slice(dot));
    if (line) return line;
  }
}

// 一行可能有多个主机，全部命中才报告整行覆盖。黑名单还可以用相同模式排除。
function coveredBy(patterns, index, allowExact) {
  const lines = new Set();
  for (const pattern of patterns) {
    const line = (allowExact && index.get(pattern)) || broaderWildcard(pattern, index);
    if (!line) return '';
    lines.add(line);
  }
  return lines.size === 1 ? `第 ${[...lines][0]} 行` : '多行';
}

// 只有行号和固定文案离开检查过程，避免将域名、路径或注释复制到结果中。
export function reviewPatterns(draft, saved = {}, sources = {}) {
  const whitelist = indexRows(draft.whitelist, saved.whitelist || [], sources.whitelist);
  const blacklist = indexRows(draft.blacklist, saved.blacklist || [], sources.blacklist);
  const issues = [];
  for (const [name, list] of Object.entries({ whitelist, blacklist })) {
    for (const { line, patterns, duplicate, error } of list.rows) {
      if (error) {
        issues.push({ name, line, reason: error });
        continue;
      }
      const reasons = [];
      if (duplicate) reasons.push(`与第 ${duplicate} 行重复`);
      const covered = coveredBy(patterns, list.firstPattern, false);
      if (covered) reasons.push(`已被${covered}的通配项覆盖`);
      if (name === 'whitelist') {
        const blocked = coveredBy(patterns, blacklist.firstPattern, true);
        if (blocked) reasons.push(`已被黑名单${blocked}排除`);
      }
      if (reasons.length) issues.push({ name, line, reason: reasons.join('，') });
    }
  }
  return issues;
}
