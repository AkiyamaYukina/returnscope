/**
 * OSD 控制器：跟随画布选中的走线，后台求解回流分布，叠加显示在 PCB 上。
 * 运行在扩展主进程（与编辑器同一页面），不向工程写入任何图元。
 */
import type { NetAnalysis, Issue } from '../../../core/src/analyze.ts';
import type { BoardModel } from '../../../core/src/board.ts';
import { Engine } from '../panel/engine.ts';
import { extractBoard, readSelection, locate } from '../panel/extract.ts';
import { FREQS } from '../shared/viz.ts';
import { HostView } from './host.ts';
import { Overlay } from './overlay.ts';
import { Hud, type HudState } from './hud.ts';

const EVT_SELECT = 'returnscope-osd-select';
const EVT_CHANGE = 'returnscope-osd-change';

export interface OsdOptions {
	/** 打开详细面板（独立窗口）的回调；开发调试时可不提供 */
	openPanel?: () => void;
	maxNodes?: number;
}

export class Osd {
	enabled = false;
	readonly host = new HostView();
	private overlay: Overlay | null = null;
	private hud: Hud | null = null;
	private engine: Engine | null = null;
	private opts: OsdOptions;
	private board: BoardModel | null = null;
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
	state: HudState = { net: '', analysis: null, plane: 0, freqIdx: FREQS.length - 1, opacity: 0.75, streams: true, busy: false, message: '' };

	constructor(opts: OsdOptions = {}) {
		this.opts = opts;
	}

	async enable(): Promise<{ ok: boolean; reason?: string }> {
		if (this.enabled) return { ok: true };
		if (!this.host.attach()) return { ok: false, reason: '没有找到可见的 PCB 画布（请先打开并切换到一个 PCB 文档）' };
		const view = await this.host.measure();
		if (!view) {
			this.host.detach();
			return { ok: false, reason: '无法测得画布视图变换（当前版本的编辑器可能不支持画布叠加）' };
		}
		this.engine ??= new Engine(true);
		this.overlay = new Overlay(this.host);
		this.overlay.opacity = this.state.opacity;
		this.overlay.showStreams = this.state.streams;
		this.overlay.mount();
		this.host.onChange = () => this.overlay?.redraw();
		this.hud = new Hud({
			onFreq: (i) => {
				this.state.freqIdx = i;
				void this.analyze();
			},
			onOpacity: (v) => {
				this.state.opacity = v;
				if (this.overlay) {
					this.overlay.opacity = v;
					this.overlay.invalidate();
				}
				this.render();
			},
			onPlane: (i) => {
				this.state.plane = i;
				this.overlay?.set(this.analysis, i);
				this.render();
			},
			onStreams: (on) => {
				this.state.streams = on;
				if (this.overlay) {
					this.overlay.showStreams = on;
					this.overlay.invalidate();
				}
			},
			onIssue: (iss) => void this.gotoIssue(iss),
			onRefresh: () => void this.reload(true),
			onPanel: () => this.opts.openPanel?.(),
			onClose: () => this.disable(),
		});
		this.hud.mount(this.host.frame!.parentElement ?? document.body, this.host.rect()!);
		this.enabled = true;
		this.bindHostEvents();
		this.render();
		await this.reload(false);
		const sel = await readSelection();
		if (sel.net) void this.selectNet(sel.net);
		else this.setMessage('在画布上点选一条走线，这里会显示它的回流路径');
		return { ok: true };
	}

	disable(): void {
		if (!this.enabled) return;
		this.enabled = false;
		for (const t of this.timers) clearInterval(t);
		this.timers = [];
		clearTimeout(this.reloadTimer);
		for (const id of [EVT_SELECT, EVT_CHANGE]) {
			try {
				eda.pcb_Event.removeEventListener(id);
			}
			catch { /* ignore */ }
		}
		this.overlay?.unmount();
		this.hud?.unmount();
		this.overlay = null;
		this.hud = null;
		this.host.detach();
	}

	toggle(): Promise<{ ok: boolean; reason?: string }> {
		if (this.enabled) {
			this.disable();
			return Promise.resolve({ ok: true });
		}
		return this.enable();
	}

