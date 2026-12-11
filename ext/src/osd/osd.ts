/**
 * OSD 控制器：跟随画布选中的走线，后台求解回流分布，并把结果画到 PCB 上。三种显示方式：
 *   - 叠加（overlay.ts + view.ts，默认）：PCB 画布正上方的透明图层，按编辑器的视图变换逐帧对齐；
 *     平滑彩色热力图 + 流动的流线，不写工程、不切图层、不占撤销记录，可以边看边布线
 *   - 彩色图（image.ts）：文档层上的一张彩色热力图图片，由编辑器渲染；查看期间当前层是文档层
 *   - 等值区（native.ts）：顶层装配层上的单色嵌套等值区域，由编辑器渲染；不改变当前层
 * 叠加方式依赖编辑器内部的坐标换算服务；不可用时（编辑器改版）自动改用彩色图。
 */
import type { NetAnalysis, Issue } from '../../../core/src/analyze.ts';
import type { BoardModel } from '../../../core/src/board.ts';
import { Engine } from '../panel/engine.ts';
import { extractBoard, readSelection, locate } from '../panel/extract.ts';
import { FREQS, FREQ_LABEL } from '../shared/viz.ts';
import { NativeLayer } from './native.ts';
import { ImageLayer } from './image.ts';
import { Overlay } from './overlay.ts';
import { PcbView } from './view.ts';
import { Hud, type HudState, type OsdMode } from './hud.ts';

const EVT_SELECT = 'returnscope-osd-select';
const EVT_CHANGE = 'returnscope-osd-change';

export interface OsdOptions {
	/** 打开详细面板（独立窗口）的回调；开发调试时可不提供 */
	openPanel?: () => void;
	maxNodes?: number;
}

/** 当前可见的 PCB 编辑区（只用来摆放控制条） */
function findPcbFrame(): HTMLIFrameElement | null {
	const frames = Array.from(document.querySelectorAll('iframe')).filter((f) => {
		if (!/entry=pcb/.test(f.src)) return false;
		const r = f.getBoundingClientRect();
		return r.width > 50 && r.height > 50;
	});
	return frames[0] ?? null;
}

export class Osd {
	enabled = false;
	readonly native = new NativeLayer();
	readonly image = new ImageLayer();
	private overlay: Overlay | null = null;
	private hud: Hud | null = null;
	private switching: Promise<void> = Promise.resolve();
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
	state: HudState = { net: '', analysis: null, plane: 0, freqIdx: FREQS.length - 1, mode: 'overlay', transparency: 25, animate: true, legend: true, busy: false, message: '', drawInfo: '', fix: { available: false, busy: false, report: null, preview: false }, scan: { busy: false, done: 0, total: 0, current: '', rows: null, show: true, stale: false } };

	constructor(opts: OsdOptions = {}) {
		this.opts = opts;
	}

