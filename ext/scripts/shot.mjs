// 面板冒烟测试 / 截图：用 Chrome 调试协议驱动无头浏览器，等分析真正完成后截图，并收集控制台报错。
// 用法：node ext/scripts/shot.mjs <输出.png> "<查询串>" [--eval "<页面内执行的表达式>"]
// 浏览器路径可用环境变量 CHROME_PATH 指定（默认找 Edge / Chrome）。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const [out, query = '', ...rest] = process.argv.slice(2);
if (!out) {
	console.error('用法：node ext/scripts/shot.mjs <输出.png> "<查询串>" [--eval "<表达式>"] [--size 1280x760]');
	process.exit(2);
}
const opt = (name, def) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : def);
const evalExpr = opt('--eval', '');
const [W, H] = opt('--size', '1280x760').split('x').map(Number);
const timeoutMs = Number(opt('--timeout', '90000'));

const candidates = [
	process.env.CHROME_PATH,
	'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
	'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
	'C:/Program Files/Google/Chrome/Application/chrome.exe',
	'/usr/bin/google-chrome',
	'/usr/bin/chromium-browser',
	'/usr/bin/chromium',
	'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);
const exe = candidates.find((p) => fs.existsSync(p));
if (!exe) {
	console.error('找不到 Chromium 内核浏览器，请设置 CHROME_PATH');
	process.exit(2);
}
const port = 9300 + Math.floor(Math.random() * 500);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-shot-'));
const proc = spawn(exe, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, `--window-size=${W},${H}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanup = () => {
	try {
		proc.kill();
	}
	catch { /* ignore */ }
};

try {
	let target;
	for (let k = 0; k < 100 && !target; k++) {
		await sleep(150);
		try {
			const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
			target = list.find((t) => t.type === 'page');
		}
		catch { /* 浏览器还没起来 */ }
	}
	if (!target) throw new Error('无法连接浏览器调试端口');
	const ws = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((res, rej) => {
		ws.onopen = res;
		ws.onerror = rej;
	});
	let seq = 0;
	const waiters = new Map();
	const logs = [];
	ws.onmessage = (ev) => {
		const m = JSON.parse(ev.data);
		if (m.id && waiters.has(m.id)) {
			waiters.get(m.id)(m);
			waiters.delete(m.id);
		}
		else if (m.method === 'Runtime.consoleAPICalled') logs.push(`[console.${m.params.type}] ${m.params.args.map((a) => a.value ?? a.description ?? '').join(' ')}`);
		else if (m.method === 'Runtime.exceptionThrown') logs.push(`[exception] ${m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text}`);
		else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') logs.push(`[log.error] ${m.params.entry.text}`);
	};
	const send = (method, params = {}) => new Promise((res) => {
		const id = ++seq;
		waiters.set(id, res);
		ws.send(JSON.stringify({ id, method, params }));
	});
	const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.result?.value;
	await send('Page.enable');
	await send('Runtime.enable');
	await send('Log.enable');
	await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
	const url = `${pathToFileURL(path.join(root, 'iframe/index.html')).href}${query ? `?${query}` : ''}`;
	await send('Page.navigate', { url });
	const t0 = Date.now();
	let ready = false;
	while (Date.now() - t0 < timeoutMs) {
		await sleep(200);
		ready = await evaluate(`window.__rsReady === true && document.querySelector('#busy')?.classList.contains('hidden') === true`);
		if (ready) break;
	}
	if (ready && evalExpr) {
		const v = await evaluate(evalExpr);
		if (v !== undefined) console.log(`eval → ${typeof v === 'string' ? v : JSON.stringify(v)}`);
		await sleep(400);
		const t1 = Date.now();
		while (Date.now() - t1 < timeoutMs && !(await evaluate(`document.querySelector('#busy')?.classList.contains('hidden') === true`))) await sleep(200);
	}
	await sleep(350);
	const status = await evaluate(`document.querySelector('#status')?.textContent ?? ''`);
	const shot = await send('Page.captureScreenshot', { format: 'png' });
	fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
	fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
	console.log(`${ready ? '就绪' : '超时'} ${((Date.now() - t0) / 1000).toFixed(1)} s | ${status}`);
	for (const l of logs) console.log(l);
	ws.close();
	cleanup();
	process.exit(ready && !logs.some((l) => l.startsWith('[exception]')) ? 0 : 1);
}
catch (e) {
	console.error(e);
	cleanup();
	process.exit(1);
}
