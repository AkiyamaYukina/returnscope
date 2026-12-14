/**
 * OSD 控制器：跟随画布选中的走线，后台求解回流分布，并把结果画到 PCB 上。三种显示方式：
 *   - 叠加（overlay.ts + view.ts，默认）：PCB 画布正上方的透明图层，按编辑器的视图变换逐帧对齐；
 *     平滑彩色热力图 + 流动的流线，不写工程、不切图层、不占撤销记录，可以边看边布线
 *   - 彩色图（image.ts）：文档层上的一张彩色热力图图片，由编辑器渲染；查看期间当前层是文档层
 *   - 等值区（native.ts）：顶层装配层上的单色嵌套等值区域，由编辑器渲染；不改变当前层
 * 叠加方式依赖编辑器内部的坐标换算服务；暂时连不上时提示并自动重试，不会自己换成彩色图（彩色图要往工程里写图片）。
 *
 * 并发约定：开、关、切换显示方式串行执行（serial）；每次开或关都换一个会话编号 sid，
 * 异步操作回来后核对会话、板子版本、网络与频率，过期的结果直接丢弃。修复建议与全板体检各有自己的序号，可被新的请求取代或中途停下。
 */
import type { NetAnalysis, Issue } from '../../../core/src/analyze.ts';
import type { BoardModel } from '../../../core/src/board.ts';
import { Engine } from '../panel/engine.ts';
import { scanRowOf } from '../panel/engine-core.ts';
import { extractBoard, readSelection, locate } from '../panel/extract.ts';
import { FREQS, FREQ_LABEL } from '../shared/viz.ts';
import { classOverrides, nextClass, setClassOverrides } from '../shared/explain.ts';
import type { Fix } from '../../../core/src/optimize.ts';
import { NativeLayer } from './native.ts';
import { ImageLayer } from './image.ts';
import { Overlay } from './overlay.ts';
import { PcbView } from './view.ts';
import { Hud, type HudCallbacks, type HudState, type OsdMode } from './hud.ts';
import { writeFixes } from './writeback.ts';

const EVT_SELECT = 'returnscope-osd-select';
const EVT_CHANGE = 'returnscope-osd-change';
const EVT_TAB = 'returnscope-osd-tab';
const MODE_NAME: Record<OsdMode, string> = { overlay: '叠加', color: '彩色图', bands: '等值区' };
const NO_OVERLAY = '画布叠加暂时连不上编辑器画布，正在自动重试；也可以在 ⚙ 显示设置里改用"彩色图"';
const HINT_PICK = '在画布上点选一条走线，这里会显示它的回流路径';
/** 分析结果缓存上限（按板子版本、网络、频率） */
const CACHE_MAX = 24;
/** 用户手动指定的信号类型（按网络名）存在本地 */
const CLASS_KEY = 'returnscope.classes';

export interface OsdOptions {
	/** 打开详细面板（独立窗口）的回调；开发调试时可不提供 */
	openPanel?: () => void;
	/** 打开示例板（详细面板里的回流实验室） */
	openDemo?: () => void;
	maxNodes?: number;
}

/** 当前可见的 PCB 编辑区（摆放控制条、判断叠加层是否挂对了画布） */
function findPcbFrame(): HTMLIFrameElement | null {
	if (typeof document === 'undefined') return null;
	const frames = Array.from(document.querySelectorAll('iframe')).filter((f) => {
		if (!/entry=pcb/.test(f.src)) return false;
		const r = f.getBoundingClientRect();
		return r.width > 50 && r.height > 50;
	});
	return frames[0] ?? null;
}

/** 板子几何的指纹：没有真正改动（例如只改了位号、文字）时不必重算，体检结果也不算过时 */
export function boardSignature(b: BoardModel): string {
	let h = 2166136261;
	const num = (v: number): void => {
		h = Math.imul(h ^ (Math.round((Number.isFinite(v) ? v : 0) * 1e4) | 0), 16777619);
	};
	const str = (s: string): void => {
		for (let k = 0; k < s.length; k++) h = Math.imul(h ^ s.charCodeAt(k), 16777619);
		num(s.length);
	};
	const ring = (r: number[]): void => {
		num(r.length);
		for (const v of r) num(v);
	};
	for (const c of b.stackup.copper) {
		num(c.id);
		num(c.z);
		num(c.thickness);
	}
	for (const t of b.tracks) {
		str(t.net);
		num(t.layer);
		num(t.x1);
		num(t.y1);
		num(t.x2);
		num(t.y2);
		num(t.width);
	}
	for (const v of b.vias) {
		str(v.net);
		num(v.x);
		num(v.y);
		num(v.diameter);
		num(v.drill);
	}
	for (const p of b.pads) {
		str(p.net);
		num(p.layer);
		ring(p.shape);
	}
	for (const a of b.areas) {
		str(a.net);
		num(a.layer);
		str(a.kind);
		for (const r of a.regions) {
			ring(r.outer);
			for (const hole of r.holes) ring(hole);
		}
	}
	for (const r of b.outline) ring(r.outer);
	return `${b.tracks.length}|${b.vias.length}|${b.pads.length}|${b.areas.length}|${(h >>> 0).toString(16)}`;
}

