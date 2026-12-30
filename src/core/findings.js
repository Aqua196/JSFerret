// "发现"（finding）的数据结构、去重键与合并逻辑。
//
// 一条发现：
// {
//   key:        'api\u0000/api/v1/user'   去重键 = 类别 + 规范化后的值
//   category:   'api' | 'url' | 'domain' | 'ip' | 'secret' | 'pii'
//   value:      '/api/v1/user'
//   label:      '接口'                     规则名或分类器给的标签
//   ruleId:     'aliyun-ak-id'             可选，来自 rules.json 的规则
//   confidence: 'high' | 'medium' | 'low'
//   note:       'alg=HS256'                可选，校验器附加说明
//   root:       'target.com'               仅 domain：根域名
//   count:      3                          出现次数（跨文件累加）
//   sources:    [{ file, line, snippet, via? }]   最多保留前 N 处
// }

export const CATEGORIES = ['api', 'url', 'domain', 'ip', 'secret', 'pii'];

export const CATEGORY_LABELS = {
  api: '接口',
  url: 'URL',
  domain: '域名',
  ip: 'IP',
  secret: '密钥',
  pii: '个人信息',
};

export const CONFIDENCE_RANK = { low: 1, medium: 2, high: 3 };

export function confidenceAtLeast(conf, min) {
  return (CONFIDENCE_RANK[conf] || 0) >= (CONFIDENCE_RANK[min] || 0);
}

/** 用于去重的规范化：域名/邮箱小写，其他原样。 */
export function normalizeValue(category, value) {
  const v = String(value).trim();
  if (category === 'domain') return v.toLowerCase();
  if (category === 'pii' && v.includes('@')) return v.toLowerCase();
  return v;
}

export function findingKey(category, value) {
  return `${category}\u0000${normalizeValue(category, value)}`;
}

/**
 * 把一批发现合并进 target（Map<key, finding>）。
 *   - 同键：次数累加、置信度取最高（标签/说明跟随更高置信度的那条）、来源追加到上限
 *   - 新键：超过 maxFindings 时丢弃（返回值里 dropped 计数）
 * 会复制传入的对象，不修改 incoming。
 */
export function mergeFindings(target, incoming, { maxSources = 3, maxFindings = 5000 } = {}) {
  let added = 0;
  let dropped = 0;
  let droppedPrivate = false;
  for (const f of incoming) {
    const key = f.key || findingKey(f.category, f.value);
    const existing = target.get(key);
    if (existing) {
      existing.count += f.count || 1;
      if (CONFIDENCE_RANK[f.confidence] > CONFIDENCE_RANK[existing.confidence]) {
        existing.confidence = f.confidence;
        existing.label = f.label;
        if (f.ruleId) existing.ruleId = f.ruleId;
        if (f.note) existing.note = f.note;
      } else if (!existing.note && f.note) {
        existing.note = f.note;
      }
      for (const s of f.sources || []) {
        if (existing.sources.length >= maxSources) break;
        if (!existing.sources.some((e) => e.file === s.file && e.line === s.line)) existing.sources.push({ ...s });
      }
      continue;
    }
    if (target.size >= maxFindings) {
      dropped++;
      if (f.category === 'secret' || f.category === 'pii') droppedPrivate = true;
      continue;
    }
    target.set(key, {
      ...f,
      key,
      value: normalizeValue(f.category, f.value),
      count: f.count || 1,
      sources: (f.sources || []).slice(0, maxSources).map((s) => ({ ...s })),
    });
    added++;
  }
  return droppedPrivate ? { added, dropped, droppedPrivate } : { added, dropped };
}

/** 排序：置信度高的在前，同置信度按出现次数、再按值字母序。 */
export function sortFindings(list) {
  return list.slice().sort((a, b) =>
    (CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence]) ||
    (b.count - a.count) ||
    (a.value < b.value ? -1 : a.value > b.value ? 1 : 0));
}

/** 按类别统计数量（只计置信度 >= min 的）。 */
export function countByCategory(findings, minConfidence = 'low') {
  const counts = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));
  for (const f of findings) {
    if (counts[f.category] !== undefined && confidenceAtLeast(f.confidence, minConfidence)) counts[f.category]++;
  }
  return counts;
}

/** 角标文字：0 → ''，<1000 原样，否则 1k+、2k+…（角标只能放 4 个字符左右）。 */
export function badgeText(n) {
  if (!n) return '';
  if (n < 1000) return String(n);
  return `${Math.min(9, Math.floor(n / 1000))}k+`;
}
