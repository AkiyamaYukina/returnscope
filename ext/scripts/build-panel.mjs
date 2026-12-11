// 构建步骤：
//  1) worker 打包成字符串 → src/generated/worker-src.ts（面板与 OSD 都用它创建 Blob Worker）
//  2) 面板 app 打包，CSS/JS 全部内联进 iframe/index.html（单文件，规避 IFrame 资源解析限制）
//  --osd-dev <输出.js>：额外打包 OSD 开发入口（经 easyeda-bridge 注入正在运行的编辑器调试用）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const p = (...s) => path.join(root, ...s);
const args = process.argv.slice(2);
const minify = !args.includes('--dev');

const common = { bundle: true, format: 'iife', write: false, minify, target: 'es2020', platform: 'browser', legalComments: 'none', charset: 'utf8' };
const worker = await esbuild.build({ ...common, entryPoints: [p('src/panel/worker.ts')] });
const workerSrc = worker.outputFiles[0].text;
fs.mkdirSync(p('src/generated'), { recursive: true });
fs.writeFileSync(p('src/generated/worker-src.ts'), `// 由 scripts/build-panel.mjs 生成，请勿手改\nexport const WORKER_SRC: string = ${JSON.stringify(workerSrc)};\n`);

const app = await esbuild.build({ ...common, entryPoints: [p('src/panel/app.ts')] });
const js = app.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const css = fs.readFileSync(p('src/panel/style.css'), 'utf8');
const html = fs.readFileSync(p('src/panel/template.html'), 'utf8')
	.replace('/*__CSS__*/', () => css)
	.replace('/*__JS__*/', () => js);
fs.mkdirSync(p('iframe'), { recursive: true });
fs.writeFileSync(p('iframe/index.html'), html);
console.log(`iframe/index.html ${(html.length / 1024).toFixed(1)} KB（worker ${(workerSrc.length / 1024).toFixed(1)} KB）`);

if (args.includes('--osd-dev')) {
	const out = args[args.indexOf('--osd-dev') + 1];
	const dev = await esbuild.build({ ...common, minify: false, entryPoints: [p('src/osd/dev-entry.ts')] });
	fs.writeFileSync(out, dev.outputFiles[0].text);
	console.log(`OSD 开发包 ${out} ${(dev.outputFiles[0].text.length / 1024).toFixed(1)} KB`);
}
