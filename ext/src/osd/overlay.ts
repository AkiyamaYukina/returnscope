/**
 * 画布叠加（默认显示方式）：一张盖在 PCB 画布正上方的透明 canvas，放在 PCB 页面里，不拦截鼠标。
 * 每帧从 PcbView 读取视图变换（约 0.3 ms），把回流热力图、流动的流线和标记画在板子对应位置上；
 * 只有视图变化、内容变化或动画到点（约 30 帧/秒）时才重画。
 * 不向工程写入任何东西、不切换图层、不占撤销记录，可以边看边布线。
 *
 * 图上自带说明（面向新手，每张图都标注，不靠一次性的引导）：
 * 计算范围的左上角标明"哪层铜、什么频率"，每个问题点旁有一句话说明，建议补的元件旁写明补什么，
 * 左下角常驻图例。
 */
import type { IssueKind, NetAnalysis } from '../../../core/src/analyze.ts';
import { heatBitmap, buildStreamlines, osdColor, SEV_COLOR, type Streamline } from '../shared/viz.ts';
import { ISSUE_TEXT, LEGEND, signalClass } from '../shared/explain.ts';
import { sameXf, type PcbView, type ViewXf } from './view.ts';
import type { Fix } from '../../../core/src/optimize.ts';

export interface OverlayStats {
	/** 最近一次重画耗时（ms） */
	ms: number;
	/** 最近 2 秒的重画次数 / 秒 */
	fps: number;
}

/** 建议补的元件（模拟、还没放到板上）用的颜色 */
const FIX_COLOR = '#ff5ad6';

/** 流动虚线：短划 + 间隔（px）、前进速度（px/ms） */
const DASH = [6, 10];
const DASH_SPEED = 0.03;
const FONT = '"Microsoft YaHei", system-ui, -apple-system, "Segoe UI", sans-serif';

/** 全板体检发现的问题点 */
export interface Spot {
	net: string;
	kind: IssueKind;
	severity: 'high' | 'medium' | 'low';
	x: number;
	y: number;
}

export interface OverlayLabels {
	/** 计算范围左上角的说明，例如"L2 GND 上的回流 · 高频极限" */
	caption: string;
	/** 正在预览修复后的结果 */
	preview: boolean;
	/** 左下角图例 */
	legend: boolean;
}

export class Overlay {
	readonly el: HTMLCanvasElement;
	opacity = 0.75;
	animate = true;
	stats: OverlayStats = { ms: 0, fps: 0 };
	private ctx: CanvasRenderingContext2D;
	private view: PcbView;
	private a: NetAnalysis | null = null;
	private plane = 0;
	private heat: HTMLCanvasElement | null = null;
	private streams: Streamline[] = [];
	private raf = 0;
	private running = false;
	private busy = false;
	private dirty = true;
	private xf: ViewXf | null = null;
	private lastAnim = 0;
	private sizeKey = '';
	private dpr = 1;
	private draws: number[] = [];
	private fixes: Fix[] = [];
	private labels: OverlayLabels = { caption: '', preview: false, legend: true };
	private spots: Spot[] = [];
	private spotNet = '';

	constructor(view: PcbView) {
		this.view = view;
		this.el = view.doc.createElement('canvas');
		this.el.id = 'returnscope-overlay';
		this.el.style.cssText = 'position:fixed;left:0;top:0;pointer-events:none;z-index:5;display:none;';
		this.ctx = this.el.getContext('2d')!;
	}

	mount(): void {
		this.view.doc.getElementById('returnscope-overlay')?.remove();
		this.view.doc.body.appendChild(this.el);
		this.running = true;
		const loop = (t: number): void => {
			if (!this.running) return;
			this.raf = this.view.win.requestAnimationFrame(loop);
			void this.tick(t);
		};
		this.raf = this.view.win.requestAnimationFrame(loop);
	}

	unmount(): void {
		this.running = false;
		try {
			this.view.win.cancelAnimationFrame(this.raf);
		}
		catch { /* 页面已销毁 */ }
		this.el.remove();
	}

	get alive(): boolean {
		return this.running && this.view.alive;
	}