	private bindHostEvents(): void {
		try {
			if (eda.pcb_Event.isEventListenerAlreadyExist(EVT_SELECT)) eda.pcb_Event.removeEventListener(EVT_SELECT);
			eda.pcb_Event.addMouseEventListener(EVT_SELECT, 'selected' as EPCB_MouseEventType, (_t, props) => {
				this.lastEvent = Date.now();
				const net = Array.isArray(props) ? props.find((p) => p?.net)?.net : undefined;
				if (net) void this.selectNet(net);
			});
			if (eda.pcb_Event.isEventListenerAlreadyExist(EVT_CHANGE)) eda.pcb_Event.removeEventListener(EVT_CHANGE);
			eda.pcb_Event.addPrimitiveEventListener(EVT_CHANGE, 'all', () => {
				clearTimeout(this.reloadTimer);
				this.reloadTimer = window.setTimeout(() => void this.reload(true), 1200);
			});
		}
		catch { /* 事件接口不可用时靠下面的轮询 */ }
		// 兜底：轮询选中（事件接口为 BETA）；窗口在后台或正在交互时不查
		this.timers.push(window.setInterval(async () => {
			if (!this.enabled || this.busy || document.hidden || !this.host.visible || this.host.interacting || Date.now() - this.lastEvent < 4000) return;
			const sel = await readSelection();
			if (sel.net) void this.selectNet(sel.net);
		}, 2000));
	}

	private setMessage(msg: string): void {
		this.state.message = msg;
		this.render();
	}

	private render(): void {
		this.hud?.update(this.state);
	}

	/** 重新读取 PCB；keepNet=true 时保留当前网络并重算 */
	async reload(keepNet: boolean): Promise<void> {
		if (!this.enabled || !this.engine) return;
		this.state.busy = true;
		this.render();
		try {
			const r = await extractBoard();
			this.board = r.board;
			this.version++;
			this.cache.clear();
			this.nets = await this.engine.setBoard(r.board);
			this.planeNets = new Set(r.board.areas.map((a) => a.net));
			if (r.warnings.length) this.state.message = `⚠ ${r.warnings.join('；')}`;
		}
		catch (e) {
			this.state.message = `读取 PCB 失败：${(e as Error).message}`;
		}
		finally {
			this.state.busy = false;
			this.render();
		}
		if (keepNet && this.state.net) await this.analyze();
	}

	selectNet(net: string): Promise<void> {
		if (!this.enabled || !net || net === this.state.net) return Promise.resolve();
		if (!this.nets.includes(net)) {
			if (this.planeNets.has(net)) this.setMessage(`${net} 是铺铜/平面网络，请点选信号走线`);
			return Promise.resolve();
		}
		this.state.net = net;
		this.state.message = '';
		return this.analyze();
	}

	/** 测试钩子：立即重绘叠加层 */
	renderNow(): boolean {
		return this.overlay?.renderNow() ?? false;
	}

	private async analyze(): Promise<void> {
		if (!this.enabled || !this.engine || !this.state.net) return;
		if (this.busy) {
			this.queued = true;
			return;
		}
		const net = this.state.net;
		const fi = this.state.freqIdx;
		const key = `${this.version}|${net}|${fi}`;
		let a = this.cache.get(key);
		if (!a) {
			this.busy = true;
			this.state.busy = true;
			this.render();
			try {
				a = await this.engine.analyze(net, { freq: FREQS[fi], maxNodes: this.opts.maxNodes ?? 128 });
				this.cache.set(key, a);
			}
			catch (e) {
				this.state.message = `分析失败：${(e as Error).message}`;
			}
			finally {
				this.busy = false;
				this.state.busy = false;
			}
			if (this.queued) {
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
		this.analysis = a;
		this.state.analysis = a;
		if (!sameNet || this.state.plane >= a.planes.length) {
			let best = 0;
			a.planes.forEach((p, i) => {
				if (p.returnPathMm > a!.planes[best].returnPathMm) best = i;
			});
			this.state.plane = best;
		}
		if (!a.ok) this.state.message = a.warnings[0] ?? a.issues[0]?.message ?? '该网络无法求解';
		else if (a.warnings.length) this.state.message = `⚠ ${a.warnings[0]}`;
		else this.state.message = '';
		this.overlay?.set(a, this.state.plane);
		this.render();
	}

	private async gotoIssue(iss: Issue): Promise<void> {
		await locate(iss.x, iss.y, 4, iss.trackId);
		// 定位会改变视图：等编辑器完成后重新测量
		setTimeout(() => void this.host.measure(), 150);
	}
}
