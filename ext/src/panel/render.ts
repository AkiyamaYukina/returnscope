/**
 * 回流电流可视化：铜皮/空隙底图 + |K| 对数色标热力图 + 电流流线（虚线流动动画）+ 走线/过孔/注入点/问题标记。
 * 世界坐标 mm、Y 向上；屏幕坐标 px。
 */
import type { NetAnalysis, Issue } from '../../../core/src/analyze.ts';

export interface HoverInfo {
	x: number;
	y: number;
	copper: boolean;
	k: number;
	rel: number;
	issue?: Issue;
}

const LAYER_COLORS: Record<number, string> = { 1: '#ff5d5d', 2: '#4ea1ff' };
const innerColor = '#ffc857';
const SEV_COLOR = { high: '#ff4757', medium: '#ffa502', low: '#eccc68' } as const;

/** turbo 色图多项式近似 */
export function turbo(t: number): [number, number, number] {
	t = Math.min(1, Math.max(0, t));
	const r = 0.1357 + t * (4.5974 - t * (42.3277 - t * (130.5887 - t * (150.5666 - t * 58.1375))));
	const g = 0.0914 + t * (2.1856 + t * (4.8052 - t * (14.0195 - t * (4.2109 + t * 2.7747))));
	const b = 0.1067 + t * (12.5925 - t * (60.1097 - t * (109.0745 - t * (88.5066 - t * 26.8183))));
	return [r, g, b].map((v) => Math.round(255 * Math.min(1, Math.max(0, v)))) as [number, number, number];
}

export const DECADES = 3;

export class Viewer {
	readonly canvas: HTMLCanvasElement;
	private ctx: CanvasRenderingContext2D;
	private dpr = 1;
	a: NetAnalysis | null = null;
	plane = 0;
	private heat: HTMLCanvasElement | null = null;
	private streams: Array<{ pts: Float32Array; s: number }> = [];
	scale = 10;
	tx = 0;
	ty = 0;
	animate = true;
	showStreams = true;
	private dash = 0;
	private raf = 0;
	onHover?: (h: HoverInfo | null) => void;
	onIssueClick?: (i: Issue) => void;

	constructor(canvas: HTMLCanvasElement) {
		this.canvas = canvas;
		this.ctx = canvas.getContext('2d')!;
		this.bindEvents();
		const ro = new ResizeObserver(() => this.resize());
		ro.observe(canvas);
		this.resize();
		const loop = (): void => {
			if (this.animate && this.showStreams && this.streams.length) {
				this.dash = (this.dash + 0.6) % 1000;
				this.draw();
			}
			this.raf = requestAnimationFrame(loop);
		};
		this.raf = requestAnimationFrame(loop);
	}

	resize(): void {
		this.dpr = window.devicePixelRatio || 1;
		const r = this.canvas.getBoundingClientRect();
		this.canvas.width = Math.max(1, Math.round(r.width * this.dpr));
		this.canvas.height = Math.max(1, Math.round(r.height * this.dpr));
		this.draw();
	}

	/** 设置分析结果；keepView=false 时自动适配视图 */
	set(a: NetAnalysis | null, plane = 0, keepView = false): void {
		this.a = a;
		this.plane = Math.min(plane, Math.max(0, (a?.planes.length ?? 1) - 1));
		this.buildHeat();
		this.buildStreams();
		if (!keepView) this.fit();
		this.draw();
	}

	setPlane(i: number): void {
		this.plane = i;
		this.buildHeat();
		this.buildStreams();
		this.draw();
	}

	fit(): void {
		const a = this.a;
		if (!a || !a.grid.nx) return;
		const w = (a.grid.nx - 1) * a.grid.d;
		const h = (a.grid.ny - 1) * a.grid.d;
		const cw = this.canvas.width / this.dpr;
		const ch = this.canvas.height / this.dpr;
		this.scale = Math.min((cw - 40) / w, (ch - 40) / h);
		this.tx = cw / 2 - (a.grid.x0 + w / 2) * this.scale;
		this.ty = ch / 2 + (a.grid.y0 + h / 2) * this.scale;
	}

