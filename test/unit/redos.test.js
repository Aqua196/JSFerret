// ReDoS（正则回溯爆炸）防护测试。
// 页面 JS 是不可信输入：恶意页面可以构造让某条正则指数级回溯的字符串，把 Service Worker 卡死。
// 这里对每条规则跑一组"病态输入"，要求每条规则在每个输入上都在时间预算内完成。
// 新增规则如果这里变慢，通常是用了无上限的重叠量词（如 [\w-]+[\w]+），请给量词加上限。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RULES, FILTERS } from '../helpers/load.js';
import { createEngine } from '../../src/core/extractor.js';

const N = 100_000;
const rep = (s) => s.repeat(Math.ceil(N / s.length)).slice(0, N);

const INPUTS = {
  letters: rep('a'),
  alnum: rep('aB3'),
  digits: rep('1'),
  hex: rep('a1f'),
  dots: rep('a.'),
  ipish: rep('10.'),
  slashes: rep('/a'),
  at: rep('a@a.'),
  quotes: rep('"a":"'),
  assign: rep('secretKey:"'),
  password: rep('password='),
  prefixes: rep('LTAIAKIDAKLTsk-eyJghp_xoxb-AIza'),
  jwtish: rep('eyJabcdefghij.'),
  urlish: rep('http://a'),
  bearer: rep('Bearer '),
  pem: '-----BEGIN RSA PRIVATE KEY-----' + rep('A'),
  base64: rep('QUJD+/'),
  bucket: rep('a-1.'),
  email: rep('a.b+c'),
};

const BUDGET_MS = 400; // 每条规则 × 每个 100KB 输入（CI 机器较慢，留足余量）

for (const rule of RULES) {
  test(`ReDoS: ${rule.id}`, () => {
    const eng = createEngine({ rules: [rule], filters: FILTERS });
    for (const [name, input] of Object.entries(INPUTS)) {
      const t0 = performance.now();
      eng.analyze(input, { literals: false, maxMatchesPerRule: 1e9 });
      const ms = performance.now() - t0;
      assert.ok(ms < BUDGET_MS, `规则 ${rule.id} 在输入 ${name} 上耗时 ${ms.toFixed(0)}ms（预算 ${BUDGET_MS}ms）`);
    }
  });
}

test('整体时间预算：deadline 到了就停止并标记 truncated', () => {
  const eng = createEngine({ rules: RULES, filters: FILTERS });
  let t = 0;
  const r = eng.analyze('var a="/api/x";'.repeat(1000), { now: () => (t += 1000), deadline: 2500 });
  assert.equal(r.truncated, true);
});

test('每条规则的匹配次数上限', () => {
  const eng = createEngine({ rules: RULES.filter((r) => r.id === 'ip-private'), filters: FILTERS });
  const text = Array.from({ length: 50 }, (_, i) => `"10.0.0.${i + 1}"`).join(',');
  const r = eng.analyze(text, { literals: false, maxMatchesPerRule: 10 });
  assert.equal(r.findings.length, 10);
  assert.equal(r.truncated, true);
});
