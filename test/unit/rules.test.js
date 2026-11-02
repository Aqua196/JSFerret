// 逐条规则测试：rules.json 中每条规则都必须在 CASES 里有至少一个"应命中"和一个"不应命中"的样例。
// 新增规则时，在这里加样例即可（测试会提醒你缺了哪条）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RULES, engine, engineForRule } from '../helpers/load.js';
import { FAKE, rand, HEX } from '../helpers/fake.js';
import { compileRules } from '../../src/core/rules.js';

// match: [源码片段, 期望提取出的值]；noMatch: 源码片段（不应产生该规则类别的发现）
const CASES = {
  'url-absolute': {
    match: [
      ['fetch("https://api.target.com/v1/users?id=1")', 'https://api.target.com/v1/users?id=1'],
      ['// 接口文档 http://10.2.3.4:8080/swagger-ui.html', 'http://10.2.3.4:8080/swagger-ui.html'],
      ['var u="https:\\/\\/cdn.target.com\\/data.json"', 'https://cdn.target.com/data.json'],
    ],
    noMatch: ['e.setAttribute("xmlns","http://www.w3.org/2000/svg")', 'var logo="https://cdn.target.com/logo.png"', 'var s="ftp is not http"'],
  },
  'ip-private': {
    match: [['host:"192.168.1.20:8080"', '192.168.1.20:8080'], ['var a="10.0.0.5"', '10.0.0.5'], ['proxy("172.20.1.1")', '172.20.1.1']],
    noMatch: ['version:"10.0.0.1"', 'dns:"8.8.8.8"', 'x="10.0.0.256"', 'v="1.10.0.0.1"', 'n=172.32.0.1'],
  },
  'aliyun-oss-bucket': {
    match: [['src="https://my-bucket.oss-cn-hangzhou.aliyuncs.com/a.png"', 'my-bucket.oss-cn-hangzhou.aliyuncs.com']],
    noMatch: ['endpoint:"oss-cn-hangzhou.aliyuncs.com"'],
  },
  'tencent-cos-bucket': {
    match: [['u="https://files-1250000000.cos.ap-guangzhou.myqcloud.com/x"', 'files-1250000000.cos.ap-guangzhou.myqcloud.com']],
    noMatch: ['region:"cos.ap-guangzhou.myqcloud.com"'],
  },
  'huawei-obs-bucket': {
    match: [['u="https://static-res.obs.cn-north-4.myhuaweicloud.com/x"', 'static-res.obs.cn-north-4.myhuaweicloud.com']],
    noMatch: ['endpoint:"obs.cn-north-4.myhuaweicloud.com"'],
  },
  'aws-s3-bucket': {
    match: [['u="https://assets-prod.s3.amazonaws.com/x"', 'assets-prod.s3.amazonaws.com'], ['u="https://data.s3.us-west-2.amazonaws.com"', 'data.s3.us-west-2.amazonaws.com']],
    noMatch: ['u="https://s3.amazonaws.com/"'],
  },
  'aliyun-ak-id': {
    match: [[`accessKeyId:"${FAKE.aliyunAkId()}"`, FAKE.aliyunAkId()]],
    noMatch: ['accessKeyId:"LTAIxxxxxxxxxxxxxxxx"', 'k="LTAI1234"'],
  },
  'accesskey-secret-context': {
    match: [[`accessKeySecret: "${FAKE.aliyunSecret()}"`, FAKE.aliyunSecret()], [`ACCESS_KEY_SECRET='${FAKE.aliyunSecret()}'`, FAKE.aliyunSecret()]],
    noMatch: [`accessKeySecret: "${'x'.repeat(30)}"`, `secret: "${FAKE.aliyunSecret()}"`],
  },
  'tencent-secret-id': {
    match: [[`SecretId:"${FAKE.tencentSecretId()}"`, FAKE.tencentSecretId()]],
    noMatch: [`id:"AKID${'x'.repeat(32)}"`],
  },
  'secretkey-context': {
    match: [[`secretKey:"${FAKE.tencentSecretKey()}"`, FAKE.tencentSecretKey()]],
    noMatch: [`secretKey:"${'a'.repeat(32)}"`],
  },
  'accesskey-20-context': {
    match: [[`ak: "${FAKE.huaweiAk()}"`, FAKE.huaweiAk()], [`access_key_id="${FAKE.huaweiAk()}"`, FAKE.huaweiAk()]],
    noMatch: [`ak: "${'A'.repeat(20)}"`, `break: "${FAKE.huaweiAk()}"`],
  },
  'secret-access-key-40': {
    match: [[`sk: "${FAKE.huaweiSk()}"`, FAKE.huaweiSk()], [`secretAccessKey:'${FAKE.huaweiSk()}'`, FAKE.huaweiSk()]],
    noMatch: [`sk: "${'x'.repeat(40)}"`, `task: "${FAKE.huaweiSk()}"`],
  },
  'baidu-bce-ak': {
    match: [[`bceAccessKeyId: "${FAKE.baiduAk()}"`, FAKE.baiduAk()]],
    noMatch: [`accessKeyId: "${FAKE.baiduAk()}"`],
  },
  'baidu-map-ak': {
    match: [[`s.src="https://api.map.baidu.com/api?v=3.0&ak=${FAKE.baiduMapAk()}"`, FAKE.baiduMapAk()]],
    noMatch: ['s.src="https://api.map.baidu.com/api?v=3.0"'],
  },
  'amap-key': {
    match: [[`"https://webapi.amap.com/maps?v=2.0&key=${FAKE.amapKey()}"`, FAKE.amapKey()]],
    noMatch: ['"https://webapi.amap.com/maps?v=2.0"'],
  },
  'amap-security-code': {
    match: [[`window._AMapSecurityConfig={securityJsCode:"${FAKE.amapKey()}"}`, FAKE.amapKey()]],
    noMatch: ['window._AMapSecurityConfig={securityJsCode:code}'],
  },
  'jdcloud-ak': {
    match: [[`ak="${FAKE.jdcloudAk()}"`, FAKE.jdcloudAk()]],
    noMatch: ['ak="JDC_SHORT"'],
  },
  'volcengine-ak': {
    match: [[`ak="${FAKE.volcAk()}"`, FAKE.volcAk()]],
    noMatch: [`ak="AKLT${'a'.repeat(30)}"`],
  },
  'qiniu-key-context': {
    match: [[`qiniuAccessKey: "${FAKE.qiniuKey()}"`, FAKE.qiniuKey()]],
    noMatch: [`accessKey: "${FAKE.qiniuKey()}"`],
  },
  'ucloud-key-context': {
    match: [[`ucloudPublicKey: "${FAKE.ucloudKey()}"`, FAKE.ucloudKey()]],
    noMatch: [`publicKey: "${FAKE.ucloudKey()}"`],
  },
  'aws-ak-id': {
    match: [[`k="${FAKE.awsAkId()}"`, FAKE.awsAkId()]],
    noMatch: ['k="AKIAIOSFODNN7EXAMPLE"'],
  },
  'google-api-key': {
    match: [[`apiKey:"${FAKE.googleKey()}"`, FAKE.googleKey()]],
    noMatch: ['apiKey:"AIzaShort"'],
  },
  'github-token': { match: [[`t="${FAKE.githubToken()}"`, FAKE.githubToken()]], noMatch: ['t="ghp_short"'] },
  'gitlab-token': { match: [[`t="${FAKE.gitlabToken()}"`, FAKE.gitlabToken()]], noMatch: ['t="glpat-short"'] },
  'slack-token': { match: [[`t="${FAKE.slackToken()}"`, FAKE.slackToken()]], noMatch: ['t="xoxb-123"'] },
  'slack-webhook': { match: [[`u="${FAKE.slackWebhook()}"`, FAKE.slackWebhook()]], noMatch: ['u="https://hooks.slack.com/services/"'] },
  'dingtalk-webhook': { match: [[`u="${FAKE.dingtalkWebhook()}"`, FAKE.dingtalkWebhook()]], noMatch: ['u="https://oapi.dingtalk.com/robot/send?access_token="+t'] },
  'wecom-webhook': { match: [[`u="${FAKE.wecomWebhook()}"`, FAKE.wecomWebhook()]], noMatch: ['u="https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key="+k'] },
  'feishu-webhook': { match: [[`u="${FAKE.feishuWebhook()}"`, FAKE.feishuWebhook()]], noMatch: ['u="https://open.feishu.cn/open-apis/bot/v2/hook/"+id'] },
  'wechat-appid': { match: [[`appid:"${FAKE.wechatAppId()}"`, FAKE.wechatAppId()]], noMatch: ['appid:"wx123"', 'x="awx0123456789abcdef"'] },
  'appsecret-context': { match: [[`appSecret:"${FAKE.appSecret()}"`, FAKE.appSecret()]], noMatch: [`appSecret:"${'0'.repeat(32)}"`] },
  'wecom-corpid': { match: [[`corpid:"${FAKE.wecomCorpId()}"`, FAKE.wecomCorpId()]], noMatch: ['corpid:"ww12"'] },
  'wecom-corpsecret': { match: [[`corpsecret:"${FAKE.wecomCorpSecret()}"`, FAKE.wecomCorpSecret()]], noMatch: ['corpsecret:"short"'] },
  jwt: {
    match: [[`token="${FAKE.jwt()}"`, FAKE.jwt()]],
    noMatch: ['t="eyJxxxxxxxxxxxxx.eyJyyyyyyyyyyyyyy.zzzz"'],
  },
  'bearer-token': {
    match: [[`headers:{Authorization:"Bearer ${FAKE.bearer()}"}`, FAKE.bearer()]],
    noMatch: ['Authorization:"Bearer "+token', `Authorization:"Bearer ${'x'.repeat(30)}"`],
  },
  'basic-auth': {
    match: [[`Authorization:"Basic ${FAKE.basicAuth()}"`, FAKE.basicAuth()]],
    noMatch: ['Authorization:"Basic aGVsbG8gd29ybGQ="'],
  },
  'private-key': {
    match: [[`var k="${FAKE.privateKey()}"`, FAKE.privateKey().replace(/\\n/g, '\\n')]],
    // 第二个是 jsencrypt 库里"生成"PEM 的代码（真实误报回归）
    noMatch: ['var k="-----BEGIN PUBLIC KEY-----"', 'var t="-----BEGIN RSA PRIVATE KEY-----\\n";return t+=e.wordwrap(this[h]())+"\\n-----END RSA PRIVATE KEY-----"'],
  },
  'url-credentials': {
    match: [['db:"mysql://root:S3cr3tPass@10.0.0.8:3306/prod"', 'mysql://root:S3cr3tPass@10.0.0.8']],
    noMatch: ['db:"mysql://user:password@localhost"', 'u="https://user:${pwd}@x.com"'],
  },
  'jdbc-url': {
    match: [['url:"jdbc:mysql://10.1.1.1:3306/prod?useSSL=false"', 'jdbc:mysql://10.1.1.1:3306/prod?useSSL=false']],
    noMatch: ['x="jdbc:"'],
  },
  'password-assignment': {
    match: [[`password: "${FAKE.password()}"`, FAKE.password()], ['userPassword:"Qwe!2345x"', 'Qwe!2345x']],
    noMatch: ['type:"password"', 'password: "请输入密码啊啊"', 'password: "${pwd}"', 'bypass: "abcdef123"', 'password:"loginPassword"'],
  },
  'generic-secret-assignment': {
    match: [[`apiKey: "${FAKE.genericApiKey()}"`, FAKE.genericApiKey()], [`client_secret="${rand(24, undefined, 77)}"`, rand(24, undefined, 77)]],
    noMatch: ['token: "access_token_storage_key"', `secret: "${'a'.repeat(20)}"`, 'tokenKey: "Admin-Token-Key-Name"'],
  },
  'stripe-key': { match: [[`k="${FAKE.stripeKey()}"`, FAKE.stripeKey()]], noMatch: ['k="sk_test_abc"'] },
  'npm-token': { match: [[`t="${FAKE.npmToken()}"`, FAKE.npmToken()]], noMatch: ['t="npm_short"'] },
  'openai-api-key': { match: [[`k="${FAKE.openaiKey()}"`, FAKE.openaiKey()]], noMatch: ['k="sk-abc"'] },
  'anthropic-api-key': { match: [[`k="${FAKE.anthropicKey()}"`, FAKE.anthropicKey()]], noMatch: ['k="sk-ant-api03-short"'] },
  'azure-storage-connection': { match: [[`c="${FAKE.azureConn()}"`, FAKE.azureConn()]], noMatch: ['c="DefaultEndpointsProtocol=https;AccountName=x;AccountKey="'] },
  'cryptojs-key': {
    match: [['var key=CryptoJS.enc.Utf8.parse("k3yF0rAES_2024!!")', 'k3yF0rAES_2024!!']],
    noMatch: ['var key=CryptoJS.enc.Utf8.parse(k)', 'CryptoJS.enc.Utf8.parse("your_key_here")'],
  },
  'symmetric-key-assignment': {
    match: [['aesKey: "1a2b3c4d5e6f7g8h"', '1a2b3c4d5e6f7g8h'], ['const AES_IV="0102030405060708"', '0102030405060708']],
    noMatch: ['aesKey: "aesKeyName"', 'codes_key: "abcdef123456"'],
  },
  'jsencrypt-public-key': {
    match: [[`e.setPublicKey("MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQ${rand(80, undefined, 90)}")`, `MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQ${rand(80, undefined, 90)}`]],
    noMatch: ['e.setPublicKey(pubKey)'],
  },
  email: {
    match: [['contact:"security@target.com"', 'security@target.com'], ['"ops.team+alert@corp.target.com.cn"', 'ops.team+alert@corp.target.com.cn']],
    noMatch: ['src:"logo@2x.png"', 'mail:"user@example.com"', 'import "@babel/core"'],
  },
  'phone-cn': {
    match: [['mobile:"13912340987"', '13912340987'], ['tel:"+86 15987650234"', '15987650234']],
    noMatch: ['mobile:"13800138000"', 'ts=1391234098712', 'x="23912340987"', 'm="13912345678"'],
  },
  'idcard-cn': {
    match: [['idNo:"11010519491231002X"', '11010519491231002X']],
    noMatch: ['idNo:"110105194912310021"', 'n="991234199001011234"'],
  },
};

