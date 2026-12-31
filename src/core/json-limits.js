// JSON.parse 会把某些小数舍入为整数，如 1e-999 → 0。按小数点位置检查原文，
// 仍允许 1.0、10e-1 等值为整数的写法。数字的语法由 JSON.parse 校验。
function roundedToInteger(token) {
  if (!/[.eE]/.test(token) || !Number.isSafeInteger(Number(token))) return false;
  const [coefficient, exponent = '0'] = token.split(/[eE]/);
  const [whole, fraction = ''] = coefficient.split('.');
  const places = fraction.length - Number(exponent);
  return places > 0 && /[1-9]/.test((whole + fraction).slice(-places));
}

// 常规字段直接定位引号。遇到可能转义的引号时按 JSON 规则逐对跳过反斜杠及其后字符。
// 缺少结束引号时由 JSON.parse 报告格式错误。
function stringEnd(text, start) {
  const end = text.indexOf('"', start + 1);
  if (end < 0) return text.length;
  if (text[end - 1] !== '\\') return end;

  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '"') return i;
  }
  return text.length;
}

// 在 JSON.parse 分配对象前限制嵌套和结构项。字符串中的标点不参与计数。
function measureJson(text, maxItems, maxDepth, checkNumbers) {
  let depth = 0;
  let items = 0;
  let fields = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === ' ') continue;
    if (char === '"') i = stringEnd(text, i);
    else if (char === '[' || char === '{') {
      depth++;
      items++;
    } else if (char === ']' || char === '}') depth--;
    else if (char === ',') items++;
    else if (char === ':') fields++;
    else if (checkNumbers && char >= '0' && char <= '9') {
      const start = i;
      while (i + 1 < text.length && '0123456789eE.+-'.includes(text[i + 1])) i++;
      if (roundedToInteger(text.slice(start, i + 1))) throw new SyntaxError('JSON 数字精度不足');
    }
    if (depth > maxDepth || items > maxItems) throw new RangeError('JSON 结构超过上限');
  }
  return fields;
}

export function checkJsonStructure(text, maxItems, maxDepth = 32) {
  measureJson(text, maxItems, maxDepth, false);
}

function countFields(value) {
  if (!value || typeof value !== 'object') return 0;
  let count = 0;
  if (Array.isArray(value)) {
    for (const item of value) count += countFields(item);
  } else {
    for (const key of Object.keys(value)) count += 1 + countFields(value[key]);
  }
  return count;
}

// 每个对象成员在 JSON 原文中恰有一个冒号。重复字段会被解析器覆盖，
// 此时字段总数必然减少，包括转义写法不同、解析后同名的字段。
export function parseImportJson(text) {
  try {
    const fields = measureJson(text, 500000, 32, true);
    const value = JSON.parse(text);
    if (fields !== countFields(value)) return { error: 'duplicate' };
    return { value };
  } catch (error) {
    return { error: error instanceof RangeError ? 'structure' : 'invalid' };
  }
}