	/** 挂在哪个 PCB 页面上（换了标签页时控制器据此重新挂接） */
	get frame(): HTMLIFrameElement {
		return this.view.frame;
	}

	set(a: NetAnalysis | null, plane: number): void {
		this.a = a;
		this.plane = plane;
		this.heat = null;
		this.streams = [];
		if (a) {
			const bm = heatBitmap(a, plane, 'osd');
			if (bm) {
				const cv = this.view.doc.createElement('canvas');
				cv.width = bm.w;
				cv.height = bm.h;
				const g = cv.getContext('2d')!;
				const img = g.createImageData(bm.w, bm.h);
				img.data.set(bm.data);
				g.putImageData(img, 0, 0);
				this.heat = cv;
			}
			this.streams = buildStreamlines(a, plane, 220);
		}
		this.dirty = true;
	}

	invalidate(): void {
		this.dirty = true;
	}

	/** 全板体检的问题点；current 网络自己的问题由详细视图画，这里跳过 */
	setSpots(spots: Spot[] | null, current: string): void {
		this.spots = spots ?? [];
		this.spotNet = current;
		this.dirty = true;
	}

	setLabels(l: Partial<OverlayLabels>): void {
		this.labels = { ...this.labels, ...l };
		this.dirty = true;
	}

	/** 修复建议的虚影（建议补的电容 / 过孔位置） */
	setFixes(f: Fix[] | null): void {
		this.fixes = f ?? [];
		this.dirty = true;
	}

	private hide(): void {
		if (this.el.style.display !== 'none') {
			this.el.style.display = 'none';
			this.sizeKey = '';
		}
	}

	/** 叠加层与 PCB 画布同位同大小（按设备像素密度渲染，线条清晰） */
	private syncSize(): boolean {
		const r = this.view.canvas.getBoundingClientRect();
		const dpr = Math.min(2, this.view.win.devicePixelRatio || 1);
		const key = `${r.left},${r.top},${r.width},${r.height},${dpr}`;
		if (key === this.sizeKey) return false;
		this.sizeKey = key;
		this.dpr = dpr;
		this.el.style.left = `${r.left}px`;
		this.el.style.top = `${r.top}px`;
		this.el.style.width = `${r.width}px`;
		this.el.style.height = `${r.height}px`;
		this.el.width = Math.max(1, Math.round(r.width * dpr));
		this.el.height = Math.max(1, Math.round(r.height * dpr));
		this.el.style.display = 'block';
		return true;
	}

	private async tick(t: number): Promise<void> {
		if (this.busy) return;
		if (!this.view.visible) {
			this.hide();
			return;
		}
		this.busy = true;
		try {
			// 服务按微任务返回：结果在本帧绘制前就到，叠加层与编辑器的画面落在同一帧
			const xf = await this.view.transform();
			if (!xf || !this.running) {
				this.hide();
				return;
			}
			const resized = this.syncSize();
			const moved = !sameXf(xf, this.xf);
			this.xf = xf;
			const animDue = this.animate && this.streams.length > 0 && t - this.lastAnim >= 33;
			if (resized || moved || this.dirty || animDue) {
				this.lastAnim = t;
				this.dirty = false;
				this.draw(xf, t);
			}
		}
		catch {
			// 画布在这一帧里被销毁等：这一帧不画，下一帧再试（alive 为假时控制器会重新挂接）
		}
		finally {
			this.busy = false;
		}
	}

	private draw(xf: ViewXf, t: number): void {
		const t0 = performance.now();
		const { ctx, el } = this;
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.clearRect(0, 0, el.width, el.height);
		ctx.globalAlpha = 1;
		const a = this.a;
		let drew = false;
		if (this.spots.length) drew = this.paintSpots(xf, el.width / this.dpr, el.height / this.dpr);
		if (a && a.grid.nx) drew = this.paint(a, xf, t) || drew;
		if (drew && this.labels.legend) this.paintLegend(el.height / this.dpr);
		const now = performance.now();
		this.draws.push(now);
		while (this.draws.length && now - this.draws[0] > 2000) this.draws.shift();
		this.stats = { ms: now - t0, fps: this.draws.length / 2 };
	}

