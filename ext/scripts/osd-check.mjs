// 画布叠加显示（OSD）回归检查：打包 src/osd/check-entry.ts，在无头 Edge / Chrome 里跑真实的控制器与控制条 + 模拟宿主，
// 拖动一项用 Chrome 调试协议发真实鼠标事件。用法：node ext/scripts/osd-check.mjs（需要先 npm run build:panel 生成 worker）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-osdcheck-'));
if (!fs.existsSync(path.join(root, 'src/generated/worker-src.ts'))) {
	console.error('缺少 src/generated/worker-src.ts，请先运行 npm run build:panel');
	process.exit(2);
}
await esbuild.build({ entryPoints: [path.join(root, 'src/osd/check-entry.ts')], bundle: true, format: 'iife', target: 'es2020', platform: 'browser', outfile: path.join(work, 'check.js'), sourcemap: 'inline', logLevel: 'error', charset: 'utf8' });
// 宿主页面：仿嘉立创EDA 的全局样式（按钮最少 72 px 宽、复选框透明、浅色滚动条），检验控制条的样式隔离
fs.writeFileSync(path.join(work, 'index.html'), `<!doctype html><html><head><meta charset="utf-8"><style>
button{min-width:72px;height:28px;padding:0 15px}input[type=checkbox]{opacity:0}
::-webkit-scrollbar{width:10px;height:10px}::-webkit-scrollbar-thumb{background:#c8c8c8}::-webkit-scrollbar-track{background:#f0f0f0}
html,body{margin:0;height:100%;font-family:Arial;font-size:14px;background:#2b2b2b;color:#eee}#topbar{height:40px;background:#333}
.tabbar-panel{position:absolute;left:0;top:40px;right:0;bottom:0}iframe{width:100%;height:100%;border:0;display:block}
</style></head><body><div id="topbar"></div><script src="check.js"></script></body></html>`);
fs.writeFileSync(path.join(work, 'frame-pcb.html'), `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#0a0aa0}#canvas{display:block;width:100%;height:100%}</style></head>
<body><canvas id="canvas"></canvas><script>window.__moves=0;document.addEventListener('mousemove',()=>{window.__moves++})</script></body></html>`);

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
const W = 1400;
const H = 900;
const port = 9300 + Math.floor(Math.random() * 500);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-osdcheck-profile-'));
const proc = spawn(exe, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--allow-file-access-from-files', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, `--window-size=${W},${H}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanup = () => {
	try {
		proc.kill();
	}
	catch { /* ignore */ }
};

