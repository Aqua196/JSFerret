import fs from 'node:fs';
import path from 'node:path';

// 让 Chromium 只加载扩展运行时文件。测试产物、开发依赖和浏览器配置留在扩展目录之外。
export function stageExtension(root, workspace) {
  const target = path.join(workspace, 'extension');
  fs.mkdirSync(target);
  fs.copyFileSync(path.join(root, 'manifest.json'), path.join(target, 'manifest.json'));
  const folders = { src: /\.(?:js|css|html)$/, rules: /\.json$/, icons: /\.png$/ };
  for (const [folder, pattern] of Object.entries(folders)) {
    fs.cpSync(path.join(root, folder), path.join(target, folder), {
      recursive: true,
      filter(source) {
        if (path.basename(source).startsWith('.')) return false;
        const entry = fs.lstatSync(source);
        return entry.isDirectory() || (entry.isFile() && pattern.test(source));
      },
    });
  }
  return target;
}