	private paint(a: NetAnalysis, xf: ViewXf, t: number): boolean {
		const { ctx, el, dpr } = this;
		const g = a.grid;
		const w = (g.nx - 1) * g.d;
		const h = (g.ny - 1) * g.d;
		const S = (x: number, y: number): [number, number] => [xf.ax * x + xf.bx, xf.ay * y + xf.by];
		const [qx0, qy0] = S(g.x0, g.y0 + h);
		const [qx1, qy1] = S(g.x0 + w, g.y0);
		const cw = el.width / dpr;
		const ch = el.height / dpr;
		// 分析区域完全在视野外：不画
		if (Math.max(qx0, qx1) < 0 || Math.min(qx0, qx1) > cw || Math.max(qy0, qy1) < 0 || Math.min(qy0, qy1) > ch) return false;
		const pxPerMm = Math.abs(xf.ax);

		ctx.globalAlpha = this.opacity;
		if (this.heat) {
			// 在毫米坐标系里画位图：第 0 行是 y 最大的一行；翻转板子（X 镜像）时自动跟着镜像
			ctx.setTransform(dpr * xf.ax, 0, 0, dpr * xf.ay, dpr * xf.bx, dpr * xf.by);
			ctx.translate(g.x0, g.y0 + h);
			ctx.scale(1, -1);
			ctx.imageSmoothingEnabled = true;
			ctx.imageSmoothingQuality = 'high';
			ctx.drawImage(this.heat, 0, 0, w, h);
		}
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		// 分析区域边界（细虚线）
		ctx.strokeStyle = 'rgba(255,255,255,0.35)';
		ctx.lineWidth = 1;
		ctx.setLineDash([4, 4]);
		ctx.lineDashOffset = 0;
		ctx.strokeRect(Math.min(qx0, qx1), Math.min(qy0, qy1), Math.abs(qx1 - qx0), Math.abs(qy1 - qy0));
		ctx.setLineDash([]);
		const regionTop = Math.min(qy0, qy1);
		const regionLeft = Math.min(qx0, qx1);

		// 流线：深色描边 + 白色流动虚线；缩得很小时（< 2 px/mm）流线挤成一团，不画
		if (this.streams.length && pxPerMm >= 2) {
			ctx.lineCap = 'round';
			ctx.lineJoin = 'round';
			const off = this.animate ? -((t * DASH_SPEED) % (DASH[0] + DASH[1])) : 0;
			for (const st of this.streams) {
				ctx.beginPath();
				let [px, py] = S(st.pts[0], st.pts[1]);
				ctx.moveTo(px, py);
				for (let i = 2; i < st.pts.length; i += 2) {
					const [x, y] = S(st.pts[i], st.pts[i + 1]);
					// 屏幕上不足 1.5 px 的折线段合并，点数随缩放自适应
					if (Math.abs(x - px) + Math.abs(y - py) < 1.5 && i < st.pts.length - 2) continue;
					ctx.lineTo(x, y);
					px = x;
					py = y;
				}
				const strength = Math.min(1, 1 + Math.log10(st.s) / 2);
				ctx.setLineDash([]);
				ctx.strokeStyle = `rgba(0,0,0,${(0.35 * strength).toFixed(2)})`;
				ctx.lineWidth = 2.6;
				ctx.stroke();
				ctx.setLineDash(DASH);
				ctx.lineDashOffset = off;
				ctx.strokeStyle = `rgba(255,255,255,${(0.35 + 0.6 * strength).toFixed(2)})`;
				ctx.lineWidth = 1.3;
				ctx.stroke();
			}
			ctx.setLineDash([]);
		}

		ctx.globalAlpha = Math.min(1, this.opacity + 0.25);
		// 本网络走线：白色细描边，标出"信号在哪"
		ctx.strokeStyle = 'rgba(255,255,255,0.9)';
		ctx.lineWidth = 1.2;
		ctx.beginPath();
		for (const tr of a.traces) {
			if (!tr.current) continue;
			const [ax, ay] = S(tr.x1, tr.y1);
			const [bx, by] = S(tr.x2, tr.y2);
			ctx.moveTo(ax, ay);
			ctx.lineTo(bx, by);
		}
		ctx.stroke();
		// 回流注入点（青）/ 换层转移点（绿）
		const pl = a.planes[this.plane];
		for (const s of a.sources) {
			if (!pl || s.layerId !== pl.layerId) continue;
			const [px, py] = S(s.x, s.y);
			const r = Math.max(4, 7 * Math.sqrt(Math.min(1, Math.abs(s.current))));
			ctx.beginPath();
			ctx.arc(px, py, r, 0, Math.PI * 2);
			ctx.strokeStyle = 'rgba(0,0,0,0.5)';
			ctx.lineWidth = 3.4;
			ctx.stroke();
			ctx.strokeStyle = s.kind === 'transfer' ? '#2ed573' : '#70f0ff';
			ctx.lineWidth = 2;
			ctx.stroke();
		}
		ctx.globalAlpha = 1;
		const placed: Array<[number, number, number, number]> = [];
		// 计算范围左上角的说明先占住位置，问题说明避开它
		const cap = this.labels.preview ? `模拟：假设补上建议的元件（板子还没改） · ${this.labels.caption}` : this.labels.caption;
		const capX = Math.max(4, Math.min(regionLeft, cw - 8));
		const capY = Math.max(22, regionTop) - 21;
		if (cap) {
			ctx.font = `11.5px ${FONT}`;
			placed.push([capX, capY, Math.ceil(ctx.measureText(cap).width) + 14, 21]);
		}
		// 问题点：编号圆点（与控制条列表一致）+ 一句话说明
		a.issues.forEach((iss, i) => {
			if (iss.severity === 'low') return;
			const [px, py] = S(iss.x, iss.y);
			if (px < -20 || py < -20 || px > cw + 20 || py > ch + 20) return;
			const c = SEV_COLOR[iss.severity];
			this.callout(px, py, `${i + 1}  ${ISSUE_TEXT[iss.kind]?.short ?? iss.kind}`, c, placed, cw, ch, 9);
			ctx.beginPath();
			ctx.arc(px, py, 9, 0, Math.PI * 2);
			ctx.fillStyle = c;
			ctx.fill();
			ctx.strokeStyle = 'rgba(0,0,0,0.6)';
			ctx.lineWidth = 1;
			ctx.stroke();
			ctx.fillStyle = '#111';
			ctx.font = `bold 11px ${FONT}`;
			ctx.textAlign = 'center';
			ctx.textBaseline = 'middle';
			ctx.fillText(String(i + 1), px, py + 0.5);
		});
		if (this.fixes.length) this.paintFixes(S, pxPerMm, placed, cw, ch);
		// 计算范围左上角：哪层铜、什么频率（预览修复后时醒目提示）
		if (cap) this.tag(capX, capY, cap, this.labels.preview ? FIX_COLOR : 'rgba(255,255,255,0.25)', this.labels.preview ? '#ffe3f7' : '#cfd8e3', 11.5);
		return true;
	}

