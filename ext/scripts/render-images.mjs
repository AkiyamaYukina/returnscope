// 用无头 Edge / Chrome 把 images/ 下的矢量源渲染成插件要的位图：
//   images/logo.svg    → images/logo.png（1024×1024，圆角外透明）
//   images/banner.html → images/banner.jpg（1280×540，扩展商店详情页横幅，64:27）
// 用法：node ext/scripts/render-images.mjs            渲染以上两张
//       node ext/scripts/render-images.mjs <页面.html|svg> <输出.png> <宽>x<高>   渲染任意页面（预览用）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const exe = [
	process.env.CHROME_PATH,
	'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
	'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
	'C:/Program Files/Google/Chrome/Application/chrome.exe',
	'/usr/bin/google-chrome',
	'/usr/bin/chromium',
	'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean).find((p) => fs.existsSync(p));
if (!exe) {
	console.error('找不到 Chromium 内核浏览器，请设置 CHROME_PATH');
	process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = 9300 + Math.floor(Math.random() * 500);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-render-'));
const proc = spawn(exe, ['--headless=new', '--disable-gpu', '--no-first-run', '--allow-file-access-from-files', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
let target;
for (let k = 0; k < 100 && !target; k++) {
	await sleep(150);
	try {
		target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page');
	}
	catch { /* 还没起来 */ }
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res) => (ws.onopen = res));
let seq = 0;
const waiters = new Map();
ws.onmessage = (ev) => {
	const m = JSON.parse(ev.data);
	if (m.id && waiters.has(m.id)) {
		waiters.get(m.id)(m);
		waiters.delete(m.id);
	}
};
const send = (method, params = {}) => new Promise((res) => {
	const id = ++seq;
	waiters.set(id, res);
	ws.send(JSON.stringify({ id, method, params }));
});
await send('Page.enable');

async function render(src, out, w, h, transparent) {
	await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
	await send('Emulation.setDefaultBackgroundColorOverride', transparent ? { color: { r: 0, g: 0, b: 0, a: 0 } } : {});
	await send('Page.navigate', { url: pathToFileURL(src).href });
	await sleep(900);
	const jpg = /\.jpe?g$/i.test(out);
	const shot = await send('Page.captureScreenshot', { format: jpg ? 'jpeg' : 'png', quality: jpg ? 92 : undefined, clip: { x: 0, y: 0, width: w, height: h, scale: 1 } });
	fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
	console.log(`${path.relative(process.cwd(), out)}  ${w}×${h}  ${(fs.statSync(out).size / 1024).toFixed(0)} KB`);
}

const [src, out, size] = process.argv.slice(2);
if (src && out && size) {
	const [w, h] = size.split('x').map(Number);
	await render(path.resolve(src), path.resolve(out), w, h, /\.png$/i.test(out));
}
else {
	await render(path.join(root, 'images/logo.svg'), path.join(root, 'images/logo.png'), 1024, 1024, true);
	await render(path.join(root, 'images/banner.html'), path.join(root, 'images/banner.jpg'), 1280, 540, false);
}
ws.close();
proc.kill();
await sleep(300);
try {
	fs.rmSync(profile, { recursive: true, force: true });
}
catch { /* ignore */ }
process.exit(0);
