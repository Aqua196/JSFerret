// 测试用的假密钥生成器。
//
// 为什么不直接在测试里写死密钥字面量：
//   1. GitHub 推送保护 / 各种密钥扫描器会把"长得像真密钥"的字符串当成泄露，阻止推送或产生告警；
//   2. 避免误导别人以为仓库里有真实凭据。
// 所以这里用"前缀拼接 + 确定性伪随机"在运行时生成，仓库里不存在完整的密钥字符串。
// 这些值全部是随机构造的，不对应任何真实账号。

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const UPPER_NUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const HEX = '0123456789abcdef';
const B64 = ALNUM + '+/';
const B64URL = ALNUM + '-_';

/** 确定性伪随机串（线性同余），同一个 seed 总是得到同一个值，便于断言。 */
export function rand(len, alphabet = ALNUM, seed = 1) {
  let x = (seed * 2654435761) >>> 0 || 1;
  let out = '';
  for (let i = 0; i < len; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    out += alphabet[(x >>> 8) % alphabet.length];
  }
  return out;
}

const join = (...parts) => parts.join('');

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function uuid(seed) {
  const h = rand(32, HEX, seed);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export const FAKE = {
  aliyunAkId: () => join('LT', 'AI', rand(16, ALNUM, 11)),
  aliyunSecret: () => rand(30, ALNUM, 12),
  tencentSecretId: () => join('AK', 'ID', rand(32, ALNUM, 13)),
  tencentSecretKey: () => rand(32, ALNUM, 14),
  huaweiAk: () => rand(20, UPPER_NUM, 15),
  huaweiSk: () => rand(40, ALNUM, 16),
  baiduAk: () => rand(32, HEX, 17),
  baiduMapAk: () => rand(26, ALNUM, 18),
  amapKey: () => rand(32, HEX, 19),
  jdcloudAk: () => join('JD', 'C_', rand(28, UPPER_NUM, 20)),
  volcAk: () => join('AK', 'LT', rand(40, ALNUM, 21)),
  qiniuKey: () => rand(40, ALNUM + '-_', 22),
  ucloudKey: () => rand(40, ALNUM, 23),
  awsAkId: () => join('AK', 'IA', rand(16, UPPER_NUM, 24)),
  googleKey: () => join('AI', 'za', rand(35, ALNUM, 25)),
  githubToken: () => join('gh', 'p_', rand(36, ALNUM, 26)),
  gitlabToken: () => join('gl', 'pat-', rand(20, ALNUM, 27)),
  slackToken: () => join('xo', 'xb-', rand(12, '0123456789', 28), '-', rand(24, ALNUM, 29)),
  slackWebhook: () => join('https://hooks.', 'slack.com/services/T', rand(8, UPPER_NUM, 30), '/B', rand(8, UPPER_NUM, 31), '/', rand(24, ALNUM, 32)),
  dingtalkWebhook: () => join('https://oapi.', 'dingtalk.com/robot/send?access_token=', rand(64, HEX, 33)),
  wecomWebhook: () => join('https://qyapi.', 'weixin.qq.com/cgi-bin/webhook/send?key=', uuid(34)),
  feishuWebhook: () => join('https://open.', 'feishu.cn/open-apis/bot/v2/hook/', uuid(35)),
  wechatAppId: () => join('w', 'x', rand(16, HEX, 36)),
  appSecret: () => rand(32, HEX, 37),
  wecomCorpId: () => join('w', 'w', rand(16, HEX, 38)),
  wecomCorpSecret: () => rand(43, ALNUM + '-_', 39),
  jwt: (payload = { sub: '10086', role: 'admin', exp: 1893456000 }) =>
    join(b64url({ alg: 'HS256', typ: 'JWT' }), '.', b64url(payload), '.', rand(43, B64URL, 40)),
  bearer: () => rand(40, ALNUM, 41),
  basicAuth: () => Buffer.from('admin:P@ssw0rd!2024').toString('base64'),
  privateKey: () => join('-----BEGIN ', 'RSA PRIVATE', ' KEY-----\\n', rand(64, B64, 42), '\\n', rand(64, B64, 43), '\\n-----END ', 'RSA PRIVATE', ' KEY-----'),
  stripeKey: () => join('sk', '_live_', rand(24, ALNUM, 44)),
  npmToken: () => join('np', 'm_', rand(36, ALNUM, 45)),
  openaiKey: () => join('sk-', 'proj-', rand(20, ALNUM, 46), 'T3Blbk', 'FJ', rand(20, ALNUM, 47)),
  anthropicKey: () => join('sk-', 'ant-', 'api03-', rand(95, ALNUM, 48)),
  azureConn: () => join('DefaultEndpointsProtocol=https;AccountName=jsfdemo;Account', 'Key=', rand(86, B64, 49), '=='),
  genericApiKey: () => rand(32, ALNUM, 50),
  password: () => join('Adm1n', '@', '2024x'),
};

export { ALNUM, UPPER_NUM, HEX, B64 };