let failed = 0;
try {
	let target;
	for (let k = 0; k < 100 && !target; k++) {
		await sleep(150);
		try {
			target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page');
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
		else if (m.method === 'Runtime.exceptionThrown') logs.push(`[exception] ${m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text}`);
	};
	const send = (method, params = {}) => new Promise((res) => {
		const id = ++seq;
		waiters.set(id, res);
		ws.send(JSON.stringify({ id, method, params }));
	});
	const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.result?.value;
	const mouse = (type, x, y, buttons = 0) => send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1 });
	await send('Page.enable');
	await send('Runtime.enable');
	await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
	await send('Page.navigate', { url: pathToFileURL(path.join(work, 'index.html')).href });
	const t0 = Date.now();
	while (Date.now() - t0 < 240000 && (await evaluate('window.__phase')) !== 'drag') await sleep(300);
	const results = (await evaluate('JSON.stringify(window.__results ?? [])')) ?? '[]';
	const list = JSON.parse(results);
	if (!list.length) list.push({ name: '检查脚本没有跑完（超时）', ok: false, detail: '' });

	// --shot <前缀>：截控制条的三个视图（主视图 / 体检 / 设置），检查外观
	const shotAt = process.argv.indexOf('--shot');
	if (shotAt > 0 && process.argv[shotAt + 1]) {
		const prefix = process.argv[shotAt + 1];
		await evaluate('window.__s0 = Object.assign({}, __hud.state)');
		const shots = [
			['empty', "__hud.toggle('board', false);__hud.update(Object.assign({}, __s0, { net: '', analysis: null, message: '', scan: Object.assign({}, __s0.scan, { rows: null, busy: false }) }))"],
			['precheck', "__hud.update(Object.assign({}, __s0, { net: '', analysis: null, precheck: { title: '先铺地铜', body: '回流要走在信号线相邻那层的大面积铜皮上（一般是 GND）。这块板还没有铺铜，所以每条网络都算不出回流。', how: '在顶层和底层（4 层板通常是内层）各铺一块 GND 铜皮并填充，再点下面的按钮。' } }))"],
			['main', "__hud.update(Object.assign({}, __s0, { notice: '画布叠加暂时连不上编辑器画布，正在自动重试', boardWarn: '使用预设层叠 JLC04161H-7628（近似值）' }))"],
			['board', "__hud.update(Object.assign({}, __s0, { scan: Object.assign({}, __s0.scan, { busy: false, done: 75, rows: window.__rows ?? __s0.scan.rows }) }));__hud.toggle('board', true)"],
			['settings', "__hud.update(__s0);__hud.toggle('settings', true)"],
		];
		for (const [name, js] of shots) {
			await evaluate(js);
			await sleep(200);
			const shot = await send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 40, width: 460, height: 860, scale: 1 } });
			fs.writeFileSync(`${prefix}-${name}.png`, Buffer.from(shot.result.data, 'base64'));
		}
		await evaluate("__hud.toggle('board', true)");
	}

	// 13 拖动：按住标题栏拖过 PCB 画布 iframe，再拖到视口外；松手后移动鼠标不应再带着走
	try {
		const head = await evaluate('JSON.stringify(window.__hudHead())');
		if (!head) throw new Error('取不到控制条标题栏的位置');
		const [hx, hy] = JSON.parse(head);
		const rect = async () => JSON.parse(await evaluate('JSON.stringify(window.__hudRect())'));
		const before = await rect();
		await mouse('mouseMoved', hx, hy);
		await mouse('mousePressed', hx, hy, 1);
		for (let k = 1; k <= 10; k++) await mouse('mouseMoved', hx + 30 * k, hy + 25 * k, 1);
		await sleep(50);
		const mid = await rect();
		await mouse('mouseMoved', -2000, -2000, 1);
		await sleep(50);
		const outside = await rect();
		await mouse('mouseReleased', -2000, -2000, 0);
		await mouse('mouseMoved', 900, 600);
		await mouse('mouseMoved', 1000, 700);
		await sleep(50);
		const after = await rect();
		const saved = await evaluate(`localStorage.getItem('returnscope.hudPos')`);
		const followed = Math.abs(mid[0] - before[0] - 300) < 2 && Math.abs(mid[1] - before[1] - 250) < 2;
		const clamped = outside[0] + outside[2] >= 80 - 1 && outside[1] >= 0 && outside[0] <= outside[4] - 80;
		const released = after[0] === outside[0] && after[1] === outside[1];
		list.push({ name: '拖动：跨过画布 iframe 跟手、拖出视口会被拦住、松手即停、位置记住', ok: followed && clamped && released && !!saved, detail: JSON.stringify({ before: before.slice(0, 2), mid: mid.slice(0, 2), outside: outside.slice(0, 2), after: after.slice(0, 2), saved }) });
	}
	catch (e) {
		list.push({ name: '拖动：跨过画布 iframe 跟手、拖出视口会被拦住、松手即停、位置记住', ok: false, detail: String(e?.message ?? e) });
	}

	if (shotAt > 0 && process.argv[shotAt + 1]) {
		await evaluate('window.__showcase()');
		const shot = await send('Page.captureScreenshot', { format: 'png' });
		fs.writeFileSync(`${process.argv[shotAt + 1]}-canvas.png`, Buffer.from(shot.result.data, 'base64'));
	}

	for (const r of list) {
		console.log(`${r.ok ? '✔' : '✖'} ${r.name}`);
		if (!r.ok || process.argv.includes('-v')) console.log(`    ${r.detail}`);
		if (!r.ok) failed++;
	}
	for (const l of logs) console.log(l);
	console.log(`\nOSD 回归检查：${list.length - failed} 项通过，${failed} 项失败`);
	ws.close();
}
catch (e) {
	console.error(e);
	failed++;
}
cleanup();
await sleep(300);
for (const d of [profile, work]) {
	try {
		fs.rmSync(d, { recursive: true, force: true });
	}
	catch { /* ignore */ }
}
process.exit(failed ? 1 : 0);
