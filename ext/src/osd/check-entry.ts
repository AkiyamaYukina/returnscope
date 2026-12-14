/**
 * 画布叠加显示（OSD）的回归检查：在无头浏览器里跑真实的控制器与控制条 + 模拟宿主（mock-eda）+ 模拟 PCB 页面的内部坐标服务。
 * 由 scripts/osd-check.mjs 打包运行；逐条复现 2026-12-12 界面审查发现的问题，确认已修好。不进入发布包。
 */
import { Osd } from './osd.ts';
import { Hud, type HudCallbacks, type HudState } from './hud.ts';
import { SCENE_MM } from './view.ts';
import { makeMockEda } from '../panel/mock-eda.ts';
import type { ScanRow } from '../panel/engine-core.ts';
import { demoBoard } from '../../../core/src/demo.ts';
import { analyzeNet } from '../../../core/src/analyze.ts';

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const W = window as Any;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => boolean, ms = 20000): Promise<boolean> => {
	const t0 = Date.now();
	while (Date.now() - t0 < ms) {
		if (f()) return true;
		await sleep(50);
	}
	return f();
};

interface Result { name: string; ok: boolean; detail: string }
const results: Result[] = [];
function check(name: string, ok: boolean, detail: unknown): void {
	results.push({ name, ok, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
}

/** 编辑器 PCB 页面里的内部坐标服务（场景单位 10 mil → 画布像素，20 px/mm） */
function installBus(f: HTMLIFrameElement): void {
	(f.contentWindow as Any).MSG_BUS_PCB = { messageBus: { rpcCall: (_t: string, a: { x: number; y: number }) => Promise.resolve({ message: { x: a.x * SCENE_MM * 20 + 40, y: -a.y * SCENE_MM * 20 + 700 } }) } };
}

function pcbFrame(): HTMLIFrameElement | null {
	return document.querySelector('iframe[src*="entry=pcb"]');
}

async function newPcbPage(withBus = true): Promise<HTMLIFrameElement> {
	document.querySelectorAll('.tabbar-panel').forEach((e) => e.remove());
	const panel = document.createElement('div');
	panel.className = 'tabbar-panel';
	const f = document.createElement('iframe');
	f.src = `frame-pcb.html?entry=pcb&n=${Math.random()}`;
	panel.appendChild(f);
	document.body.appendChild(panel);
	await new Promise((r) => (f.onload = r));
	if (withBus) installBus(f);
	return f;
}

/** 模拟宿主：mock-eda 再补上事件、文档、图层等接口 */
function host(opts: { stackupFails?: boolean; noPour?: boolean; unfilled?: boolean } = {}): Any {
	const board = demoBoard();
	if (opts.noPour) board.areas = [];
	const m = makeMockEda(board) as Any;
	if (opts.unfilled) {
		const pours = m.eda.pcb_PrimitivePour.getAll;
		m.eda.pcb_PrimitivePour.getAll = async () => (await pours()).map((p: Any) => ({ ...p, getCopperRegion: async () => ({ getState_PourFills: () => [] }) }));
	}
	const eda = m.eda;
	const listeners = new Map<string, unknown>();
	const ev = {
		isEventListenerAlreadyExist: (id: string) => listeners.has(id),
		removeEventListener: (id: string) => listeners.delete(id),
		addMouseEventListener: (id: string, _t: string, fn: unknown) => listeners.set(id, fn),
		addPrimitiveEventListener: (id: string, _t: string, fn: unknown) => listeners.set(id, fn),
		addEditorTabEventListener: (id: string, _t: string, fn: unknown) => listeners.set(id, fn),
	};
	eda.pcb_Event = ev;
	eda.dmt_Event = ev;
	m.doc = { documentType: 3, uuid: 'doc1', tabId: 't1' };
	eda.dmt_SelectControl = { getCurrentDocumentInfo: async () => m.doc };
	eda.pcb_Layer.selectLayer = async () => true;
	eda.pcb_Layer.modifyLayer = async () => true;
	if (opts.stackupFails) eda.pcb_Layer.getStackup = async () => { throw new Error('BETA 接口不可用'); };
	eda.pcb_PrimitiveObject = { getAllPrimitiveId: async () => [], create: async () => { throw new Error('模拟：不建图片'); }, get: async () => null, delete: async () => true };
	eda.pcb_PrimitiveFill.getAllPrimitiveId = async () => [];
	eda.pcb_PrimitiveFill.delete = async () => true;
	(globalThis as Any).eda = eda;
	m.listeners = listeners;
	return m;
}

const huds = (): number => document.querySelectorAll('#returnscope-hud').length;
const overlays = (): number => pcbFrame()?.contentDocument?.querySelectorAll('#returnscope-overlay').length ?? 0;
/** 500 ms 内 PCB 页面里 requestAnimationFrame 被调用的次数（叠加层的动画循环） */
async function rafPer500ms(): Promise<number> {
	const fw = pcbFrame()?.contentWindow as Any;
	if (!fw) return 0;
	let n = 0;
	const orig = fw.requestAnimationFrame;
	fw.requestAnimationFrame = (cb: FrameRequestCallback) => {
		n++;
		return orig.call(fw, cb);
	};
	await sleep(500);
	fw.requestAnimationFrame = orig;
	return n;
}
const hudOf = (osd: Osd): Any => (osd as Any).hud;
const shadowQ = (sel: string): HTMLElement | null => (document.querySelector('#returnscope-hud') as HTMLElement | null)?.shadowRoot?.querySelector(sel) ?? null;

async function cleanup(osd: Osd | null): Promise<void> {
	try {
		await osd?.disable();
	}
	catch { /* ignore */ }
	document.querySelectorAll('#returnscope-hud').forEach((e) => e.remove());
}

async function main(): Promise<void> {
	await newPcbPage();
	try {
		localStorage.removeItem('returnscope.hudPos');
	}
	catch { /* ignore */ }

	// 1 连点开关：两次 = 开了又关，不留控制条、定时器和动画循环；三次 = 开着，只有一个控制条和一个叠加层
	{
		const m = host();
		m.select('CLK');
		const osd = new Osd();
		await Promise.all([osd.toggle(), osd.toggle()]);
		await sleep(200);
		const twice = { enabled: osd.enabled, huds: huds(), overlays: overlays(), timers: (osd as Any).timers.length, raf: await rafPer500ms() };
		check('连点两次开关：开了又关，干净收尾', !twice.enabled && twice.huds === 0 && twice.overlays === 0 && twice.timers === 0 && twice.raf === 0, twice);
		await Promise.all([osd.toggle(), osd.toggle(), osd.toggle()]);
		await until(() => osd.state.analysis?.net === 'CLK');
		const thrice = { enabled: osd.enabled, huds: huds(), overlays: overlays(), net: osd.state.analysis?.net };
		check('连点三次开关：开着，只有一个控制条和一个叠加层', thrice.enabled && thrice.huds === 1 && thrice.overlays === 1 && thrice.net === 'CLK', thrice);
		await cleanup(osd);
	}

	// 2 关掉再开：重新读板、重新计算，不沿用上一次会话的分析结果
	{
		const m = host();
		m.select('CLK');
		const osd = new Osd();
		await osd.enable();
		await until(() => osd.state.analysis?.net === 'CLK');
		const a1 = osd.state.analysis;
		await osd.disable();
		await osd.enable();
		await until(() => !!osd.state.analysis && osd.state.analysis !== a1);
		const r = { recomputed: !!osd.state.analysis && osd.state.analysis !== a1, net: osd.state.analysis?.net, huds: huds() };
		check('关掉再开：重新计算', r.recomputed && r.net === 'CLK' && r.huds === 1, r);

		// 3 从体检列表点开另一条网络：画布上仍选着 CLK，轮询不能把它抢回去；画布选中真的变了才跟着变
		await (osd as Any).pickNet('DATA');
		await sleep(2600);
		const afterPoll = osd.state.net;
		m.select('MOSI');
		await until(() => osd.state.net === 'MOSI', 5000);
		check('体检里点开的网络不被轮询抢回；画布改选后跟随', afterPoll === 'DATA' && osd.state.net === 'MOSI', { afterPoll, afterCanvasSelect: osd.state.net });
		await cleanup(osd);
	}

	// 4 读板警告常驻：网络分析完成后还看得到
	{
		const m = host({ stackupFails: true });
		m.select('CLK');
		const osd = new Osd();
		await osd.enable();
		await until(() => !!osd.state.analysis);
		await sleep(300);
		const warn = shadowQ('[data-k="warn"]');
		const r = { boardWarn: osd.state.boardWarn, shown: !!warn && !warn.hidden && !!warn.textContent };
		check('读板警告在分析完成后仍显示', !!r.boardWarn && r.shown, r);
		await cleanup(osd);
	}

	// 5 全板体检：可以停；改板时中止并标为过时，读板不用等整板算完
	{
		const m = host();
		const osd = new Osd();
		await osd.enable();
		const total = (osd as Any).nets.length;
		void osd.checkBoard();
		await until(() => osd.state.scan.done >= 1, 15000);
		hudOf(osd).cb.onScanStop();
		await sleep(100);
		const n1 = osd.state.scan.rows?.length ?? 0;
		await sleep(1500);
		const stop = { busy: osd.state.scan.busy, rows: n1, rowsLater: osd.state.scan.rows?.length, total };
		check('体检可以停下，已算完的保留', !stop.busy && stop.rows >= 1 && stop.rows < total && stop.rowsLater === stop.rows, stop);

		void osd.checkBoard();
		await until(() => osd.state.scan.done >= 1, 15000);
		await m.eda.pcb_PrimitiveVia.create('GND', 600, 600, 12, 24);
		const t0 = performance.now();
		await osd.reload(true);
		const waited = Math.round(performance.now() - t0);
		await sleep(1500);
		const r = { waitedMs: waited, busy: osd.state.scan.busy, stale: osd.state.scan.stale, rows: osd.state.scan.rows?.length, total };
		check('改板时体检中止并标为过时，读板不等整板算完', !r.busy && r.stale && (r.rows ?? 0) < total && r.waitedMs < 3000, r);
		await cleanup(osd);
	}

	// 6 修复建议进行中换频率：旧请求结束时不能把新请求的"正在找"清掉，结果以最新请求为准
	{
		const m = host();
		m.select('DATA');
		const osd = new Osd();
		await osd.enable();
		await until(() => osd.state.analysis?.net === 'DATA');
		const p1 = osd.suggestFixes();
		await sleep(20);
		hudOf(osd).cb.onFreq(5);
		const p2 = osd.suggestFixes();
		await sleep(20);
		const busySecond = osd.state.fix.busy;
		await p1;
		const busyAfterFirst = osd.state.fix.busy;
		await p2;
		const r = { busySecond, busyAfterFirst, busyEnd: osd.state.fix.busy, report: !!osd.state.fix.report, freqOfReport: osd.state.fix.report?.analysis.freq };
		check('修复建议：旧请求不清新请求的状态', r.busySecond && r.busyAfterFirst && !r.busyEnd && r.report && r.freqOfReport === 1e7, r);
		await cleanup(osd);
	}

	// 7 切换显示方式失败：回到原来的方式并提示，之后照常能关
	{
		const m = host();
		m.select('CLK');
		const osd = new Osd();
		await osd.enable();
		await until(() => !!osd.state.analysis);
		m.eda.pcb_Layer.selectLayer = async () => { throw new Error('not a PCB document'); };
		await osd.setMode('color');
		const back = { mode: osd.state.mode, notice: osd.state.notice, overlays: overlays() };
		m.eda.pcb_Layer.selectLayer = async () => true;
		await osd.disable();
		const r = { ...back, enabledAfterClose: osd.enabled, imageActive: (osd.image as Any).active, huds: huds() };
		check('切换失败回到原方式，之后照常能关', r.mode === 'overlay' && /失败/.test(r.notice) && r.overlays === 1 && !r.enabledAfterClose && !r.imageActive && r.huds === 0, r);
		await cleanup(osd);
	}

	// 8 PCB 页面被重建（关文档再开）：控制条与叠加层自动恢复
	{
		const m = host();
		m.select('CLK');
		const osd = new Osd();
		await osd.enable();
		await until(() => !!osd.state.analysis);
		document.querySelectorAll('.tabbar-panel').forEach((e) => e.remove());
		await sleep(1500);
		const closed = { hudConnected: hudOf(osd).el.isConnected, overlayAlive: !!(osd as Any).overlay?.alive };
		await sleep(800);
		const f = await newPcbPage(false);
		await sleep(400);
		installBus(f);
		const ok = await until(() => !!(osd as Any).overlay?.alive && hudOf(osd).el.parentElement?.className === 'tabbar-panel', 12000);
		const r = { closed, reattached: ok, overlays: overlays(), notice: osd.state.notice };
		check('PCB 页面重建后控制条与叠加层自动恢复', closed.hudConnected && !closed.overlayAlive && ok && r.overlays === 1 && !r.notice, r);
		await cleanup(osd);
	}

	// 9 叠加层连不上编辑器：不自己换成会写工程的彩色图；服务恢复后自动挂上
	{
		await newPcbPage(false);
		const m = host();
		m.select('CLK');
		const osd = new Osd();
		await osd.enable();
		await sleep(500);
		const down = { mode: osd.state.mode, notice: osd.state.notice, imageActive: (osd.image as Any).active, overlay: !!(osd as Any).overlay };
		installBus(pcbFrame()!);
		const ok = await until(() => !!(osd as Any).overlay?.alive, 6000);
		check('叠加层不可用时不偷换彩色图，恢复后自动挂上', down.mode === 'overlay' && /叠加/.test(down.notice) && !down.imageActive && !down.overlay && ok && !osd.state.notice, { down, recovered: ok });
		await cleanup(osd);
	}

	// 10 换到另一块 PCB 文档：重新读板，网络与体检从头来
	{
		const m = host();
		m.select('CLK');
		const osd = new Osd();
		await osd.enable();
		await until(() => osd.state.analysis?.net === 'CLK');
		osd.state.scan.rows = [];
		const ver = (osd as Any).version;
		m.doc = { documentType: 3, uuid: 'doc2', tabId: 't2' };
		m.select('DATA');
		const ok = await until(() => osd.state.analysis?.net === 'DATA', 6000);
		const r = { ok, versionBumped: (osd as Any).version > ver, scanRows: osd.state.scan.rows };
		check('换文档后重新读板并跟随新的选中', ok && r.versionBumped && r.scanRows === null, r);
		await cleanup(osd);
	}

	// 14–20 新手引导：空状态卡片、预检卡片、收起、信号类型、修复清单、体检导航、问题卡片
	{
		const m = host();
		const osd = new Osd();
		await osd.enable();
		await sleep(300);
		const emptyShown = !shadowQ('[data-k="empty"]')?.hidden;
		m.select('CLK');
		await until(() => osd.state.analysis?.net === 'CLK', 6000);
		await sleep(100);
		const emptyAfter = !shadowQ('[data-k="empty"]')?.hidden;
		check('没选网络时显示"从这里开始"卡片，选了就收起', emptyShown && !emptyAfter, { emptyShown, emptyAfter });

		const card = shadowQ('[data-k="issues"] .rs-issue');
		const fixText = card?.querySelector('.rs-ifix')?.textContent ?? '';
		check('问题卡片带示意图，改法写出这块板的数字', !!card?.querySelector('figure svg') && /3\.0 mm/.test(fixText), { fig: !!card?.querySelector('figure svg'), fixText });

		const pill = (): string => shadowQ('[data-k="pill"]')?.textContent ?? '';
		const before = pill();
		(shadowQ('[data-k="cls"]') as HTMLElement).click();
		await sleep(50);
		const after = pill();
		const saved = localStorage.getItem('returnscope.classes');
		for (let k = 0; k < 3; k++) (shadowQ('[data-k="cls"]') as HTMLElement).click();
		await sleep(50);
		check('点信号类型标签切换类型：高速改低速后封顶为"一般"，并记住', before === '较差' && after === '一般' && /CLK/.test(saved ?? '') && pill() === '较差' && !/CLK/.test(localStorage.getItem('returnscope.classes') ?? ''), { before, after, saved, back: pill() });

		(shadowQ('[data-k="min"]') as HTMLElement).click();
		const box = shadowQ('.rs-box')!;
		const minState = { cls: box.classList.contains('rs-min'), bodyH: (shadowQ('.rs-body') as HTMLElement).offsetHeight, mini: !shadowQ('[data-k="miniPill"]')?.hidden, saved: localStorage.getItem('returnscope.hudMin') };
		(shadowQ('[data-k="miniPill"]') as HTMLElement).click();
		check('控制条可以收起成一行并记住，点结论标签展开', minState.cls && minState.bodyH === 0 && minState.mini && minState.saved === '1' && !box.classList.contains('rs-min'), minState);

		m.select('DATA');
		await until(() => osd.state.analysis?.net === 'DATA', 6000);
		await osd.suggestFixes();
		const text = (osd as Any).fixListText() as string;
		const copyBtn = shadowQ('[data-k="copyFix"]');
		const prev = shadowQ('[data-k="prevTag"]')?.textContent ?? '';
		check('修复建议：可复制放置清单（补什么、坐标、两脚接什么），预览标明是模拟', !!copyBtn && !copyBtn.hidden && /0402 100nF/.test(text) && /GND \(/.test(text) && /模拟/.test(prev), { prev, text: text.split('\n').slice(0, 3).join(' / ') });

		// 写进工程：模拟宿主没有确认框，按已确认处理
		const wbtn = shadowQ('[data-k="writeFix"]') as HTMLButtonElement | null;
		const wShown = !!wbtn && !wbtn.hidden;
		const dlBefore = osd.state.fix.report?.before;
		wbtn?.click();
		await until(() => /已写入|写入失败/.test(osd.state.message), 8000);
		const wMsg = osd.state.message;
		const dlAfter = osd.state.analysis?.metrics.deltaLnH;
		check('写进工程：放置电容与过孔（一个命令组），重新读板复算，ΔL 下降', wShown && /已写入/.test(wMsg) && (m.groups as string[]).some((g) => g.startsWith('commit')) && dlBefore !== undefined && dlAfter !== undefined && dlAfter < dlBefore - 0.3, { wMsg, groups: m.groups, dlBefore, dlAfter });

		await osd.checkBoard();
		const probs = (hudOf(osd) as Any).problemNets(osd.state) as string[];
		hudOf(osd).toggle('board', true);
		await sleep(50);
		const firstBtns = Array.from(shadowQ('[data-b="first"]')?.querySelectorAll('button') ?? []).map((b) => (b as HTMLElement).textContent);
		const cur = osd.state.net;
		(shadowQ('[data-a="next"]') as HTMLElement).click();
		await until(() => osd.state.net !== cur, 6000);
		check('体检：列出"先改这几条"，可以逐条跳到下一个问题网络', probs.length >= 2 && firstBtns.length >= 1 && osd.state.net !== cur && probs.includes(osd.state.net), { probs, firstBtns, from: cur, to: osd.state.net });
		await cleanup(osd);
	}
	for (const [opt, title] of [[{ noPour: true }, '先铺地铜'], [{ unfilled: true }, '铺铜还没填充']] as const) {
		const m = host(opt);
		m.select('CLK');
		const osd = new Osd();
		await osd.enable();
		await sleep(300);
		const pre = shadowQ('[data-k="precheck"]');
		const r = { shown: !!pre && !pre.hidden, title: shadowQ('[data-k="preT"]')?.textContent, emptyHidden: !!shadowQ('[data-k="empty"]')?.hidden };
		check(`板子没法分析时先给预检卡片：${title}`, r.shown && r.title === title && r.emptyHidden, r);
		await cleanup(osd);
	}

	// 11–12 控制条本身（不经控制器）：Shadow DOM 隔离、体检列表、滑块
	{
		host();
		const calls: string[] = [];
		const cb = new Proxy({}, { get: (_t, k) => (...args: unknown[]) => calls.push(`${String(k)}:${JSON.stringify(args)}`) }) as HudCallbacks;
		const a = analyzeNet(demoBoard(), 'DATA', { maxNodes: 64 });
		const rows: ScanRow[] = [];
		for (let k = 0; k < 75; k++) rows.push({ net: `NET_${k}`, ok: true, deltaLnH: (k * 0.137) % 3, detourMm: k % 9, high: k % 3 === 0 ? 1 : 0, medium: 0, low: 0, top: `第 ${k} 条`, spots: [], ms: 10 });
		const state: HudState = { net: 'DATA', analysis: a, plane: 0, freqIdx: 6, mode: 'overlay', transparency: 25, animate: true, legend: true, busy: false, message: '', notice: '', boardWarn: '', precheck: null, drawInfo: '', fix: { available: false, busy: false, report: null, preview: false, writing: false }, scan: { busy: true, done: 40, total: 75, current: 'X', rows: rows.slice(0, 40), show: true, stale: false } };
		const hud = new Hud(cb);
		const f = pcbFrame()!;
		hud.mount(f.parentElement!, f.getBoundingClientRect());
		hud.update(state);
		hud.toggle('board', true);
		const root = hud.el.shadowRoot!;
		const help = root.querySelector('[data-k="help"]') as HTMLElement;
		const chip = root.querySelector('[data-k="net"]') as HTMLElement;
		check('Shadow DOM：宿主"按钮最少 72 px 宽"的全局样式进不来', !!root && help.getBoundingClientRect().width < 40 && chip.getBoundingClientRect().width > 30, { helpBtn: help.getBoundingClientRect().width, netChip: chip.getBoundingClientRect().width });

		const list = root.querySelector('[data-b="list"]') as HTMLElement;
		list.scrollTop = 120;
		state.scan = { ...state.scan, done: 41, rows: rows.slice(0, 41) };
		hud.update(state);
		const keptScroll = list.scrollTop;
		list.dispatchEvent(new PointerEvent('pointerenter'));
		state.scan = { ...state.scan, done: 42, rows: rows.slice(0, 42) };
		hud.update(state);
		const rowsWhileHover = list.querySelectorAll('.rs-netrow').length;
		list.dispatchEvent(new PointerEvent('pointerleave'));
		const rowsAfterLeave = list.querySelectorAll('.rs-netrow').length;
		const row = list.querySelector('.rs-netrow') as HTMLElement;
		row.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
		const picked = calls.find((c) => c.startsWith('onScanPick'));
		check('体检列表：刷新不丢滚动位置、鼠标停在上面时不重排、按下即选中', keptScroll === 120 && rowsWhileHover === 41 && rowsAfterLeave === 42 && !!picked, { keptScroll, rowsWhileHover, rowsAfterLeave, picked });

		(root.querySelector('[data-a="stop"]') as HTMLElement).click();
		check('体检中有"停止"按钮', calls.some((c) => c.startsWith('onScanStop')), calls.filter((c) => c.startsWith('onScan')));

		hud.toggle('settings', true);
		const tr = root.querySelector('[data-k="transparency"]') as HTMLInputElement;
		tr.dispatchEvent(new PointerEvent('pointerdown'));
		tr.value = '70';
		tr.dispatchEvent(new Event('input'));
		hud.update(state);
		const during = tr.value;
		tr.dispatchEvent(new Event('change'));
		state.transparency = 70;
		hud.update(state);
		check('透明度：拖动中实时生效，刷新不把滑块拨回去', during === '70' && calls.some((c) => c === 'onTransparency:[70,false]') && calls.some((c) => c === 'onTransparency:[70,true]'), { during, calls: calls.filter((c) => c.startsWith('onTransparency')) });
		hud.toggle('board', true);
		W.__hud = hud;
	}

	// 13 拖动：由 osd-check.mjs 用真实鼠标事件驱动（跨过 PCB 画布 iframe、拖出视口外）
	W.__hudHead = (): number[] => {
		const r = (W.__hud.el.shadowRoot.querySelector('.rs-head') as HTMLElement).getBoundingClientRect();
		return [r.left + 120, r.top + 12];
	};
	W.__hudRect = (): number[] => {
		const r = (W.__hud.el.shadowRoot.querySelector('.rs-box') as HTMLElement).getBoundingClientRect();
		return [r.left, r.top, r.width, r.height, window.innerWidth, window.innerHeight];
	};
	W.__results = results;
	// 展示用（--shot）：DATA 网络 + 修复建议预览 + 全板体检点，截整页看画布上的标注
	W.__showcase = async (): Promise<boolean> => {
		document.querySelectorAll('#returnscope-hud').forEach((e) => e.remove());
		const m = host();
		m.select('DATA');
		const osd = new Osd();
		await osd.enable();
		await until(() => osd.state.analysis?.net === 'DATA');
		await osd.checkBoard();
		await osd.suggestFixes();
		hudOf(osd).toggle('board', false);
		await sleep(600);
		return true;
	};
	W.__phase = 'drag';
}

void main().catch((e) => {
	results.push({ name: '检查脚本出错', ok: false, detail: String((e as Error)?.stack ?? e) });
	W.__results = results;
	W.__phase = 'drag';
});