	centerOn(x: number, y: number, zoom = 3): void {
		const cw = this.canvas.width / this.dpr;
		const ch = this.canvas.height / this.dpr;
		this.fit();
		this.scale *= zoom;
		this.tx = cw / 2 - x * this.scale;
		this.ty = ch / 2 + y * this.scale;
		this.draw();
	}

	private sx(x: number): number {
		return this.tx + x * this.scale;
	}

	private sy(y: number): number {
		return this.ty - y * this.scale;
	}

	private wx(px: number): number {
		return (px - this.tx) / this.scale;
	}

	private wy(py: number): number {
		return (this.ty - py) / this.scale;
	}

	private buildHeat(): void {
		const a = this.a;
		const p = a?.planes[this.plane];
		if (!a || !p) {
			this.heat = null;
			return;
		}
		const C = a.grid.nx - 1;
		const R = a.grid.ny - 1;
		const cv = document.createElement('canvas');
		cv.width = C;
		cv.height = R;
		const g = cv.getContext('2d')!;
		const img = g.createImageData(C, R);
		const max = p.field.max || 1;
		for (let j = 0; j < R; j++) {
			for (let i = 0; i < C; i++) {
				const c = j * C + i;
				const o = ((R - 1 - j) * C + i) * 4;
				if (!p.copper[c]) {
					img.data[o] = 12;
					img.data[o + 1] = 15;
					img.data[o + 2] = 20;
					img.data[o + 3] = 255;
					continue;
				}
				const v = p.field.mag[c] / max;
				const t = v > 0 ? 1 + Math.log10(v) / DECADES : 0;
				if (t <= 0) {
					img.data[o] = 42;
					img.data[o + 1] = 50;
					img.data[o + 2] = 62;
				}
				else {
					const [r, gg, b] = turbo(t);
					// 低值向铜皮底色过渡，突出主回流通道
					const m = Math.min(1, t * 1.6);
					img.data[o] = Math.round(42 + (r - 42) * m);
					img.data[o + 1] = Math.round(50 + (gg - 50) * m);
					img.data[o + 2] = Math.round(62 + (b - 62) * m);
				}
				img.data[o + 3] = 255;
			}
		}
		g.putImageData(img, 0, 0);
		this.heat = cv;
	}

	/** 在单元中心场上双线性插值 */
	private sample(x: number, y: number): [number, number, number] {
		const a = this.a!;
		const p = a.planes[this.plane];
		const C = a.grid.nx - 1;
		const R = a.grid.ny - 1;
		const fx = (x - a.grid.x0) / a.grid.d - 0.5;
		const fy = (y - a.grid.y0) / a.grid.d - 0.5;
		const i = Math.floor(fx);
		const j = Math.floor(fy);
		if (i < 0 || j < 0 || i >= C - 1 || j >= R - 1) return [0, 0, 0];
		const u = fx - i;
		const v = fy - j;
		const c00 = j * C + i;
		const kx = (1 - u) * (1 - v) * p.field.kxr[c00] + u * (1 - v) * p.field.kxr[c00 + 1] + (1 - u) * v * p.field.kxr[c00 + C] + u * v * p.field.kxr[c00 + C + 1];
		const ky = (1 - u) * (1 - v) * p.field.kyr[c00] + u * (1 - v) * p.field.kyr[c00 + 1] + (1 - u) * v * p.field.kyr[c00 + C] + u * v * p.field.kyr[c00 + C + 1];
		const cu = p.copper[c00] && p.copper[c00 + 1] && p.copper[c00 + C] && p.copper[c00 + C + 1] ? 1 : 0;
		return [kx, ky, cu];
	}