	/** 全板问题点：带白边的小圆点；低速信号和电源走线的点画小、画淡；放大后写网络名（互相避让，放不下就不写） */
	private paintSpots(xf: ViewXf, cw: number, ch: number): boolean {
		const { ctx, dpr } = this;
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.globalAlpha = 1;
		ctx.setLineDash([]);
		const pxPerMm = Math.abs(xf.ax);
		const sev = { high: 2, medium: 1, low: 0 } as const;
		const minor = (net: string): boolean => {
			const c = signalClass(net);
			return c === 'slow' || c === 'power';
		};
		const vis = this.spots
			.filter((s) => s.severity !== 'low' && s.net !== this.spotNet)
			.map((s) => ({ s, minor: minor(s.net), px: xf.ax * s.x + xf.bx, py: xf.ay * s.y + xf.by }))
			.filter(({ px, py }) => px > -10 && py > -10 && px < cw + 10 && py < ch + 10)
			// 先画次要的，重要的压在上面
			.sort((p, q) => Number(q.minor) - Number(p.minor) || sev[p.s.severity] - sev[q.s.severity]);
		for (const { s, minor: m, px, py } of vis) {
			ctx.globalAlpha = m ? 0.55 : 1;
			ctx.beginPath();
			ctx.arc(px, py, m ? 3.8 : 5.5, 0, Math.PI * 2);
			ctx.fillStyle = SEV_COLOR[s.severity];
			ctx.fill();
			ctx.strokeStyle = 'rgba(255,255,255,0.95)';
			ctx.lineWidth = m ? 1 : 1.5;
			ctx.stroke();
		}
		ctx.globalAlpha = 1;
		if (pxPerMm >= 8) {
			const placed: Array<[number, number, number, number]> = [];
			const named = new Set<string>();
			ctx.font = `11px ${FONT}`;
			ctx.textAlign = 'left';
			ctx.textBaseline = 'middle';
			// 重要的先占位置：严重 > 注意，高速/其他 > 低速/电源
			for (const { s, minor: m, px, py } of [...vis].reverse()) {
				if (m && pxPerMm < 16) continue;
				const key = `${s.net}@${Math.round(px / 60)},${Math.round(py / 30)}`;
				if (named.has(key)) continue;
				const text = `${s.net} · ${ISSUE_TEXT[s.kind]?.short ?? ''}`;
				const w = Math.ceil(ctx.measureText(text).width) + 8;
				const r: [number, number, number, number] = [px + 8, py - 8, w, 16];
				if (placed.some(([X, Y, W, H]) => r[0] < X + W + 2 && r[0] + r[2] + 2 > X && r[1] < Y + H + 1 && r[1] + r[3] + 1 > Y)) continue;
				placed.push(r);
				named.add(key);
				ctx.globalAlpha = m ? 0.7 : 1;
				ctx.fillStyle = 'rgba(13,17,23,0.8)';
				ctx.beginPath();
				ctx.roundRect(r[0], r[1], r[2], r[3], 4);
				ctx.fill();
				ctx.fillStyle = '#e6edf3';
				ctx.fillText(text, r[0] + 4, py + 0.5);
			}
			ctx.globalAlpha = 1;
		}
		return vis.length > 0;
	}

