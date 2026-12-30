// 在 JSON.parse 分配对象前限制嵌套和结构项。字符串中的标点不参与计数。
export function checkJsonStructure(text, maxItems, maxDepth = 32) {
  let quoted = false;
  let depth = 0;
  let items = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '\\') i++;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === '[' || char === '{') {
      depth++;
      items++;
    } else if (char === ']' || char === '}') depth--;
    else if (char === ',') items++;
    if (depth > maxDepth || items > maxItems) throw new RangeError('JSON 结构超过上限');
  }
}