export class Osd {
	enabled = false;
	readonly native = new NativeLayer();
	readonly image = new ImageLayer();
	private overlay: Overlay | null = null;
	private hud: Hud | null = null;
	/** 开、关、切换显示方式的串行队列 */
	private ops: Promise<unknown> = Promise.resolve();
	/** 会话编号：每次开、关都 +1 */
	private sid = 0;
	private engine: Engine | null = null;
	private opts: OsdOptions;
	private board: BoardModel | null = null;
	private boardSig = '';
	private nets: string[] = [];
	private planeNets = new Set<string>();
	private version = 0;
	private cache = new Map<string, NetAnalysis>();
	private analysis: NetAnalysis | null = null;
	private busy = false;
	private queued = false;
	private timers: number[] = [];
	private reloadTimer = 0;
	private lastEvent = 0;
	/** 最近一次读到的画布选中网络：轮询只在选中真的变了时才切换 */
	private lastSel = '';
	/** 开启时所在的 PCB 文档 */
	private docId = '';
	private beating = false;
	/** 叠加层重新挂接的退避 */
	private attachAt = 0;
	private attachDelay = 1000;
	private fixSeq = 0;
	private scanSeq = 0;
	private notices = new Map<string, string>();
	state: HudState = {
		net: '', analysis: null, plane: 0, freqIdx: FREQS.length - 1, mode: 'overlay', transparency: 25, animate: true, legend: true, busy: false,
		message: '', notice: '', boardWarn: '', precheck: null, drawInfo: '',
		fix: { available: false, busy: false, report: null, preview: false, writing: false },
		scan: { busy: false, done: 0, total: 0, current: '', rows: null, show: true, stale: false },
	};

	constructor(opts: OsdOptions = {}) {
		this.opts = opts;
		try {
			setClassOverrides(JSON.parse(localStorage.getItem(CLASS_KEY) ?? '{}'));
		}
		catch { /* 没存过或存坏了：全按网络名猜 */ }
	}