	/** 圆角文字标签，返回宽高 */
	private tag(x: number, y: number, text: string, border: string, color = '#fff', size = 12): [number, number] {
		const { ctx } = this;
		ctx.font = `${size}px ${FONT}`;
		const w = Math.ceil(ctx.measureText(text).width) + 14;
		const h = Math.round(size + 9);
		ctx.beginPath();
		ctx.roundRect(x, y, w, h, 5);
		ctx.fillStyle = 'rgba(13,17,23,0.86)';
		ctx.fill();
		ctx.strokeStyle = border;
		ctx.lineWidth = 1;
		ctx.stroke();
		ctx.fillStyle = color;
		ctx.textAlign = 'left';
		ctx.textBaseline = 'middle';
		ctx.fillText(text, x + 7, y + h / 2 + 0.5);
		return [w, h];
	}

	/** 带引线的说明标签：放在点的右上方，与已放的标签重叠时往下错开，不出画布 */
	private callout(px: number, py: number, text: string, color: string, placed: Array<[number, number, number, number]>, cw: number, ch: number, r: number): void {
		const { ctx } = this;
		ctx.font = `12px ${FONT}`;
		const w = Math.ceil(ctx.measureText(text).width) + 14;
		const h = 21;
		let x = px + r + 14;
		let y = py - r - h - 6;
		if (x + w > cw - 4) x = px - r - 14 - w;
		x = Math.max(4, x);
		y = Math.max(4, Math.min(y, ch - h - 4));
		const hit = (): boolean => placed.some(([X, Y, W, H]) => x < X + W + 4 && x + w + 4 > X && y < Y + H + 3 && y + h + 3 > Y);
		for (let k = 0; k < 12 && hit(); k++) y += h + 4;
		placed.push([x, y, w, h]);
		ctx.beginPath();
		ctx.moveTo(px, py);
		ctx.lineTo(x < px ? x + w : x, y + h / 2);
		ctx.strokeStyle = 'rgba(0,0,0,0.55)';
		ctx.lineWidth = 3;
		ctx.stroke();
		ctx.strokeStyle = color;
		ctx.lineWidth = 1.2;
		ctx.stroke();
		this.tag(x, y, text, color);
	}