	async enable(): Promise<{ ok: boolean; reason?: string }> {
		if (this.enabled) return { ok: true };
		const doc = await eda.dmt_SelectControl.getCurrentDocumentInfo();
		if (!doc || Number(doc.documentType) !== 3) return { ok: false, reason: '请先打开并切换到一个 PCB 文档' };
		this.engine ??= new Engine(true);
		await this.beginRenderer(this.state.mode);
		this.hud = new Hud({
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
			onTransparency: (v) => {
				this.state.transparency = v;
				if (this.state.mode === 'overlay') {
					if (this.overlay) {
						this.overlay.opacity = 1 - v / 100;
						this.overlay.invalidate();
					}
				}
				else void (this.state.mode === 'color' ? this.image.setTransparency(v) : this.native.setTransparency(v));
				this.render();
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
			onRefresh: () => void this.reload(true),
			onPanel: () => this.opts.openPanel?.(),
			onClose: () => void this.disable(),
		});
		try {
			const frame = typeof document !== 'undefined' ? findPcbFrame() : null;
			this.hud.mount(frame?.parentElement ?? document.body, frame ? frame.getBoundingClientRect() : new DOMRect(260, 90, 800, 600));
		}
		catch { /* 没有控制条也能用：跟随选中照常工作 */ }
		this.enabled = true;
		this.bindHostEvents();
		// 叠加方式：刷新绘制读数；PCB 页面被重建（关闭重开文档等）时重新挂接
		this.timers.push(window.setInterval(() => {
			if (!this.enabled || this.state.mode !== 'overlay' || document.hidden) return;
			if (this.overlay && !this.overlay.alive) void this.reattachOverlay();
			if (this.analysis) {
				this.state.drawInfo = this.overlayInfo();
				this.render();
			}
		}, 1000));
		this.render();
		await this.reload(false);
		const sel = await readSelection();
		if (sel.net) await this.selectNet(sel.net);
		else this.setMessage('在画布上点选一条走线，这里会显示它的回流路径');
		return { ok: true };
	}

	async disable(): Promise<void> {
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
		this.hud?.unmount();
		this.hud = null;
		await this.switching;
		this.overlay?.unmount();
		this.overlay = null;
		await this.native.end();
		await this.image.end();
	}

	private overlayInfo(): string {
		const s = this.overlay?.stats;
		return s ? `叠加 · ${s.ms.toFixed(1)} ms/次 · ${s.fps.toFixed(0)} 次/秒` : '';
	}

	private async endRenderer(mode: OsdMode): Promise<void> {
		if (mode === 'overlay') {
			this.overlay?.unmount();
			this.overlay = null;
		}
		else if (mode === 'color') await this.image.end();
		else await this.native.end();
	}

	/** 挂接画布叠加层；找不到编辑器的坐标换算服务时返回 false */
	private async attachOverlay(): Promise<boolean> {
		const view = PcbView.find();
		if (!view || !(await view.transform())) return false;
		this.overlay = new Overlay(view);
		this.overlay.opacity = 1 - this.state.transparency / 100;
		this.overlay.animate = this.state.animate;
		this.overlay.mount();
		this.overlay.set(this.shown(), this.state.plane);
		this.overlay.setFixes(this.state.fix.report?.fixes ?? null);
		this.overlay.setLabels(this.overlayLabels());
		this.pushSpots();
		return true;
	}

	private async reattachOverlay(): Promise<void> {
		this.overlay?.unmount();
		this.overlay = null;
		if (!(await this.attachOverlay())) this.setMessage('画布叠加暂时不可用，可切换到"彩色图"');
	}

	private async beginRenderer(mode: OsdMode): Promise<void> {
		if (mode === 'overlay') {
			if (await this.attachOverlay()) return;
			// 编辑器改版、内部服务不可用：退回彩色图
			this.state.mode = 'color';
			this.state.transparency = 20;
			this.state.message = '当前编辑器版本不支持画布叠加，已改用"彩色图"显示';
			await this.beginRenderer('color');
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

	/** 切换显示方式：先收掉当前的，再开另一种并重画 */
	setMode(mode: OsdMode): Promise<void> {
		this.switching = this.switching.then(async () => {
			if (!this.enabled || mode === this.state.mode) return;
			await this.endRenderer(this.state.mode);
			this.state.mode = mode;
			// 各方式的图层不同，透明度各用合适的默认值
			this.state.transparency = mode === 'overlay' ? 25 : mode === 'color' ? 20 : 45;
			await this.beginRenderer(mode);
			this.render();
			await this.draw();
		});
		return this.switching;
	}

	async toggle(): Promise<{ ok: boolean; reason?: string }> {
		if (this.enabled) {
			await this.disable();
			return { ok: true };
		}
		return this.enable();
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
		try {
			if (eda.pcb_Event.isEventListenerAlreadyExist(EVT_SELECT)) eda.pcb_Event.removeEventListener(EVT_SELECT);
			eda.pcb_Event.addMouseEventListener(EVT_SELECT, 'selected' as EPCB_MouseEventType, (_t, props) => {
				this.lastEvent = Date.now();
				const net = Array.isArray(props) ? props.find((p) => p?.net)?.net : undefined;
				if (net) void this.selectNet(net);
			});
			if (eda.pcb_Event.isEventListenerAlreadyExist(EVT_CHANGE)) eda.pcb_Event.removeEventListener(EVT_CHANGE);
			eda.pcb_Event.addPrimitiveEventListener(EVT_CHANGE, 'all', (_t, props) => {
				if (this.isOwnChange(props)) return;
				clearTimeout(this.reloadTimer);
				this.reloadTimer = window.setTimeout(() => void this.reload(true), 1200);
			});
		}
		catch { /* 事件接口不可用时靠下面的轮询 */ }
		// 兜底：轮询选中（事件接口为 BETA）；窗口在后台时不查
		this.timers.push(window.setInterval(async () => {
			if (!this.enabled || this.busy || document.hidden || Date.now() - this.lastEvent < 4000) return;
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
			// 叠加图形自己不参与分析：它在装配层上，本来就不在铜层数据里
			this.board = r.board;
			this.version++;
			this.cache.clear();
			this.nets = await this.engine.setBoard(r.board);
			this.clearFix();
			// 板子改了：体检结果保留（问题点位置基本不变），提示可能过时
			if (this.state.scan.rows && !this.state.scan.busy) this.state.scan.stale = true;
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
		this.pushSpots();
		return this.analyze();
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
		if (!sameNet) this.clearFix();
		this.analysis = a;
		this.state.analysis = a;
		this.state.fix.available = a.issues.some((i) => i.kind === 'no-return-via' || i.kind === 'far-return-via');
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
		this.render();
		await this.draw();
	}

	/** 全板体检：在后台逐网络计算（约几十秒），问题点标到画布上，控制条列出最差的网络 */
	async checkBoard(): Promise<void> {
		if (!this.engine || this.state.scan.busy) return;
		if (!this.board) await this.reload(false);
		if (!this.board) return;
		const version = this.version;
		this.state.scan = { busy: true, done: 0, total: this.nets.length, current: '', rows: [], show: this.state.scan.show, stale: false };
		this.hud?.toggle('board', true);
		this.render();
		let last = 0;
		try {
			const rows = await this.engine.scan({ freq: Infinity, maxNodes: 80 }, (done, total, net, row) => {
				if (version !== this.version || !this.enabled) return;
				const sc = this.state.scan;
				sc.done = done;
				sc.total = total;
				sc.current = net;
				if (row) sc.rows!.push(row);
				const now = performance.now();
				if (now - last > 300) {
					last = now;
					this.pushSpots();
					this.render();
				}
			});
			if (version === this.version) this.state.scan.rows = rows;
		}
		catch (e) {
			this.state.message = `全板体检失败：${(e as Error).message}`;
		}
		finally {
			this.state.scan.busy = false;
		}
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
		this.state.fix = { available: false, busy: false, report: null, preview: false };
		this.overlay?.setFixes(null);
	}

	/** 修复建议：后台搜索补电容/缝合过孔的位置并复算 ΔL，结果以虚影显示，可预览修复后的回流分布（不改工程） */
	async suggestFixes(): Promise<void> {
		if (!this.engine || !this.state.net || this.state.fix.busy) return;
		const net = this.state.net;
		const fi = this.state.freqIdx;
		this.state.fix.busy = true;
		this.render();
		try {
			const report = await this.engine.optimize(net, { freq: FREQS[fi], maxNodes: this.opts.maxNodes ?? 128 });
			if (this.state.net !== net || this.state.freqIdx !== fi) return;
			this.state.fix.report = report;
			this.state.fix.preview = report.fixes.length > 0;
		}
		catch (e) {
			this.state.message = `修复建议失败：${(e as Error).message}`;
		}
		finally {
			this.state.fix.busy = false;
		}
		await this.draw();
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
		const a = this.shown();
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
		this.render();
	}

	private async gotoIssue(iss: Issue): Promise<void> {
		await locate(iss.x, iss.y, 4, iss.trackId);
	}
}
