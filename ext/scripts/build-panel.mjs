// 构建插件面板：worker 打包为字符串内联 → app 打包 → CSS/JS 全部内联进 iframe/index.html（单文件，规避 IFrame 资源解析限制）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const p = (...s) => path.join(root, ...s);
const minify = !process.argv.includes('--dev');

const common = { bundle: true, format: 'iife', write: false, minify, target: 'es2020', platform: 'browser', legalComments: 'none', charset: 'utf8' };
const worker = await esbuild.build({ ...common, entryPoints: [p('src/panel/worker.ts')] });
const workerSrc = worker.outputFiles[0].text;
const app = await esbuild.build({ ...common, entryPoints: [p('src/panel/app.ts')], define: { __WORKER_SRC__: JSON.stringify(workerSrc) } });
const js = app.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const css = fs.readFileSync(p('src/panel/style.css'), 'utf8');
const html = fs.readFileSync(p('src/panel/template.html'), 'utf8')
	.replace('/*__CSS__*/', () => css)
	.replace('/*__JS__*/', () => js);
fs.mkdirSync(p('iframe'), { recursive: true });
fs.writeFileSync(p('iframe/index.html'), html);
console.log(`iframe/index.html ${(html.length / 1024).toFixed(1)} KB（worker ${(workerSrc.length / 1024).toFixed(1)} KB）`);