	/** 左下角常驻图例：说明颜色、线条、圆圈各代表什么 */
	private paintLegend(ch: number): void {
		const { ctx } = this;
		const items = LEGEND.filter((it) => (it.key !== 'fix' || this.fixes.length) && (it.key !== 'spot' || this.spots.length));
		const pad = 9;
		const lh = 19;
		ctx.font = `11.5px ${FONT}`;
		const w = Math.max(226, Math.ceil(Math.max(...items.map((it) => ctx.measureText(it.text).width))) + 38 + pad * 2);
		const h = pad * 2 + 20 + items.length * lh;
		// 画布四周压着标尺（左、上）和图层栏（下），留出边距
		const x0 = 30;
		const y0 = ch - h - 50;
		ctx.globalAlpha = 1;
		ctx.beginPath();
		ctx.roundRect(x0, y0, w, h, 8);
		ctx.fillStyle = 'rgba(13,17,23,0.84)';
		ctx.fill();
		ctx.strokeStyle = 'rgba(255,255,255,0.14)';
		ctx.lineWidth = 1;
		ctx.stroke();
		ctx.fillStyle = '#fff';
		ctx.font = `bold 12px ${FONT}`;
		ctx.textAlign = 'left';
		ctx.textBaseline = 'middle';
		ctx.fillText('图例', x0 + pad, y0 + pad + 8);
		ctx.fillStyle = '#7d8a97';
		ctx.font = `11px ${FONT}`;
		ctx.fillText('点控制条上的 ? 看说明，⚙ 里可关闭', x0 + pad + 32, y0 + pad + 8);
		items.forEach((it, k) => {
			const cy = y0 + pad + 20 + k * lh + lh / 2;
			const ix = x0 + pad;
			ctx.setLineDash([]);
			switch (it.key) {
				case 'heat': {
					const gr = ctx.createLinearGradient(ix, 0, ix + 28, 0);
					for (const u of [0, 0.3, 0.6, 0.85, 1]) {
						const [r, g, b] = osdColor(u);
						gr.addColorStop(u, `rgb(${r},${g},${b})`);
					}
					ctx.fillStyle = gr;
					ctx.beginPath();
					ctx.roundRect(ix, cy - 4, 28, 8, 3);
					ctx.fill();
					break;
				}
				case 'flow':
				case 'trace':
					ctx.beginPath();
					ctx.moveTo(ix, cy);
					ctx.lineTo(ix + 28, cy);
					ctx.strokeStyle = '#fff';
					ctx.lineWidth = it.key === 'flow' ? 1.5 : 2;
					if (it.key === 'flow') ctx.setLineDash([5, 4]);
					ctx.stroke();
					ctx.setLineDash([]);
					if (it.key === 'flow') {
						ctx.beginPath();
						ctx.moveTo(ix + 24, cy - 3.5);
						ctx.lineTo(ix + 29, cy);
						ctx.lineTo(ix + 24, cy + 3.5);
						ctx.stroke();
					}
					break;
				default: {
					ctx.beginPath();
					ctx.arc(ix + 14, cy, 6, 0, Math.PI * 2);
					if (it.key === 'frame') {
						ctx.setLineDash([4, 3]);
						ctx.strokeStyle = 'rgba(255,255,255,0.6)';
						ctx.lineWidth = 1;
						ctx.strokeRect(ix + 2, cy - 6, 24, 12);
						ctx.setLineDash([]);
					}
					else if (it.key === 'issue') {
						for (const [dx, c] of [[8, SEV_COLOR.high], [21, SEV_COLOR.medium]] as const) {
							ctx.beginPath();
							ctx.arc(ix + dx, cy, 5.5, 0, Math.PI * 2);
							ctx.fillStyle = c;
							ctx.fill();
						}
					}
					else if (it.key === 'spot') {
						ctx.beginPath();
						ctx.arc(ix + 14, cy, 5, 0, Math.PI * 2);
						ctx.fillStyle = SEV_COLOR.high;
						ctx.fill();
						ctx.strokeStyle = '#fff';
						ctx.lineWidth = 1.5;
						ctx.stroke();
					}
					else {
						ctx.strokeStyle = it.key === 'term' ? '#70f0ff' : it.key === 'xfer' ? '#2ed573' : FIX_COLOR;
						ctx.lineWidth = 2;
						if (it.key === 'fix') ctx.setLineDash([3, 2]);
						ctx.stroke();
						ctx.setLineDash([]);
					}
				}
			}
			ctx.fillStyle = '#d7dee7';
			ctx.font = `11.5px ${FONT}`;
			ctx.textAlign = 'left';
			ctx.textBaseline = 'middle';
			ctx.fillText(it.text, ix + 38, cy + 0.5);
		});
	}