test('每条规则都有测试样例', () => {
  const missing = RULES.map((r) => r.id).filter((id) => !CASES[id]);
  assert.deepEqual(missing, [], `以下规则缺少测试样例，请在 CASES 中补充: ${missing.join(', ')}`);
  const extra = Object.keys(CASES).filter((id) => !RULES.some((r) => r.id === id));
  assert.deepEqual(extra, [], `CASES 中有不存在的规则: ${extra.join(', ')}`);
});

test('所有内置规则都能编译', () => {
  const { rules, errors } = compileRules(RULES);
  assert.deepEqual(errors, []);
  assert.equal(rules.length, RULES.length);
  const ids = new Set(RULES.map((r) => r.id));
  assert.equal(ids.size, RULES.length, '规则 id 重复');
});

for (const rule of RULES) {
  const cases = CASES[rule.id];
  if (!cases) continue;
  test(`规则 ${rule.id}`, () => {
    const eng = engineForRule(rule.id);
    for (const [src, expected] of cases.match) {
      const found = eng.analyze(src, { file: 't.js', literals: false }).findings.filter((f) => f.category === rule.category);
      assert.ok(
        found.some((f) => f.value === expected),
        `应命中: ${src}\n期望值: ${expected}\n实际: ${JSON.stringify(found.map((f) => f.value))}`,
      );
    }
    for (const src of cases.noMatch) {
      const found = eng.analyze(src, { file: 't.js', literals: false }).findings.filter((f) => f.category === rule.category);
      assert.deepEqual(found.map((f) => f.value), [], `不应命中: ${src}`);
    }
  });
}

