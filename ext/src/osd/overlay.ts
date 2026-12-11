/**
 * 画布叠加（默认显示方式）：一张盖在 PCB 画布正上方的透明 canvas，放在 PCB 页面里，不拦截鼠标。
 * 每帧从 PcbView 读取视图变换（约 0.3 ms），把回流热力图、流动的流线和标记画在板子对应位置上；
 * 只有视图变化、内容变化或动画到点（约 30 帧/秒）时才重画。
 * 不向工程写入任何东西、不切换图层、不占撤销记录，可以边看边布线。
 */
import type { NetAnalysis } from '../../../core/src/analyze.ts';
import { heatBitmap, buildStreamlines, SEV_COLOR, type Streamline } from '../shared/viz.ts';
import { sameXf, type PcbView, type ViewXf } from './view.ts';
import type { Fix } from '../../../core/src/optimize.ts';

export interface OverlayStats {
	/** 最近一次重画耗时（ms） */
	ms: number;
	/** 最近 2 秒的重画次数 / 秒 */
	fps: number;
}

/** 流动虚线：短划 + 间隔（px）、前进速度（px/ms） */
const DASH = [6, 10];
const DASH_SPEED = 0.03;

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
		if (a && a.grid.nx) this.paint(a, xf, t);
		const now = performance.now();
		this.draws.push(now);
		while (this.draws.length && now - this.draws[0] > 2000) this.draws.shift();
		this.stats = { ms: now - t0, fps: this.draws.length / 2 };
	}

	private paint(a: NetAnalysis, xf: ViewXf, t: number): void {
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
		if (Math.max(qx0, qx1) < 0 || Math.min(qx0, qx1) > cw || Math.max(qy0, qy1) < 0 || Math.min(qy0, qy1) > ch) return;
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
		// 问题编号（与控制条里的列表编号一致）
		a.issues.forEach((iss, i) => {
			if (iss.severity === 'low') return;
			const [px, py] = S(iss.x, iss.y);
			ctx.beginPath();
			ctx.arc(px, py, 9, 0, Math.PI * 2);
			ctx.fillStyle = SEV_COLOR[iss.severity];
			ctx.fill();
			ctx.strokeStyle = 'rgba(0,0,0,0.6)';
			ctx.lineWidth = 1;
			ctx.stroke();
			ctx.fillStyle = '#111';
			ctx.font = 'bold 11px system-ui, sans-serif';
			ctx.textAlign = 'center';
			ctx.textBaseline = 'middle';
			ctx.fillText(String(i + 1), px, py + 0.5);
		});
		ctx.globalAlpha = 1;
		if (this.fixes.length) this.paintFixes(S, pxPerMm);
	}

	/** 建议补的电容 / 过孔：亮绿色虚线外形，缩得很小时外加一个定位圈 */
	private paintFixes(S: (x: number, y: number) => [number, number], pxPerMm: number): void {
		const { ctx } = this;
		const GREEN = '#39ff88';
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
					ctx.fillStyle = 'rgba(57,255,136,0.35)';
					ctx.fill();
					ctx.strokeStyle = GREEN;
					ctx.stroke();
				}
				poly(rect(f.x, f.y, 1.0, 0.5, f.rotation));
				ctx.fillStyle = 'rgba(57,255,136,0.18)';
				ctx.fill();
			}
			for (const v of f.kind === 'via' ? [f] : f.vias) {
				const [px, py] = S(v.x, v.y);
				ctx.beginPath();
				ctx.arc(px, py, Math.max(2.5, (v.diameter / 2) * pxPerMm), 0, Math.PI * 2);
				ctx.fillStyle = 'rgba(57,255,136,0.35)';
				ctx.fill();
				ctx.strokeStyle = GREEN;
				ctx.stroke();
			}
		}
	}
}
