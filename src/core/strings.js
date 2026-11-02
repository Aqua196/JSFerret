// JS 字符串字面量扫描器。
//
// 目标：从（通常是压缩过的）JS 源码里线性地取出所有字符串字面量 '...' "..." `...`，
// 同时跳过注释和正则字面量。为什么不直接用一个"匹配引号"的正则：
//   压缩代码通常只有一行，只要遇到一个正则字面量 /["']/ 或注释里的单个引号，
//   简单正则就会"错位"——之后所有的代码被当成字符串、字符串被当成代码。
// 为什么不用完整的 JS 解析器（acorn 等）：要引入依赖/打包，且页面里的脚本可能有语法错误；
// 这里只需要"足够好"的词法分析，出错时也只影响局部。
//
// 正则 vs 除号的判定沿用经典启发式：看上一个有意义的 token——
//   如果是标识符、数字、字符串、) 或 ]，那么 / 是除号；否则（运算符、( , = 关键字 return 等）是正则开头。
// 已知误判：a++ / 2、`}` 后紧跟除号（极少见）。误判的影响范围限于一个正则长度（有上限）。

const KEYWORDS_BEFORE_EXPRESSION = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw',
  'case', 'do', 'else', 'yield', 'await', 'extends',
]);

const MAX_REGEX_LENGTH = 8192;
const MAX_TEMPLATE_DEPTH = 32;

function isIdentStart(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c === 35 || c > 127;
}
function isIdentPart(c) {
  return isIdentStart(c) || (c >= 48 && c <= 57);
}
function isDigit(c) {
  return c >= 48 && c <= 57;
}

/**
 * 反转义 JS 字符串内容（只处理常见情形：\n \t \/ \xHH \uHHHH \u{H+} 和行续接）。
 * 目的是把 "https:\/\/api.x.com" 还原成 "https://api.x.com"。
 */