	/** 串行执行：前一个操作失败也不影响后一个 */
	private serial<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.ops.then(fn, fn);
		this.ops = run.then(() => undefined, () => undefined);
		return run;
	}

	enable(): Promise<{ ok: boolean; reason?: string }> {
		return this.serial(() => this.doEnable());
	}

	disable(): Promise<void> {
		return this.serial(() => this.doDisable());
	}

	/** 开/关：在队列里按执行那一刻的状态决定，连点两次就是开了又关 */
	toggle(): Promise<{ ok: boolean; reason?: string }> {
		return this.serial(async () => {
			if (this.enabled) {
				await this.doDisable();
				return { ok: true };
			}
			return this.doEnable();
		});
	}

	private callbacks(): HudCallbacks {
		return {
			onFreq: (i) => {
				this.state.freqIdx = i;
				this.clearFix();
				void this.analyze();
			},
			onLegend: (on) => {
				this.state.legend = on;
				this.overlay?.setLabels({ legend: on });
				this.render();
			},
			onFix: () => void this.suggestFixes(),
			onScan: () => void this.checkBoard(),
			onScanStop: () => this.stopScan(),
			onScanPick: (net) => void this.pickNet(net),
			onSpots: (on) => {
				this.state.scan.show = on;
				this.pushSpots();
				this.render();
			},
			onFixPreview: (on) => {
				this.state.fix.preview = on;
				this.render();
				void this.draw();
			},
			onTransparency: (v, commit) => {
				this.state.transparency = v;
				if (this.state.mode === 'overlay') {
					if (this.overlay) {
						this.overlay.opacity = 1 - v / 100;
						this.overlay.invalidate();
					}
				}
				// 彩色图、等值区要改宿主图层属性，拖动过程中不发，松手再改
				else if (commit) void (this.state.mode === 'color' ? this.image.setTransparency(v) : this.native.setTransparency(v)).catch(() => undefined);
				if (commit) this.render();
			},
			onAnimate: (on) => {
				this.state.animate = on;
				if (this.overlay) {
					this.overlay.animate = on;
					this.overlay.invalidate();
				}
				this.render();
			},
			onMode: (m) => void this.setMode(m),
			onPlane: (i) => {
				this.state.plane = i;
				void this.draw();
			},
			onIssue: (iss) => void this.gotoIssue(iss),
			onRefresh: () => void this.reload(true, true),
			onPanel: () => this.opts.openPanel?.(),
			onClose: () => void this.disable(),
			onDemo: () => this.opts.openDemo?.(),
			onCopyFixes: () => this.copyFixes(),
			onWriteFixes: () => this.writeBack(),
			onClassCycle: (net) => {
				nextClass(net);
				try {
					localStorage.setItem(CLASS_KEY, JSON.stringify(classOverrides()));
				}
				catch { /* 存不了就只在这次有效 */ }
				// 类型影响结论封顶与体检排序、画布上体检点的轻重
				this.pushSpots();
				this.render();
			},
		};
	}

	private async doEnable(): Promise<{ ok: boolean; reason?: string }> {
		if (this.enabled) return { ok: true };
		const doc = await eda.dmt_SelectControl.getCurrentDocumentInfo();
		if (!doc || Number(doc.documentType) !== 3) return { ok: false, reason: '请先打开并切换到一个 PCB 文档' };
		const sid = ++this.sid;
		this.enabled = true;
		this.docId = docIdOf(doc);
		this.engine ??= new Engine(true);
		// 重新开启：上一次的网络与分析可能已过时，从头来（板子没变时下面读板会沿用缓存）
		this.busy = false;
		this.queued = false;
		this.notices.clear();
		this.state.notice = '';
		this.state.boardWarn = '';
		this.resetNet();
		this.mountHud();
		try {
			await this.beginRenderer(this.state.mode, sid);
		}
		catch (e) {
			this.setNotice('mode', `${MODE_NAME[this.state.mode]}显示开启失败：${(e as Error).message}`);
		}
		if (sid !== this.sid) return { ok: true };
		this.bindHostEvents();
		this.timers.push(window.setInterval(() => void this.heartbeat(), 1000));
		this.render();
		await this.reload(false);
		if (sid !== this.sid) return { ok: true };
		const sel = await readSelection();
		if (sid !== this.sid) return { ok: true };
		this.lastSel = sel.net ?? '';
		if (sel.net) await this.selectNet(sel.net);
		if (sid === this.sid && !this.state.net) this.setMessage(HINT_PICK);
		return { ok: true };
	}

	private async doDisable(): Promise<void> {
		if (!this.enabled) return;
		this.enabled = false;
		this.sid++;
		this.fixSeq++;
		this.scanSeq++;
		for (const t of this.timers) clearInterval(t);
		this.timers = [];
		clearTimeout(this.reloadTimer);
		for (const [api, id] of [['pcb', EVT_SELECT], ['pcb', EVT_CHANGE], ['dmt', EVT_TAB]] as const) {
			try {
				if (api === 'pcb') eda.pcb_Event.removeEventListener(id);
				else eda.dmt_Event.removeEventListener(id);
			}
			catch { /* ignore */ }
		}
		this.hud?.unmount();
		this.hud = null;
		this.overlay?.unmount();
		this.overlay = null;
		// 收尾不能因为宿主接口出错而中断，否则会留下半开的状态
		for (const end of [() => this.native.end(), () => this.image.end()]) {
			try {
				await end();
			}
			catch { /* ignore */ }
		}
		this.engine?.dispose();
		this.engine = null;
		this.board = null;
		this.boardSig = '';
		this.cache.clear();
		this.state.busy = false;
		this.state.fix.busy = false;
		this.state.scan.busy = false;
		if (this.state.scan.rows) this.state.scan.stale = true;
	}

	private mountHud(): void {
		this.hud ??= new Hud(this.callbacks());
		try {
			const frame = findPcbFrame();
			this.hud.mount(frame?.parentElement ?? document.body, frame ? frame.getBoundingClientRect() : new DOMRect(260, 90, 800, 600));
		}
		catch { /* 没有控制条也能用：跟随选中照常工作 */ }
	}

	private resetNet(): void {
		this.analysis = null;
		this.state.analysis = null;
		this.state.net = '';
		this.state.message = '';
		this.clearFix();
	}

	private setNotice(key: string, text: string): void {
		if (text) this.notices.set(key, text);
		else this.notices.delete(key);
		this.state.notice = [...this.notices.values()].join('；');
		this.render();
	}

	private overlayInfo(): string {
		const s = this.overlay?.stats;
		return s ? `叠加 · ${s.ms.toFixed(1)} ms/次 · ${s.fps.toFixed(0)} 次/秒` : '';
	}

	/**
	 * 每秒一次：控制条被宿主页面带走了就重新挂上；换了 PCB 文档就重新读板；
	 * 叠加方式下画布被重建或换了标签页就重新挂接叠加层（失败按 1、2、4、8 秒退避重试）
	 */
	private async heartbeat(): Promise<void> {
		if (!this.enabled || this.beating || document.hidden) return;
		this.beating = true;
		const sid = this.sid;
		try {
			const frame = findPcbFrame();
			if (this.hud && (!this.hud.el.isConnected || (frame && this.hud.el.parentElement === document.body))) this.mountHud();
			await this.checkDocument(sid);
			if (sid !== this.sid) return;
			if (this.state.mode === 'overlay') {
				const wrongFrame = !!(this.overlay && frame && this.overlay.frame !== frame);
				if ((!this.overlay?.alive || wrongFrame) && Date.now() >= this.attachAt) await this.tryAttach(sid);
				if (sid !== this.sid) return;
				if (this.analysis) this.state.drawInfo = this.overlayInfo();
			}
			this.render();
		}
		catch { /* 下一秒再试 */ }
		finally {
			this.beating = false;
		}
	}

	/** 当前文档换成了另一块 PCB：重新读板，网络与体检都从头来；不在 PCB 上时什么也不做（叠加层自己会隐藏） */
	private async checkDocument(sid: number): Promise<void> {
		let doc: Awaited<ReturnType<typeof eda.dmt_SelectControl.getCurrentDocumentInfo>>;
		try {
			doc = await eda.dmt_SelectControl.getCurrentDocumentInfo();
		}
		catch {
			return;
		}
		if (sid !== this.sid || !doc || Number(doc.documentType) !== 3) return;
		const id = docIdOf(doc);
		if (!id || id === this.docId) return;
		this.docId = id;
		this.scanSeq++;
		this.state.scan = { busy: false, done: 0, total: 0, current: '', rows: null, show: this.state.scan.show, stale: false };
		this.resetNet();
		this.boardSig = '';
		this.overlay?.set(null, 0);
		this.pushSpots();
		await this.reload(false);
		if (sid !== this.sid) return;
		const sel = await readSelection();
		if (sid !== this.sid) return;
		this.lastSel = sel.net ?? '';
		if (sel.net) await this.selectNet(sel.net);
		if (sid === this.sid && !this.state.net) this.setMessage(HINT_PICK);
	}

	private async endRenderer(mode: OsdMode): Promise<void> {
		if (mode === 'overlay') {
			this.overlay?.unmount();
			this.overlay = null;
			this.setNotice('overlay', '');
		}
		else if (mode === 'color') await this.image.end();
		else await this.native.end();
	}

	/** 建一个挂在当前 PCB 画布上的叠加层；找不到编辑器的坐标换算服务时返回 null */
	private async createOverlay(): Promise<Overlay | null> {
		const view = PcbView.find();
		if (!view || !(await view.transform())) return null;
		const ov = new Overlay(view);
		ov.opacity = 1 - this.state.transparency / 100;
		ov.animate = this.state.animate;
		ov.mount();
		return ov;
	}

	/** 重新挂接叠加层；失败则提示并安排退避重试（不自动换成彩色图） */
	private async tryAttach(sid: number): Promise<boolean> {
		this.overlay?.unmount();
		this.overlay = null;
		const ov = await this.createOverlay();
		if (sid !== this.sid || !this.enabled || this.state.mode !== 'overlay' || this.overlay) {
			// 等的这段时间里关掉了、换了显示方式，或别处已经挂好：这个用不上
			ov?.unmount();
			return false;
		}
		if (ov) {
			this.overlay = ov;
			ov.set(this.shown(), this.state.plane);
			ov.setFixes(this.state.fix.report?.fixes ?? null);
			ov.setLabels(this.overlayLabels());
			this.pushSpots();
			this.attachAt = 0;
			this.attachDelay = 1000;
			this.setNotice('overlay', '');
			return true;
		}
		this.attachAt = Date.now() + this.attachDelay;
		this.attachDelay = Math.min(8000, this.attachDelay * 2);
		this.setNotice('overlay', NO_OVERLAY);
		return false;
	}

	private async beginRenderer(mode: OsdMode, sid: number): Promise<void> {
		if (mode === 'overlay') {
			this.attachAt = 0;
			this.attachDelay = 1000;
			await this.tryAttach(sid);
		}
		else if (mode === 'color') {
			this.image.transparency = this.state.transparency;
			await this.image.begin();
		}
		else {
			this.native.transparency = this.state.transparency;
			await this.native.begin();
		}
	}

	/** 切换显示方式：先收掉当前的，再开另一种并重画；开不起来就回到原来的方式 */
	setMode(mode: OsdMode): Promise<void> {
		return this.serial(async () => {
			if (!this.enabled || mode === this.state.mode) return;
			const sid = this.sid;
			const prev = this.state.mode;
			const prevT = this.state.transparency;
			try {
				await this.endRenderer(prev);
			}
			catch { /* 收不干净也继续 */ }
			this.state.mode = mode;
			// 各方式的图层不同，透明度各用合适的默认值
			this.state.transparency = mode === 'overlay' ? 25 : mode === 'color' ? 20 : 45;
			this.setNotice('mode', '');
			try {
				await this.beginRenderer(mode, sid);
			}
			catch (e) {
				try {
					await this.endRenderer(mode);
				}
				catch { /* ignore */ }
				this.state.mode = prev;
				this.state.transparency = prevT;
				try {
					await this.beginRenderer(prev, sid);
				}
				catch { /* ignore */ }
				this.setNotice('mode', `切换到"${MODE_NAME[mode]}"失败：${(e as Error).message}`);
			}
			if (sid !== this.sid) return;
			this.render();
			await this.draw();
		});
	}

	/** 由自己画图引起的图元变化不算"用户改板" */
	private isOwnChange(props: unknown): boolean {
		if (Date.now() - Math.max(this.native.lastChange, this.image.lastChange) < 1500) return true;
		if (Array.isArray(props)) {
			return props.every((p) => {
				const id = String((p as { primitiveId?: string })?.primitiveId);
				return this.native.own.has(id) || this.image.own.has(id);
			});
		}
		return false;
	}

	private bindHostEvents(): void {
		const sid = this.sid;
		try {
			if (eda.pcb_Event.isEventListenerAlreadyExist(EVT_SELECT)) eda.pcb_Event.removeEventListener(EVT_SELECT);
			eda.pcb_Event.addMouseEventListener(EVT_SELECT, 'selected' as EPCB_MouseEventType, (_t, props) => {
				if (sid !== this.sid) return;
				this.lastEvent = Date.now();
				const net = Array.isArray(props) ? props.find((p) => p?.net)?.net : undefined;
				this.lastSel = net ?? '';
				if (net) void this.selectNet(net);
			});
			if (eda.pcb_Event.isEventListenerAlreadyExist(EVT_CHANGE)) eda.pcb_Event.removeEventListener(EVT_CHANGE);
			eda.pcb_Event.addPrimitiveEventListener(EVT_CHANGE, 'all', (_t, props) => {
				if (sid !== this.sid || this.isOwnChange(props)) return;
				clearTimeout(this.reloadTimer);
				this.reloadTimer = window.setTimeout(() => void this.reload(true), 1200);
			});
		}
		catch { /* 事件接口不可用时靠下面的轮询 */ }
		try {
			// 标签页切换（BETA 接口）：立即检查一次，不等下一次心跳
			if (eda.dmt_Event.isEventListenerAlreadyExist(EVT_TAB)) eda.dmt_Event.removeEventListener(EVT_TAB);
			eda.dmt_Event.addEditorTabEventListener(EVT_TAB, 'all', () => {
				if (sid === this.sid) window.setTimeout(() => void this.heartbeat(), 300);
			});
		}
		catch { /* 没有这个接口：靠每秒的心跳 */ }
		// 兜底：轮询选中（事件接口为 BETA）。只在画布上的选中真的变了时才切换，
		// 否则会把用户从体检列表点开的网络又抢回画布上选着的那条；窗口在后台时不查
		this.timers.push(window.setInterval(async () => {
			if (!this.enabled || sid !== this.sid || this.busy || document.hidden || Date.now() - this.lastEvent < 4000) return;
			const sel = await readSelection();
			const net = sel.net ?? '';
			if (sid !== this.sid || net === this.lastSel) return;
			this.lastSel = net;
			if (net) void this.selectNet(net);
		}, 2000));
	}

	private setMessage(msg: string): void {
		this.state.message = msg;
		this.render();
	}

	private render(): void {
		this.hud?.update(this.state);
	}

	private remember(key: string, a: NetAnalysis): void {
		this.cache.delete(key);
		this.cache.set(key, a);
		while (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value as string);
	}

	/**
	 * 重新读取 PCB。几何没变（只改了位号、文字等）时沿用分析缓存与体检结果；
	 * keepNet=true 时板子变了就重算当前网络。explicit：用户手动点的，板子没变也提示一声
	 */
	async reload(keepNet: boolean, explicit = false): Promise<void> {
		if (!this.enabled || !this.engine) return;
		const sid = this.sid;
		const engine = this.engine;
		this.state.busy = true;
		this.render();
		let changed = false;
		try {
			const r = await extractBoard();
			if (sid !== this.sid) return;
			this.board = r.board;
			this.planeNets = new Set(r.board.areas.map((a) => a.net));
			this.state.boardWarn = r.warnings.join('；');
			this.state.precheck = precheckOf(r.board, r.warnings);
			this.setNotice('read', '');
			const sig = boardSignature(r.board);
			if (sig !== this.boardSig) {
				changed = true;
				this.boardSig = sig;
				this.version++;
				this.cache.clear();
				// 体检还在跑：停下，已算完的保留并标为可能过时
				if (this.state.scan.busy) this.scanSeq++;
				if (this.state.scan.rows) {
					this.state.scan.busy = false;
					this.state.scan.stale = true;
				}
				this.nets = await engine.setBoard(r.board);
				if (sid !== this.sid) return;
				this.clearFix();
			}
			else if (explicit) this.state.message = '板子没有变化，结果已是最新';
		}
		catch (e) {
			if (sid === this.sid && (e as Error).message !== 'engine-disposed') this.setNotice('read', `读取 PCB 失败：${(e as Error).message}`);
		}
		finally {
			if (sid === this.sid) {
				this.state.busy = this.busy;
				this.render();
			}
		}
		if (sid !== this.sid) return;
		if (keepNet && changed && this.state.net) await this.analyze();
	}

	selectNet(net: string): Promise<void> {
		if (!this.enabled || !net || net === this.state.net) return Promise.resolve();
		if (!this.nets.includes(net)) {
			if (this.planeNets.has(net)) this.setMessage(`${net} 是铺铜/平面网络，请点选信号走线`);
			return Promise.resolve();
		}
		this.state.net = net;
		this.state.message = '';
		this.pushSpots();
		return this.analyze();
	}

	private async analyze(): Promise<void> {
		if (!this.enabled || !this.engine || !this.state.net) return;
		if (this.busy) {
			this.queued = true;
			return;
		}
		const sid = this.sid;
		const net = this.state.net;
		const fi = this.state.freqIdx;
		const ver = this.version;
		const key = `${ver}|${net}|${fi}`;
		let a = this.cache.get(key);
		if (!a) {
			this.busy = true;
			this.state.busy = true;
			this.render();
			try {
				a = await this.engine.analyze(net, { freq: FREQS[fi], maxNodes: this.opts.maxNodes ?? 128 });
				if (ver === this.version) this.remember(key, a);
			}
			catch (e) {
				if (sid === this.sid && (e as Error).message !== 'engine-disposed') this.state.message = `分析失败：${(e as Error).message}`;
			}
			finally {
				if (sid === this.sid) {
					this.busy = false;
					this.state.busy = false;
				}
			}
			if (sid !== this.sid) return;
			// 算的过程中换了网络、频率或板子：以最新的为准再算一次
			if (this.queued || net !== this.state.net || fi !== this.state.freqIdx || ver !== this.version) {
				this.queued = false;
				void this.analyze();
				return;
			}
		}
		if (!a || !this.enabled) {
			this.render();
			return;
		}
		const sameNet = this.analysis?.net === a.net;
		if (!sameNet) this.clearFix();
		this.analysis = a;
		this.state.analysis = a;
		// 能自动找位置的问题：换层缺回流通道，以及跨过两个不同网络之间的缝（补跨接电容）
		this.state.fix.available = a.issues.some((i) => i.kind === 'no-return-via' || i.kind === 'far-return-via' || (i.kind === 'split-crossing' && i.severity !== 'low' && i.nets?.length === 2));
		if (!sameNet || this.state.plane >= a.planes.length) {
			let best = 0;
			a.planes.forEach((p, i) => {
				if (p.returnPathMm > a!.planes[best].returnPathMm) best = i;
			});
			this.state.plane = best;
		}
		if (!a.ok) this.state.message = a.warnings[0] ?? a.issues[0]?.message ?? '该网络无法求解';
		else if (a.warnings.some((w) => !w.startsWith('网格'))) this.state.message = `⚠ ${a.warnings.find((w) => !w.startsWith('网格'))}`;
		else this.state.message = '';
		this.refineScanRow(a, ver);
		this.render();
		await this.draw();
	}

	/**
	 * 体检用较粗的网格（80 节点）算得快；控制条按 128 节点精算。看过的网络把精算结果写回体检行，
	 * 免得同一条网络在列表和卡片上显示两个不同的 ΔL
	 */
	private refineScanRow(a: NetAnalysis, ver: number): void {
		const sc = this.state.scan;
		if (Number.isFinite(a.freq) || ver !== this.version || sc.stale || !sc.rows) return;
		const k = sc.rows.findIndex((r) => r.net === a.net);
		if (k < 0) return;
		sc.rows[k] = { ...scanRowOf(a.net, a, sc.rows[k].ms), precise: true };
		this.pushSpots();
	}

	/** 全板体检：逐网络在后台计算（约几十秒，可随时停），问题点标到画布上，控制条列出最差的网络 */
	async checkBoard(): Promise<void> {
		if (!this.enabled || !this.engine || this.state.scan.busy) return;
		if (!this.board) await this.reload(false);
		if (!this.board || !this.engine) return;
		const engine = this.engine;
		const seq = ++this.scanSeq;
		const version = this.version;
		const sid = this.sid;
		const live = (): boolean => seq === this.scanSeq && version === this.version && sid === this.sid && this.enabled;
		this.state.scan = { busy: true, done: 0, total: this.nets.length, current: '', rows: [], show: this.state.scan.show, stale: false };
		this.hud?.toggle('board', true);
		this.render();
		let last = 0;
		try {
			await engine.scan({ freq: Infinity, maxNodes: 80 }, (done, total, net, row) => {
				if (!live()) return;
				const sc = this.state.scan;
				sc.done = done;
				sc.total = total;
				sc.current = net;
				sc.rows!.push(row);
				const now = performance.now();
				if (now - last > 300) {
					last = now;
					this.pushSpots();
					this.render();
				}
			}, this.nets, () => !live());
		}
		catch (e) {
			if (live() && (e as Error).message !== 'engine-disposed') this.state.message = `全板体检失败：${(e as Error).message}`;
		}
		// 被"停止"、板子改动或新的体检取代：那一方已经收尾，这里不碰它的状态
		if (seq !== this.scanSeq || sid !== this.sid) return;
		this.state.scan.busy = false;
		this.pushSpots();
		this.render();
	}

	/** 停止体检：已经算完的网络保留 */
	private stopScan(): void {
		if (!this.state.scan.busy) return;
		this.scanSeq++;
		this.state.scan.busy = false;
		this.pushSpots();
		this.render();
	}

	/** 把体检发现的问题点交给叠加层（当前网络自己的问题由详细视图画） */
	private pushSpots(): void {
		const sc = this.state.scan;
		const spots = sc.show && sc.rows ? sc.rows.flatMap((r) => (r.spots ?? []).map((x) => ({ ...x, net: r.net }))) : null;
		this.overlay?.setSpots(spots, this.state.net);
	}

	/** 从体检列表里点一条网络：先把视图移到它最严重的问题处，再显示它的回流 */
	private async pickNet(net: string): Promise<void> {
		const row = this.state.scan.rows?.find((r) => r.net === net);
		const rank = { high: 0, medium: 1, low: 2 } as const;
		const spot = row?.spots?.slice().sort((p, q) => rank[p.severity] - rank[q.severity])[0];
		if (spot) {
			try {
				await locate(spot.x, spot.y, 8);
			}
			catch { /* 定位失败不影响切换网络 */ }
		}
		await this.selectNet(net);
	}

	private clearFix(): void {
		this.fixSeq++;
		// 写入过程中编辑器的改板事件会触发重读：保留"写入中"，按钮不被提前放开
		this.state.fix = { available: false, busy: false, report: null, preview: false, writing: this.state.fix.writing };
		this.overlay?.setFixes(null);
	}

	/** 修复建议：后台搜索补电容/缝合过孔的位置并复算 ΔL，结果以虚影显示，可预览修复后的回流分布（不改工程） */
	async suggestFixes(): Promise<void> {
		if (!this.enabled || !this.engine || !this.state.net || this.state.fix.busy) return;
		const seq = ++this.fixSeq;
		const sid = this.sid;
		const net = this.state.net;
		const fi = this.state.freqIdx;
		const ver = this.version;
		this.state.fix.busy = true;
		this.render();
		try {
			const report = await this.engine.optimize(net, { freq: FREQS[fi], maxNodes: this.opts.maxNodes ?? 128 });
			if (seq !== this.fixSeq || sid !== this.sid || ver !== this.version || this.state.net !== net || this.state.freqIdx !== fi) return;
			this.state.fix.report = report;
			this.state.fix.preview = report.fixes.length > 0;
		}
		catch (e) {
			if (seq === this.fixSeq && sid === this.sid && (e as Error).message !== 'engine-disposed') this.state.message = `修复建议失败：${(e as Error).message}`;
		}
		finally {
			// 只有最新的一次请求能清"正在找"：被换网络/换频率取代的旧请求结束时不碰新请求的状态
			if (seq === this.fixSeq) this.state.fix.busy = false;
		}
		if (seq === this.fixSeq && sid === this.sid) await this.draw();
	}

	/** 叠加层上的说明：哪层铜、什么频率、是否在预览修复后 */
	private overlayLabels(): { caption: string; preview: boolean; legend: boolean } {
		const a = this.analysis;
		const p = a?.planes[this.state.plane];
		const layer = p ? `${p.name}${p.net && !p.name.toUpperCase().includes(p.net.toUpperCase()) ? `（${p.net}）` : ''}` : '';
		const fx = this.state.fix;
		return {
			caption: p ? `${layer} 上的回流 · ${FREQ_LABEL[this.state.freqIdx]}` : '',
			preview: !!(fx.preview && fx.report && fx.report.net === a?.net),
			legend: this.state.legend,
		};
	}

	/** 叠加层上显示的分析：预览修复后时用修复后的结果 */
	private shown(): NetAnalysis | null {
		const r = this.state.fix.report;
		return this.state.fix.preview && r && r.net === this.analysis?.net ? r.analysis : this.analysis;
	}

	/** 把当前分析结果画到 PCB 上 */
	private async draw(): Promise<void> {
		if (!this.enabled) return;
		const sid = this.sid;
		const a = this.shown();
		try {
			if (this.state.mode === 'overlay') {
				this.overlay?.set(a, this.state.plane);
				this.overlay?.setFixes(this.state.fix.report?.fixes ?? null);
				this.overlay?.setLabels(this.overlayLabels());
				this.state.drawInfo = this.analysis ? this.overlayInfo() : '';
			}
			else if (this.state.mode === 'color') {
				const s = await this.image.show(a, this.state.plane);
				this.state.drawInfo = this.analysis && s.width ? `${s.width}×${s.height} · ${s.kb} KB · ${s.ms.toFixed(0)} ms` : '';
			}
			else {
				const s = await this.native.show(a, this.state.plane);
				this.state.drawInfo = this.analysis ? `${s.polygons} 个图形 · ${s.ms.toFixed(0)} ms` : '';
			}
			this.notices.delete('draw');
		}
		catch (e) {
			if (sid === this.sid) this.notices.set('draw', `画到 PCB 上失败：${(e as Error).message}`);
		}
		if (sid !== this.sid) return;
		this.state.notice = [...this.notices.values()].join('；');
		this.render();
	}

	/** 修复建议的放置清单（纯文本）：补什么、放在哪、两脚接什么，坐标为板子坐标（mm） */
	private fixListText(): string {
		const r = this.state.fix.report;
		if (!r || !r.fixes.length) return '';
		const p = (x: number, y: number): string => `(${x.toFixed(2)}, ${y.toFixed(2)})`;
		const f2 = (v: number | undefined): string => (v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(2));
		const lines = [`回流透视 · ${r.net} 的修复建议（模拟结果，板子还没改）`, `附加电感 ΔL ${f2(r.before)} → ${f2(r.after)} nH`];
		r.fixes.forEach((f: Fix, i) => {
			if (f.kind === 'cap') {
				lines.push(`${i + 1}. 0402 100nF 电容，${f.layer === 2 ? '底层' : '顶层'}，中心 ${p(f.x, f.y)} mm，旋转 ${Math.round(f.rotation)}°`);
				lines.push(`   焊盘：${f.pads.map((q) => `${q.net} ${p(q.x, q.y)}`).join('，')}`);
				if (f.vias.length) lines.push(`   安装过孔（${f.vias[0].diameter.toFixed(2)}/${f.vias[0].drill.toFixed(2)} mm）：${f.vias.map((v) => `${v.net} ${p(v.x, v.y)}`).join('，')}`);
			}
			else lines.push(`${i + 1}. ${f.net} 过孔 ${f.diameter.toFixed(2)}/${f.drill.toFixed(2)} mm，${p(f.x, f.y)} mm`);
			lines.push(`   ${f.at.kind === 'split-crossing' ? '跨在缝上，离跨缝处' : '离换层过孔'} ${f.distanceMm.toFixed(2)} mm，ΔL ${f2(f.deltaLBefore)} → ${f2(f.deltaLAfter)} nH`);
		});
		lines.push('坐标为 PCB 坐标，单位 mm（1 mil = 0.0254 mm）；放好后在画布上点一下这条走线即可复算。');
		return lines.join('\n');
	}

	/** 复制放置清单：优先用剪贴板接口，不可用时退回 execCommand */
	/** 写回工程：确认后放置建议的电容与过孔（一个命令组，一次撤销全部撤掉），再重新读板复算 */
	private async writeBack(): Promise<void> {
		const r = this.state.fix.report;
		if (!this.enabled || !r || !r.fixes.length || this.state.fix.writing) return;
		const caps = r.fixes.filter((f) => f.kind === 'cap').length;
		const vias = r.fixes.length - caps + r.fixes.reduce((n, f) => n + (f.kind === 'cap' ? f.vias.length : 0), 0);
		const what = [caps ? `${caps} 颗 0402 100nF 电容` : '', vias ? `${vias} 个过孔` : ''].filter(Boolean).join('、');
		const ok = await confirmDialog(`将在 ${r.net} 的问题位置旁放置 ${what}（位置与两脚网络见"复制清单"）。\n写入后整组可以用一次撤销（Ctrl+Z）撤掉。`, '回流透视：写进工程');
		if (!ok || !this.enabled) return;
		const sid = this.sid;
		const before = r.before;
		this.state.fix.writing = true;
		this.render();
		let rep;
		try {
			rep = await writeFixes(r.fixes);
		}
		finally {
			this.state.fix.writing = false;
		}
		if (sid !== this.sid) return;
		if (rep.error) {
			this.state.message = `写入失败：${rep.error}`;
			this.render();
			return;
		}
		// 重新读板：板子变了会清掉旧的修复建议并复算当前网络
		await this.reload(true);
		if (sid !== this.sid) return;
		const f2 = (v: number | undefined): string => (v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(2));
		this.state.message = `已写入 ${[rep.caps ? `电容 ${rep.designators.join('、')}` : '', rep.vias ? `${rep.vias} 个过孔` : ''].filter(Boolean).join('、')}；复算附加电感 ${f2(before)} → ${f2(this.analysis?.metrics.deltaLnH)} nH。不满意可以撤销（Ctrl+Z）`;
		this.render();
	}

	private async copyFixes(): Promise<boolean> {
		const text = this.fixListText();
		if (!text) return false;
		try {
			await navigator.clipboard.writeText(text);
			return true;
		}
		catch {
			try {
				const ta = document.createElement('textarea');
				ta.value = text;
				ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
				document.body.appendChild(ta);
				ta.select();
				const ok = document.execCommand('copy');
				ta.remove();
				return ok;
			}
			catch {
				return false;
			}
		}
	}

	private async gotoIssue(iss: Issue): Promise<void> {
		await locate(iss.x, iss.y, 4, iss.trackId);
	}
}

