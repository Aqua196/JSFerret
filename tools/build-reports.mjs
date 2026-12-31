// 将本地报告工具做成可直接用 file:// 打开的单文件。扩展自身仍使用原生 ES 模块。
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const views = { redact: '报告脱敏', compare: '摘要对比', trends: '摘要趋势' };

async function source(file) {
  return (await readFile(join(root, file), 'utf8')).replaceAll('\r\n', '\n');
}

async function bundle(entry, format) {
  const result = await build({
    absWorkingDir: root, entryPoints: [entry], format, bundle: true, write: false,
    target: 'es2022', charset: 'utf8', legalComments: 'none',
  });
  const script = result.outputFiles[0].text;
  if (/<\/script/i.test(script)) throw new Error('脚本包含 HTML 结束标签');
  return script;
}

function hash(text) {
  return `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
}

async function template(name) {
  const path = `src/${name}/${name}`;
  const [html, css] = await Promise.all([source(path + '.html'), source(path + '.css')]);
  const main = html.match(/<main\b[^>]*>[\s\S]*?<\/main>/g);
  if (main?.length !== 1 || /<script\b/i.test(main[0]) || /<\/style/i.test(css)) {
    throw new Error(`${name} 需要一个独立的 main 元素和样式表`);
  }
  return {
    markup: `<template id="${name}"><style>${css}</style>${main[0]}</template>`,
    styleHash: hash(css),
  };
}

export async function buildReports(directory) {
  const [pages, app, worker, base, reports, layout, icon] = await Promise.all([
    Promise.all(Object.keys(views).map(template)),
    bundle('tools/reports/offline.js', 'esm'),
    bundle('src/redact/worker.js', 'iife'),
    source('src/shared/base.css'),
    source('src/shared/reports.css'),
    source('tools/reports/offline.css'),
    readFile(join(root, 'icons/icon48.png'), 'base64'),
  ]);
  const style = [base, reports, layout].join('\n');
  const policy = [
    "default-src 'none'", "connect-src 'none'", "base-uri 'none'", "form-action 'none'",
    "img-src data:", "worker-src blob:", 'script-src ' + hash(app),
    'style-src ' + [hash(style), ...pages.map((page) => page.styleHash)].join(' '),
  ].join('; ');
  const links = Object.entries(views).map(([name, label]) =>
    `<a data-view="${name}" href="#view=${name}">${label}</a>`);
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <meta http-equiv="Content-Security-Policy" content="${policy}">
  <title>JSFerret 离线报告</title>
  <link rel="icon" href="data:image/png;base64,${icon}">
  <style>${style}</style>
</head>
<body>
  <header>
    <img src="data:image/png;base64,${icon}" width="32" height="32" alt="">
    <h1 tabindex="-1">JSFerret 离线报告</h1>
    <nav aria-label="离线报告工具">${links.join('')}</nav>
  </header>
  <div id="example-note" hidden>
    <strong>示例数据</strong>
    <span id="example-tip"></span>
    <button id="reset-example" type="button" hidden>重置示例</button>
    <button id="exit-example" type="button">退出示例</button>
  </div>
  <p id="loading" role="status">请使用支持 JavaScript 的浏览器打开此文件。</p>
  <button id="try-example" type="button" hidden>试用示例数据</button>
  ${pages.map((page) => page.markup).join('\n  ')}
  <script type="application/octet-stream" id="offline-worker">${worker}</script>
  <script type="module">${app}</script>
</body>
</html>
`;
  const output = join(directory, 'JSFerret-Reports.html');
  await mkdir(directory, { recursive: true });
  const temp = output + '.' + randomUUID();
  try {
    await writeFile(temp, html, { flag: 'wx' });
    await rename(temp, output);
  } finally {
    await rm(temp, { force: true });
  }
  return output;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(await buildReports(join(root, 'dist')));
}