export function unescapeJs(s) {
  if (s.indexOf('\\') === -1) return s;
  return s.replace(/\\(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(\r\n|[\s\S]))/g, (m, cp, u4, x2, ch) => {
    const hex = cp || u4 || x2;
    if (hex) {
      const code = parseInt(hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    switch (ch) {
      case 'n': return '\n';
      case 't': return '\t';
      case 'r': return '\r';
      case 'b': return '\b';
      case 'f': return '\f';
      case 'v': return '\v';
      case '0': return '\0';
      case '\n': case '\r': case '\r\n': case ' ': case ' ': return '';
      default: return ch;
    }
  });
}

/** 模板字符串里 ${expr} 的占位名：简单标识符/成员链取最后一段，其他统一用 param。 */
export function placeholderName(expr) {
  const e = expr.trim();
  if (/^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*$/.test(e)) {
    const parts = e.split(/\??\./);
    return parts[parts.length - 1];
  }
  return 'param';
}

/**
 * 扫描源码中的字符串字面量。
 * 返回数组，元素为 { value, start, end, quote }：
 *   value  反转义后的内容；模板字符串中 ${x} 被替换为 {x}
 *   start  开引号位置；end 闭引号之后的位置
 *   quote  ' " 或 `
 * 结果按 start 升序。
 */
export function scanStringLiterals(src, { maxLiteralLength = 8192 } = {}) {
  const out = [];
  const n = src.length;

  function readQuoted(i, q) {
    // i 指向开引号
    let j = i + 1;
    let hasEscape = false;
    while (j < n) {
      const c = src.charCodeAt(j);
      if (c === 92) { hasEscape = true; j += 2; continue; } // 反斜杠
      if (c === q) break;
      if (c === 10 || c === 13) return j; // 未闭合：在换行处终止，不记录
      j++;
    }
    if (j >= n) return n;
    const len = j - i - 1;
    if (len <= maxLiteralLength) {
      const raw = src.slice(i + 1, j);
      out.push({ value: hasEscape ? unescapeJs(raw) : raw, start: i, end: j + 1, quote: String.fromCharCode(q) });
    }
    return j + 1;
  }

  function skipRegex(i) {
    // i 指向开头的 /
    let j = i + 1;
    let inClass = false;
    const limit = Math.min(n, i + MAX_REGEX_LENGTH);
    while (j < limit) {
      const c = src.charCodeAt(j);
      if (c === 92) { j += 2; continue; }
      if (c === 10 || c === 13) return -1; // 正则不能跨行 → 说明判断错了
      if (inClass) {
        if (c === 93) inClass = false; // ]
      } else if (c === 91) {
        inClass = true; // [
      } else if (c === 47) { // /
        j++;
        while (j < n && isIdentPart(src.charCodeAt(j))) j++; // flags
        return j;
      }
      j++;
    }
    return -1;
  }

  function readTemplate(i, depth) {
    // i 指向开头的反引号
    let j = i + 1;
    let segStart = j;
    let value = '';
    let hasEscape = false;
    while (j < n) {
      const c = src.charCodeAt(j);
      if (c === 92) { hasEscape = true; j += 2; continue; }
      if (c === 96) { // 结束反引号
        value += src.slice(segStart, j);
        if (j - i - 1 <= maxLiteralLength) {
          out.push({ value: hasEscape ? unescapeJs(value) : value, start: i, end: j + 1, quote: '`' });
        }
        return j + 1;
      }
      if (c === 36 && src.charCodeAt(j + 1) === 123) { // ${
        value += src.slice(segStart, j);
        const exprStart = j + 2;
        const after = depth >= MAX_TEMPLATE_DEPTH ? n : scanCode(exprStart, true, depth + 1);
        const exprEnd = Math.max(exprStart, after - 1);
        value += '{' + placeholderName(src.slice(exprStart, exprEnd)) + '}';
        j = after;
        segStart = j;
        continue;
      }
      j++;
    }
    return n;
  }

  // 扫描代码区域。inTemplateExpr 为 true 时遇到配平的 } 就返回（模板字符串的 ${ ... }）。
  function scanCode(i, inTemplateExpr, depth) {
    let regexAllowed = true;
    let braces = 0;
    while (i < n) {
      const c = src.charCodeAt(i);
      // 空白
      if (c === 32 || c === 10 || c === 9 || c === 13 || c === 0xa0 || c === 0xfeff || c === 0x2028 || c === 0x2029) {
        i++;
        continue;
      }
      if (c === 47) { // /
        const next = src.charCodeAt(i + 1);
        if (next === 47) { // 行注释
          const e = src.indexOf('\n', i + 2);
          i = e === -1 ? n : e;
          continue;
        }
        if (next === 42) { // 块注释
          const e = src.indexOf('*/', i + 2);
          i = e === -1 ? n : e + 2;
          continue;
        }
        if (regexAllowed) {
          const e = skipRegex(i);
          if (e !== -1) {
            i = e;
            regexAllowed = false;
            continue;
          }
        }
        i++;
        regexAllowed = true;
        continue;
      }
      if (c === 34 || c === 39) { // " '
        i = readQuoted(i, c);
        regexAllowed = false;
        continue;
      }
      if (c === 96) { // `
        i = readTemplate(i, depth);
        regexAllowed = false;
        continue;
      }
      if (c === 123) { braces++; i++; regexAllowed = true; continue; } // {
      if (c === 125) { // }
        if (inTemplateExpr && braces === 0) return i + 1;
        braces--;
        i++;
        regexAllowed = true;
        continue;
      }
      if (c === 41 || c === 93) { i++; regexAllowed = false; continue; } // ) ]
      if (isIdentStart(c)) {
        let j = i + 1;
        while (j < n && isIdentPart(src.charCodeAt(j))) j++;
        // 只有短单词才可能是关键字，避免对长标识符做 slice
        regexAllowed = j - i <= 10 && KEYWORDS_BEFORE_EXPRESSION.has(src.slice(i, j));
        i = j;
        continue;
      }
      if (isDigit(c)) {
        let j = i + 1;
        while (j < n) {
          const d = src.charCodeAt(j);
          if (isIdentPart(d) || d === 46) j++; // 字母数字和小数点（含 1e5、0x1F、1_000）
          else break;
        }
        i = j;
        regexAllowed = false;
        continue;
      }
      // 其他标点：之后可以是正则
      i++;
      regexAllowed = true;
    }
    return n;
  }

  scanCode(0, false, 0);
  // 模板内嵌套的字面量会先于外层模板被记录，这里按位置排序
  out.sort((a, b) => a.start - b.start);
  return out;
}

const CONCAT_VAR = /^\s*\+\s*([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*)(?:\(\))?\s*/y;
const CONCAT_PLUS = /^\s*\+\s*$/;

/**
 * 合并路径字符串的简单拼接，例如：
 *   "/api/user/" + id + "/detail"  →  "/api/user/{id}/detail"
 *   "/api/order/" + e.orderNo       →  "/api/order/{orderNo}"
 *   "/api/" + "v2/list"             →  "/api/v2/list"
 * 只对以 / 或 http 开头的字面量做，避免把普通文案拼起来。
 * 被合并的字面量会被替换为一个合并后的条目（start 取第一个，end 取最后一个）。
 */
export function joinConcatenations(src, literals, { maxChain = 6 } = {}) {
  const result = [];
  let i = 0;
  while (i < literals.length) {
    const first = literals[i];
    if (!/^(?:\/|https?:)/i.test(first.value)) {
      result.push(first);
      i++;
      continue;
    }
    let value = first.value;
    let end = first.end;
    let j = i + 1;
    let chain = 0;
    while (chain < maxChain) {
      const next = literals[j];
      // 情况 1：  "a" + "b"
      if (next && CONCAT_PLUS.test(src.slice(end, next.start))) {
        value += next.value;
        end = next.end;
        j++;
        chain++;
        continue;
      }
      // 情况 2：  "a" + ident [+ "b"]
      CONCAT_VAR.lastIndex = 0;
      const rest = src.slice(end, end + 200);
      const m = CONCAT_VAR.exec(rest);
      if (!m) break;
      const name = m[1].split(/\??\./).pop();
      const afterVar = end + m[0].length;
      const next2 = literals[j];
      if (next2 && /^\+\s*$/.test(src.slice(afterVar, next2.start))) {
        value += '{' + name + '}' + next2.value;
        end = next2.end;
        j++;
        chain++;
        continue;
      }
      // 后面没有字符串了：只有当变量后面是表达式结束（, ) ; } 等）时才追加占位符；
      // 后面还有 . [ ( + 说明是更复杂的表达式，宁可不拼。
      const tail = src.charAt(afterVar);
      if (tail && !/[.[(\w$+]/.test(tail)) {
        value += '{' + name + '}';
      }
      break;
    }
    result.push(j === i + 1 && value === first.value ? first : { value, start: first.start, end, quote: first.quote, joined: true });
    i = j;
  }
  return result;
}