/** 板级预检：挡住整块板分析的问题，给新手一张说清楚"先做什么"的卡片 */
export function precheckOf(board: BoardModel, warnings: string[]): HudState['precheck'] {
	if (board.areas.length) return null;
	if (warnings.some((w) => w.includes('没有填充结果'))) {
		return {
			title: '铺铜还没填充',
			body: '板上画了铺铜区域，但还没有生成铜皮，回流没有地方走，算不出来。',
			how: '在嘉立创EDA 里重建所有铺铜（快捷键 Shift+B），再点下面的按钮。',
		};
	}
	return {
		title: '先铺地铜',
		body: '回流要走在信号线相邻那层的大面积铜皮上（一般是 GND）。这块板还没有铺铜，所以每条网络都算不出回流。',
		how: '在顶层和底层（4 层板通常是内层）各铺一块 GND 铜皮并填充，再点下面的按钮。',
	};
}

/** 文档标识：优先 uuid，没有时用标签页 ID */
function docIdOf(doc: unknown): string {
	const d = doc as { uuid?: unknown; tabId?: unknown } | undefined;
	return String(d?.uuid ?? d?.tabId ?? '');
}

/** 宿主确认框（没有对话框接口时视为确认，供模拟宿主与调试用） */
function confirmDialog(content: string, title: string): Promise<boolean> {
	const dlg = (globalThis as unknown as { eda?: { sys_Dialog?: { showConfirmationMessage?: (c: string, t?: string, ok?: string, cancel?: string, cb?: (main: boolean) => void) => void } } }).eda?.sys_Dialog;
	if (!dlg?.showConfirmationMessage) return Promise.resolve(true);
	return new Promise((resolve) => {
		try {
			dlg.showConfirmationMessage!(content, title, '写进工程', '取消', (main) => resolve(!!main));
		}
		catch {
			resolve(false);
		}
	});
}
