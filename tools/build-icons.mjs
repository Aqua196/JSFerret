// 从 icons/icon.svg 生成各尺寸 PNG。
// 需要本机已安装 Playwright（不是项目依赖）：npm i -g playwright 或在任意目录 npx playwright。
// 生成的 PNG 已提交到仓库，平时不需要运行这个脚本，只有修改图标时才需要。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  console.error('需要 Playwright：npm i -g playwright');
  process.exit(1);
}

const svg = fs.readFileSync(path.join(root, 'icons/icon.svg'), 'utf8');
const browser = await chromium.launch();
const page = await browser.newPage();
for (const size of [16, 32, 48, 128]) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<html><body style="margin:0;background:transparent">${svg.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body></html>`);
  await page.screenshot({ path: path.join(root, `icons/icon${size}.png`), omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
  console.log(`icons/icon${size}.png`);
}
await browser.close();
