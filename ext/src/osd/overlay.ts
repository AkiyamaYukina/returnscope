/**
 * OSD 叠加层：一张盖在 PCB 画布正上方的透明 canvas（不拦截鼠标），
 * 按 HostView 测得的视图变换把回流热力图、流线和标记画在板子对应位置上。
 * 不向工程写入任何图元。
 */
import type { NetAnalysis } from '../../../core/src/analyze.ts';
import { heatBitmap, buildStreamlines, SEV_COLOR, type Streamline } from '../shared/viz.ts';
import type { HostView } from './host.ts';

export class Overlay {
	readonly el: HTMLCanvasElement;
	private ctx: CanvasRenderingContext2D;
	private host: HostView;
	private a: NetAnalysis | null = null;
	private plane = 0;
	private heat: HTMLCanvasElement | null = null;
	private streams: Streamline[] = [];
	private raf = 0;
	private dash = 0;
	private dirty = true;
	private lastRect = '';
	opacity = 0.75;
	showStreams = true;
	animate = true;
	showMarkers = true;

	constructor(host: HostView) {
		this.host = host;
		this.el = document.createElement('canvas');
		this.el.id = 'returnscope-osd';
		this.el.style.cssText = 'position:fixed;left:0;top:0;pointer-events:none;z-index:5;display:none;';
		this.ctx = this.el.getContext('2d')!;
	}

	mount(): void {
		const parent = this.host.frame?.parentElement ?? document.body;
		parent.appendChild(this.el);
		const loop = (): void => {
			this.raf = requestAnimationFrame(loop);
			this.tick();
		};
		this.raf = requestAnimationFrame(loop);
	}

	unmount(): void {
		cancelAnimationFrame(this.raf);
		this.el.remove();
	}

	set(a: NetAnalysis | null, plane: number): void {
		this.a = a;
		this.plane = plane;
		this.heat = null;
		this.streams = [];
		if (a) {
			const bm = heatBitmap(a, plane, 'osd');
			if (bm) {
				const cv = document.createElement('canvas');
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

	/** 立即同步位置并重绘（窗口在后台时动画帧不触发，测试与截图用） */
	renderNow(): boolean {
		this.lastRect = '';
		if (!this.syncRect()) return false;
		this.dirty = false;
		this.draw();
		return true;
	}

	/** 把叠加层摆到 PCB 画布正上方；画布不可见（切到其他标签页）时隐藏 */
	private syncRect(): boolean {
		const r = this.host.rect();
		if (!r || !this.host.visible) {
			if (this.el.style.display !== 'none') this.el.style.display = 'none';
			return false;
		}
		const dpr = window.devicePixelRatio || 1;
		const key = `${r.left},${r.top},${r.width},${r.height},${dpr}`;
		if (key !== this.lastRect) {
			this.lastRect = key;
			// 父容器若是 fixed/transform 的包含块，fixed 定位会相对它；用偏移量修正到视口坐标
			this.el.style.left = '0px';
			this.el.style.top = '0px';
			this.el.style.width = `${r.width}px`;
			this.el.style.height = `${r.height}px`;
			this.el.width = Math.round(r.width * dpr);
			this.el.height = Math.round(r.height * dpr);
			this.el.style.display = 'block';
			const now = this.el.getBoundingClientRect();
			this.el.style.left = `${r.left - now.left}px`;
			this.el.style.top = `${r.top - now.top}px`;
			this.dirty = true;
		}
		if (this.el.style.display === 'none') this.el.style.display = 'block';
		return true;
	}

	private tick(): void {
		if (!this.syncRect()) return;
		const animating = this.animate && this.showStreams && this.streams.length > 0 && !!this.host.view;
		if (animating) this.dash = (this.dash + 0.5) % 1000;
		if (this.dirty || animating) {
			this.dirty = false;
			this.draw();
		}
	}

	private draw(): void {
		const { ctx, el, host } = this;
		const dpr = window.devicePixelRatio || 1;
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.clearRect(0, 0, el.width, el.height);
		const a = this.a;
		if (!a || !host.view || !a.grid.nx) return;
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.globalAlpha = this.opacity;
		const g = a.grid;
		const w = (g.nx - 1) * g.d;
		const h = (g.ny - 1) * g.d;
		const k = host.pxPerMm;
		const [x0, y0] = host.toScreen(g.x0, g.y0 + h);
		if (this.heat) {
			ctx.imageSmoothingEnabled = true;
			ctx.imageSmoothingQuality = 'high';
			ctx.drawImage(this.heat, x0, y0, w * k, h * k);
		}
		// 计算区域边界（细虚线），提示热力图的范围
		ctx.strokeStyle = 'rgba(255,255,255,0.35)';
		ctx.lineWidth = 1;
		ctx.setLineDash([4, 4]);
		ctx.strokeRect(x0, y0, w * k, h * k);
		ctx.setLineDash([]);
		// 流线：深色描边 + 白色流动虚线，在红色铜皮上也清晰
		if (this.showStreams) {
			ctx.lineCap = 'round';
			ctx.lineJoin = 'round';
			for (const st of this.streams) {
				ctx.beginPath();
				const [sx, sy] = host.toScreen(st.pts[0], st.pts[1]);
				ctx.moveTo(sx, sy);
				for (let i = 2; i < st.pts.length; i += 2) {
					const [px, py] = host.toScreen(st.pts[i], st.pts[i + 1]);
					ctx.lineTo(px, py);
				}
				const strength = Math.min(1, 1 + Math.log10(st.s) / 2);
				ctx.setLineDash([]);
				ctx.strokeStyle = `rgba(0,0,0,${(0.35 * strength).toFixed(2)})`;
				ctx.lineWidth = 2.6;
				ctx.stroke();
				ctx.setLineDash([6, 10]);
				ctx.lineDashOffset = -this.dash;
				ctx.strokeStyle = `rgba(255,255,255,${(0.35 + 0.6 * strength).toFixed(2)})`;
				ctx.lineWidth = 1.3;
				ctx.stroke();
			}
			ctx.setLineDash([]);
		}
		if (!this.showMarkers) return;
		ctx.globalAlpha = Math.min(1, this.opacity + 0.25);
		// 本网络走线：白色细描边，标出"信号在哪"
		ctx.strokeStyle = 'rgba(255,255,255,0.9)';
		ctx.lineWidth = 1.2;
		for (const t of a.traces) {
			if (!t.current) continue;
			const [ax, ay] = host.toScreen(t.x1, t.y1);
			const [bx, by] = host.toScreen(t.x2, t.y2);
			ctx.beginPath();
			ctx.moveTo(ax, ay);
			ctx.lineTo(bx, by);
			ctx.stroke();
		}
		// 回流注入 / 换层转移点
		const pl = a.planes[this.plane];
		for (const s of a.sources) {
			if (!pl || s.layerId !== pl.layerId) continue;
			const [px, py] = host.toScreen(s.x, s.y);
			const r = Math.max(4, 7 * Math.sqrt(Math.min(1, Math.abs(s.current))));
			ctx.beginPath();
			ctx.arc(px, py, r, 0, Math.PI * 2);
			ctx.strokeStyle = s.kind === 'transfer' ? '#2ed573' : '#70f0ff';
			ctx.lineWidth = 2;
			ctx.stroke();
		}
		// 问题标记
		a.issues.forEach((iss, i) => {
			if (iss.severity === 'low') return;
			const [px, py] = host.toScreen(iss.x, iss.y);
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
	}
}