test('来源信息：行号与上下文片段', () => {
  const eng = engineForRule('aliyun-ak-id');
  const ak = FAKE.aliyunAkId();
  const [f] = eng.analyze(`// line1\nvar a=1;\nconst cfg = { accessKeyId: "${ak}" };`, { file: 'https://x/app.js' }).findings;
  assert.equal(f.sources[0].file, 'https://x/app.js');
  assert.equal(f.sources[0].line, 3);
  assert.match(f.sources[0].snippet, /accessKeyId/);
});

test('JWT 校验器给出 alg 说明', () => {
  const [f] = engineForRule('jwt').analyze(`t="${FAKE.jwt()}"`, { literals: false }).findings;
  assert.match(f.note, /alg=HS256/);
  assert.match(f.note, /role=admin/);
});

test('手机号：裸数字常量降为 low', () => {
  const [f] = engineForRule('phone-cn').analyze('var n=13912340987;', { literals: false }).findings;
  assert.equal(f.confidence, 'low');
});

test('身份证校验位通过时升为 high', () => {
  const [f] = engineForRule('idcard-cn').analyze('idNo:"11010519491231002X"', { literals: false }).findings;
  assert.equal(f.confidence, 'high');
});

test('同一个值被多条规则命中时去重，保留最高置信度', () => {
  const key = rand(32, HEX, 5);
  // appsecret-context(medium) 与 generic-secret-assignment(low) 都会命中同一个值
  const findings = engine().analyze(`appSecret:"${key}"`, { literals: false }).findings.filter((f) => f.category === 'secret');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].confidence, 'medium');
  assert.equal(findings[0].ruleId, 'appsecret-context');
  assert.equal(findings[0].count, 2);
});