	/** 建议补的电容 / 过孔：品红虚线外形（还没放到板上，不用绿色以免看成"已经好了"），缩得很小时外加一个定位圈 */
	private paintFixes(S: (x: number, y: number) => [number, number], pxPerMm: number, placed: Array<[number, number, number, number]>, cw: number, ch: number): void {
		const { ctx } = this;
		const GREEN = FIX_COLOR;
		const poly = (pts: Array<[number, number]>): void => {
			ctx.beginPath();
			pts.forEach(([x, y], k) => {
				const [px, py] = S(x, y);
				if (k) ctx.lineTo(px, py);
				else ctx.moveTo(px, py);
			});
			ctx.closePath();
		};
		const rect = (cx: number, cy: number, w: number, h: number, deg: number): Array<[number, number]> => {
			const c = Math.cos((deg * Math.PI) / 180);
			const s = Math.sin((deg * Math.PI) / 180);
			return [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]].map(([u, v]) => [cx + u * c - v * s, cy + u * s + v * c] as [number, number]);
		};
		ctx.lineWidth = 1.5;
		for (const f of this.fixes) {
			const [cx, cy] = S(f.x, f.y);
			ctx.setLineDash([]);
			ctx.strokeStyle = 'rgba(0,0,0,0.6)';
			ctx.lineWidth = 3;
			const ring = Math.max(10, 1.4 * pxPerMm);
			ctx.beginPath();
			ctx.arc(cx, cy, ring, 0, Math.PI * 2);
			ctx.stroke();
			ctx.strokeStyle = GREEN;
			ctx.lineWidth = 1.5;
			ctx.setLineDash([4, 3]);
			ctx.stroke();
			ctx.setLineDash([]);
			if (f.kind === 'cap') {
				for (const p of f.pads) {
					poly(rect(p.x, p.y, 0.6, 0.5, f.rotation));
					ctx.fillStyle = 'rgba(255,90,214,0.35)';
					ctx.fill();
					ctx.strokeStyle = GREEN;
					ctx.stroke();
				}
				poly(rect(f.x, f.y, 1.0, 0.5, f.rotation));
				ctx.fillStyle = 'rgba(255,90,214,0.18)';
				ctx.fill();
			}
			for (const v of f.kind === 'via' ? [f] : f.vias) {
				const [px, py] = S(v.x, v.y);
				ctx.beginPath();
				ctx.arc(px, py, Math.max(2.5, (v.diameter / 2) * pxPerMm), 0, Math.PI * 2);
				ctx.fillStyle = 'rgba(255,90,214,0.35)';
				ctx.fill();
				ctx.strokeStyle = GREEN;
				ctx.lineWidth = 1.5;
				ctx.stroke();
			}
			const what = f.kind === 'cap'
				? `补 0402 100nF：${f.layer === 2 ? '底层' : '顶层'}，一脚 ${f.pads[0]?.net ?? ''} 一脚 ${f.pads[1]?.net ?? ''}`
				: `补 ${f.net} 过孔 ${f.diameter.toFixed(2)}/${f.drill.toFixed(2)} mm`;
			this.callout(cx, cy, what, GREEN, placed, cw, ch, ring);
		}
	}
}