	/** 流线：在 |K| 较大处播种，沿电流方向双向积分，近邻占用格防止拥挤 */
	private buildStreams(): void {
		this.streams = [];
		const a = this.a;
		const p = a?.planes[this.plane];
		if (!a || !p || !p.field.max) return;
		const { x0, y0, d, nx, ny } = a.grid;
		const C = nx - 1;
		const R = ny - 1;
		const max = p.field.max;
		const sep = Math.max(3, Math.round(Math.min(C, R) / 28));
		const occW = Math.ceil(C / sep) + 1;
		const occ = new Uint8Array(occW * (Math.ceil(R / sep) + 1));
		const seeds: Array<[number, number, number]> = [];
		for (let j = 0; j < R; j += 2) {
			for (let i = 0; i < C; i += 2) {
				const m = p.field.mag[j * C + i] / max;
				if (m > 0.03 && p.copper[j * C + i]) seeds.push([i, j, m]);
			}
		}
		seeds.sort((s, t) => t[2] - s[2]);
		const step = 0.5 * d;
		for (const [i, j, m] of seeds) {
			if (this.streams.length > 260) break;
			const oi = Math.floor(i / sep) + Math.floor(j / sep) * occW;
			if (occ[oi]) continue;
			const sx0 = x0 + (i + 0.5) * d;
			const sy0 = y0 + (j + 0.5) * d;
			const trace = (dir: number): number[] => {
				const pts: number[] = [];
				let x = sx0;
				let y = sy0;
				for (let k = 0; k < 900; k++) {
					const [kx, ky, cu] = this.sample(x, y);
					const mag = Math.hypot(kx, ky);
					if (!cu || mag < 0.01 * max) break;
					// 中点法
					const [kx2, ky2] = this.sample(x + (dir * step * kx) / mag / 2, y + (dir * step * ky) / mag / 2);
					const m2 = Math.hypot(kx2, ky2) || mag;
					x += (dir * step * kx2) / m2;
					y += (dir * step * ky2) / m2;
					const ci = Math.floor((x - x0) / d);
					const cj = Math.floor((y - y0) / d);
					if (ci < 0 || cj < 0 || ci >= C || cj >= R) break;
					const o2 = Math.floor(ci / sep) + Math.floor(cj / sep) * occW;
					if (k > 4 && occ[o2] === 2) break;
					pts.push(x, y);
				}
				return pts;
			};
			const fwd = trace(1);
			const bwd = trace(-1);
			const pts: number[] = [];
			for (let k = bwd.length - 2; k >= 0; k -= 2) pts.push(bwd[k], bwd[k + 1]);
			pts.push(sx0, sy0, ...fwd);
			if (pts.length < 12) continue;
			for (let k = 0; k < pts.length; k += 2) {
				const ci = Math.floor((pts[k] - x0) / d);
				const cj = Math.floor((pts[k + 1] - y0) / d);
				if (ci >= 0 && cj >= 0 && ci < C && cj < R) occ[Math.floor(ci / sep) + Math.floor(cj / sep) * occW] = 2;
			}
			this.streams.push({ pts: Float32Array.from(pts), s: m });
		}
	}

