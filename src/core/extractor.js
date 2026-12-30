// 提取引擎：对一段 JS 文本跑两层提取，产出去重后的发现列表。
//
//   第 1 层「规则层」：rules.json 里的正则在全文上跑（注释里的密钥/URL 也能抓到）。
//   第 2 层「字面量层」：先扫描出所有字符串字面量，再交给 classify.js 判断是接口/URL/域名/JS 引用。
//      路径和裸域名只在字面量里找，这样不会把 e.target.value、a.b.c 当成域名或路径。
//
// 性能保护：每条规则最多匹配 maxMatchesPerRule 次；整体有 deadline（时间预算），
// 超时就停止并标记 truncated，避免一个恶意/超大文件把 Service Worker 卡死。

import { compileRules } from './rules.js';
import { compileFilters } from './filters.js';
import { runValidators } from './validators.js';
import { scanStringLiterals, joinConcatenations } from './strings.js';
import { classifyLiteral, findingsFromUrl } from './classify.js';
import { findingKey, mergeFindings } from './findings.js';

const SNIPPET_RADIUS = 40;
const SNIPPET_MAX = 160;

/** 把 JSON 风格的转义 \/ 和 / 还原成 /，让全文正则能匹配 "https:\/\/x.com"。 */
export function normalizeEscapes(text) {
  if (text.indexOf('\\/') === -1 && !/\\u002[fF]/.test(text)) return text;
  return text.replace(/\\\//g, '/').replace(/\\u002[fF]/g, '/');
}

/** 行号查询：一次性记录所有换行位置，之后二分查找。 */
export function makeLineLookup(text) {
  let newlines = null;
  return (offset) => {
    if (newlines === null) {
      newlines = [];
      let i = -1;
      while ((i = text.indexOf('\n', i + 1)) !== -1) newlines.push(i);
    }
    let lo = 0;
    let hi = newlines.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (newlines[mid] < offset) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
}

export function makeSnippet(text, start, end) {
  const s = Math.max(0, start - SNIPPET_RADIUS);
  const e = Math.min(text.length, end + SNIPPET_RADIUS);
  let snip = text.slice(s, e).replace(/\s+/g, ' ');
  if (snip.length > SNIPPET_MAX) snip = snip.slice(0, SNIPPET_MAX) + '…';
  return (s > 0 ? '…' : '') + snip + (e < text.length && !snip.endsWith('…') ? '…' : '');
}

function makeContext(text, start, end, filters) {
  return {
    text,
    start,
    end,
    filters,
    before: (n) => text.slice(Math.max(0, start - n), start),
    after: (n) => text.slice(end, end + n),
  };
}

/**
 * 创建引擎。
 *   rules         rules.json 中的 rules 数组
 *   filters       filters.json 对象
 *   customRules   用户自定义规则（同 id 会覆盖内置规则）
 *   disabledRules 被禁用的规则 id 列表
 *   snippets      是否生成来源片段，扩展后台关闭
 * 返回 { rules, errors, analyze(text, options) }。
 */
export function createEngine({ rules = [], filters = {}, customRules = [], disabledRules = [], snippets = true } = {}) {
  const compiledFilters = compileFilters(filters);
  const disabled = new Set(disabledRules);
  const { rules: compiled, errors } = compileRules([...rules, ...customRules]);
  const active = compiled.filter((r) => r.enabled && !disabled.has(r.id));
  const urlRuleEnabled = active.some((r) => r.id === 'url-absolute');

  /**
   * 分析一段文本。
   * options:
   *   file              来源标识（URL、"inline#1"、sourcemap 里的源码路径）
   *   via               可选，二级来源（例如源码来自哪个 .map）
   *   maxMatchesPerRule 默认 300
   *   maxFindings       默认 3000
   *   deadline          时间戳（ms），超过就停止
   *   literals          是否跑字面量层，默认 true
   * 返回 { findings, jsRefs, truncated, stats }
   */
  function analyze(text, options = {}) {
    const {
      file = '',
      via,
      maxMatchesPerRule = 300,
      maxFindings = 3000,
      deadline = Infinity,
      literals = true,
      now = Date.now,
    } = options;
    const found = new Map();
    const jsRefs = new Set();
    let truncated = false;
    const stats = { rulesRun: 0, literals: 0, ms: 0, droppedFindings: 0 };
    let privacyLimited = false;
    const t0 = now();

    const add = (f, srcText, lineOf, start, end) => {
      const source = { file, line: lineOf(start) };
      if (snippets) source.snippet = makeSnippet(srcText, start, end);
      if (via) source.via = via;
      const r = mergeFindings(found, [{ ...f, key: findingKey(f.category, f.value), sources: [source] }], { maxSources: 1, maxFindings });
      if (r.dropped) {
        stats.droppedFindings += r.dropped;
        truncated = true;
        if (r.droppedPrivate) privacyLimited = true;
      }
    };

    // —— 第 1 层：规则 ——
    const norm = normalizeEscapes(text);
    const normLine = makeLineLookup(norm);
    for (const rule of active) {
      if (now() > deadline) {
        truncated = true;
        privacyLimited = true;
        break;
      }
      stats.rulesRun++;
      const re = rule.regex;
      re.lastIndex = 0;
      let count = 0;
      let m;
      while ((m = re.exec(norm)) !== null) {
        if (++count > maxMatchesPerRule || now() > deadline) {
          truncated = true;
          if (rule.category === 'secret' || rule.category === 'pii') privacyLimited = true;
          break;
        }
        if (m[0].length === 0) {
          // Unicode 模式下停在代理对中间会回退到同一位置。空匹配也占用预算。
          re.lastIndex += re.unicode && norm.codePointAt(re.lastIndex) > 0xffff ? 2 : 1;
          continue;
        }
        const raw = m[rule.group];
        if (!raw) continue;
        const value = raw.trim();
        if (!value) continue;
        const start = m.index;
        const end = m.index + m[0].length;
        const v = runValidators(rule.validators, value, makeContext(norm, start, end, compiledFilters));
        if (!v.ok) continue;
        if (rule.category === 'url') {
          // URL 规则的结果交给 classify 统一处理：去噪、派生域名/内网 IP
          for (const f of findingsFromUrl(value, compiledFilters, { label: rule.name, confidence: v.confidence || rule.confidence })) {
            add(f, norm, normLine, start, end);
          }
          continue;
        }
        const f = { category: rule.category, value, label: rule.name, ruleId: rule.id, confidence: v.confidence || rule.confidence };
        if (v.note) f.note = v.note;
        add(f, norm, normLine, start, end);
      }
    }

    // —— 第 2 层：字符串字面量 ——
    if (literals && !truncated) {
      const lineOf = makeLineLookup(text);
      const lits = joinConcatenations(text, scanStringLiterals(text));
      stats.literals = lits.length;
      for (let i = 0; i < lits.length; i++) {
        if ((i & 511) === 0 && now() > deadline) {
          truncated = true;
          break;
        }
        const lit = lits[i];
        const ctx = text.slice(Math.max(0, lit.start - 60), lit.start);
        for (const f of classifyLiteral(lit.value, ctx, compiledFilters, { urlRuleEnabled })) {
          if (f.category === 'jsref') {
            jsRefs.add(f.value);
            continue;
          }
          add(f, text, lineOf, lit.start, lit.end);
        }
      }
    }

    stats.ms = now() - t0;
    return { findings: [...found.values()], jsRefs: [...jsRefs], truncated, privacyLimited, stats };
  }

  return { rules: active, allRules: compiled, errors, filters: compiledFilters, analyze };
}