	draw(): void {
		const ctx = this.ctx;
		const W = this.canvas.width;
		const H = this.canvas.height;
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.fillStyle = '#080b10';
		ctx.fillRect(0, 0, W, H);
		const a = this.a;
		if (!a || !a.grid.nx) return;
		ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
		const g = a.grid;
		const w = (g.nx - 1) * g.d;
		const h = (g.ny - 1) * g.d;
		// 热力图
		if (this.heat) {
			ctx.imageSmoothingEnabled = true;
			ctx.imageSmoothingQuality = 'high';
			ctx.drawImage(this.heat, this.sx(g.x0), this.sy(g.y0 + h), w * this.scale, h * this.scale);
		}
		ctx.strokeStyle = 'rgba(255,255,255,0.15)';
		ctx.lineWidth = 1;
		ctx.strokeRect(this.sx(g.x0), this.sy(g.y0 + h), w * this.scale, h * this.scale);
		// 流线
		if (this.showStreams) {
			ctx.lineCap = 'round';
			for (const st of this.streams) {
				ctx.beginPath();
				ctx.moveTo(this.sx(st.pts[0]), this.sy(st.pts[1]));
				for (let k = 2; k < st.pts.length; k += 2) ctx.lineTo(this.sx(st.pts[k]), this.sy(st.pts[k + 1]));
				const alpha = 0.25 + 0.55 * Math.min(1, 1 + Math.log10(st.s) / 2);
				ctx.strokeStyle = `rgba(255,255,255,${alpha.toFixed(2)})`;
				ctx.lineWidth = 1.1;
				ctx.setLineDash([5, 9]);
				ctx.lineDashOffset = -this.dash;
				ctx.stroke();
			}
			ctx.setLineDash([]);
		}
		// 走线（本网络）
		const layerColor = (l: number): string => LAYER_COLORS[l] ?? innerColor;
		for (const t of a.traces) {
			ctx.strokeStyle = layerColor(t.layer);
			ctx.globalAlpha = t.current ? 0.95 : 0.35;
			ctx.lineWidth = Math.max(2, t.width * this.scale);
			ctx.lineCap = 'round';
			ctx.beginPath();
			ctx.moveTo(this.sx(t.x1), this.sy(t.y1));
			ctx.lineTo(this.sx(t.x2), this.sy(t.y2));
			ctx.stroke();
			// 电流方向箭头
			const len = Math.hypot(t.x2 - t.x1, t.y2 - t.y1) * this.scale;
			if (t.current && len > 40) {
				const s = Math.sign(t.current);
				const mx = this.sx((t.x1 + t.x2) / 2);
				const my = this.sy((t.y1 + t.y2) / 2);
				const ang = Math.atan2(-(t.y2 - t.y1) * s, (t.x2 - t.x1) * s);
				ctx.fillStyle = '#ffffff';
				ctx.globalAlpha = 0.9;
				ctx.beginPath();
				ctx.moveTo(mx + 7 * Math.cos(ang), my + 7 * Math.sin(ang));
				ctx.lineTo(mx + 5 * Math.cos(ang + 2.4), my + 5 * Math.sin(ang + 2.4));
				ctx.lineTo(mx + 5 * Math.cos(ang - 2.4), my + 5 * Math.sin(ang - 2.4));
				ctx.fill();
			}
		}
		ctx.globalAlpha = 1;
		// 过孔
		for (const v of a.vias) {
			ctx.beginPath();
			ctx.arc(this.sx(v.x), this.sy(v.y), Math.max(2, (v.d / 2) * this.scale), 0, Math.PI * 2);
			if (v.signal) {
				ctx.fillStyle = '#ffffff';
				ctx.fill();
			}
			else {
				ctx.strokeStyle = 'rgba(200,210,220,0.55)';
				ctx.lineWidth = 1;
				ctx.stroke();
			}
		}
		// 回流注入/转移点（本平面）
		const pl = a.planes[this.plane];
		for (const s of a.sources) {
			if (!pl || s.layerId !== pl.layerId) continue;
			const r = Math.max(4, 7 * Math.sqrt(Math.min(1, Math.abs(s.current))));
			ctx.beginPath();
			ctx.arc(this.sx(s.x), this.sy(s.y), r, 0, Math.PI * 2);
			ctx.strokeStyle = s.kind === 'transfer' ? '#2ed573' : '#70f0ff';
			ctx.lineWidth = 2;
			ctx.stroke();
		}
		// 问题标记
		a.issues.forEach((iss, k) => {
			const X = this.sx(iss.x);
			const Y = this.sy(iss.y);
			ctx.beginPath();
			ctx.arc(X, Y, 9, 0, Math.PI * 2);
			ctx.fillStyle = SEV_COLOR[iss.severity];
			ctx.globalAlpha = 0.9;
			ctx.fill();
			ctx.globalAlpha = 1;
			ctx.fillStyle = '#111';
			ctx.font = 'bold 11px system-ui, sans-serif';
			ctx.textAlign = 'center';
			ctx.textBaseline = 'middle';
			ctx.fillText(String(k + 1), X, Y + 0.5);
		});
		// 比例尺
		const target = 80 / this.scale;
		const pow = 10 ** Math.floor(Math.log10(target));
		const nice = [1, 2, 5, 10].map((m) => m * pow).find((v) => v >= target) ?? pow;
		const L = nice * this.scale;
		const cw = this.canvas.width / this.dpr;
		const ch = this.canvas.height / this.dpr;
		ctx.strokeStyle = '#cfd8e3';
		ctx.lineWidth = 2;
		ctx.beginPath();
		ctx.moveTo(cw - 20 - L, ch - 18);
		ctx.lineTo(cw - 20, ch - 18);
		ctx.stroke();
		ctx.fillStyle = '#cfd8e3';
		ctx.font = '11px system-ui, sans-serif';
		ctx.textAlign = 'center';
		ctx.fillText(`${nice >= 1 ? nice : nice.toFixed(2)} mm`, cw - 20 - L / 2, ch - 28);
	}

	private bindEvents(): void {
		const c = this.canvas;
		let drag: { x: number; y: number; tx: number; ty: number; moved: boolean } | null = null;
		c.addEventListener('wheel', (e) => {
			e.preventDefault();
			const r = c.getBoundingClientRect();
			const px = e.clientX - r.left;
			const py = e.clientY - r.top;
			const wx = this.wx(px);
			const wy = this.wy(py);
			const f = Math.exp(-e.deltaY * 0.0015);
			this.scale *= f;
			this.tx = px - wx * this.scale;
			this.ty = py + wy * this.scale;
			this.draw();
		}, { passive: false });
		c.addEventListener('mousedown', (e) => {
			drag = { x: e.clientX, y: e.clientY, tx: this.tx, ty: this.ty, moved: false };
		});
		window.addEventListener('mouseup', (e) => {
			if (drag && !drag.moved) {
				const iss = this.issueAt(e);
				if (iss) this.onIssueClick?.(iss);
			}
			drag = null;
		});
		c.addEventListener('mousemove', (e) => {
			if (drag) {
				const dx = e.clientX - drag.x;
				const dy = e.clientY - drag.y;
				if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
				this.tx = drag.tx + dx;
				this.ty = drag.ty + dy;
				this.draw();
				return;
			}
			this.onHover?.(this.hoverAt(e));
		});
		c.addEventListener('mouseleave', () => this.onHover?.(null));
		c.addEventListener('dblclick', () => {
			this.fit();
			this.draw();
		});
	}

	private issueAt(e: MouseEvent): Issue | undefined {
		const r = this.canvas.getBoundingClientRect();
		const px = e.clientX - r.left;
		const py = e.clientY - r.top;
		return this.a?.issues.find((i) => Math.hypot(this.sx(i.x) - px, this.sy(i.y) - py) < 11);
	}

	private hoverAt(e: MouseEvent): HoverInfo | null {
		const a = this.a;
		const p = a?.planes[this.plane];
		if (!a || !p) return null;
		const r = this.canvas.getBoundingClientRect();
		const x = this.wx(e.clientX - r.left);
		const y = this.wy(e.clientY - r.top);
		const i = Math.floor((x - a.grid.x0) / a.grid.d);
		const j = Math.floor((y - a.grid.y0) / a.grid.d);
		const C = a.grid.nx - 1;
		if (i < 0 || j < 0 || i >= C || j >= a.grid.ny - 1) return { x, y, copper: false, k: 0, rel: 0, issue: this.issueAt(e) };
		const c = j * C + i;
		return { x, y, copper: !!p.copper[c], k: p.field.mag[c], rel: p.field.max ? p.field.mag[c] / p.field.max : 0, issue: this.issueAt(e) };
	}

	destroy(): void {
		cancelAnimationFrame(this.raf);
	}
}
