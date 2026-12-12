/**
 * 可视化公共部分（无 DOM 依赖）：色图、热力图位图、电流流线。
 * 面板（独立窗口）与 OSD（画布叠加层）共用。
 */
import type { NetAnalysis } from '../../../core/src/analyze.ts';

/** 品牌标记：插件图标（ext/images/logo.svg）的简化版，小尺寸下去掉流线；idSuffix 区分同一页面里的多个实例 */
export function logoMark(cls: string, idSuffix = ''): string {
	const id = `rs-mk${idSuffix}`;
	return `<svg class="${cls}" viewBox="0 0 1024 1024" aria-hidden="true"><defs><radialGradient id="${id}" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#fffdf2"/><stop offset=".16" stop-color="#ffe36b"/><stop offset=".36" stop-color="#ff9a3c"/><stop offset=".58" stop-color="#3fd17a" stop-opacity=".95"/><stop offset=".8" stop-color="#22b8c9" stop-opacity=".5"/><stop offset="1" stop-color="#22b8c9" stop-opacity="0"/></radialGradient></defs><rect x="40" y="40" width="944" height="944" rx="216" fill="#141c26"/><ellipse cx="512" cy="512" rx="470" ry="300" fill="url(#${id})"/><line x1="220" y1="512" x2="804" y2="512" stroke="#fff" stroke-width="90" stroke-linecap="round"/><circle cx="220" cy="512" r="90" fill="#0a0e14" stroke="#7fe3ff" stroke-width="40"/><circle cx="804" cy="512" r="90" fill="#0a0e14" stroke="#7fe3ff" stroke-width="40"/></svg>`;
}

/** 色标跨越的数量级 */
export const DECADES = 3;

/** turbo 色图多项式近似 */
export function turbo(t: number): [number, number, number] {
	t = Math.min(1, Math.max(0, t));
	const r = 0.1357 + t * (4.5974 - t * (42.3277 - t * (130.5887 - t * (150.5666 - t * 58.1375))));
	const g = 0.0914 + t * (2.1856 + t * (4.8052 - t * (14.0195 - t * (4.2109 + t * 2.7747))));
	const b = 0.1067 + t * (12.5925 - t * (60.1097 - t * (109.0745 - t * (88.5066 - t * 26.8183))));
	return [r, g, b].map((v) => Math.round(255 * Math.min(1, Math.max(0, v)))) as [number, number, number];
}

/**
 * OSD 用色标：u∈[0,1] 依次为 青 → 绿 → 黄 → 橙 → 白热。
 * 板子的铜皮多为红/蓝色，turbo 顶端的暗红在红色铜皮上不显眼，所以最强处改为最亮。
 */
export function osdColor(u: number): [number, number, number] {
	u = Math.min(1, Math.max(0, u));
	const [r, g, b] = turbo(0.27 + 0.56 * Math.min(u, 0.82) / 0.82);
	if (u <= 0.82) return [r, g, b];
	const w = ((u - 0.82) / 0.18) * 0.9;
	return [Math.round(r + (255 - r) * w), Math.round(g + (255 - g) * w), Math.round(b + (255 - b) * w)];
}

export interface HeatBitmap {
	/** 宽高 = 单元数；第 0 行是 y 最大的一行（屏幕朝上） */
	w: number;
	h: number;
	data: Uint8ClampedArray;
}

/** 对数归一化：峰值 → 1，峰值 × 10^(−DECADES) → 0 */
function norm(v: number, max: number): number {
	if (!(v > 0) || !(max > 0)) return 0;
	const t = 1 + Math.log10(v / max) / DECADES;
	return t < 0 ? 0 : t > 1 ? 1 : t;
}

/**
 * 热力图位图。
 *  - panel：不透明；铜皮无电流处为铜底色，空隙为深色
 *  - osd：带透明通道；弱电流处透明以露出下面的 PCB，回流通道附近的平面空隙（分割、反焊盘）画成半透明暗色
 */
export function heatBitmap(a: NetAnalysis, plane: number, mode: 'panel' | 'osd'): HeatBitmap | null {
	const p = a.planes[plane];
	if (!p || !a.grid.nx) return null;
	const C = a.grid.nx - 1;
	const R = a.grid.ny - 1;
	const data = new Uint8ClampedArray(C * R * 4);
	const max = p.field.max || 1;
	let near: Float32Array | null = null;
	if (mode === 'osd') {
		// 空隙的显示强度 = 邻域（±3 格）内最大归一化电流，做一次可分离的最大值滤波
		const t = new Float32Array(C * R);
		for (let c = 0; c < C * R; c++) t[c] = p.copper[c] ? norm(p.field.mag[c], max) : 0;
		const tmp = new Float32Array(C * R);
		const rad = 3;
		for (let j = 0; j < R; j++) {
			for (let i = 0; i < C; i++) {
				let m = 0;
				for (let k = Math.max(0, i - rad); k <= Math.min(C - 1, i + rad); k++) m = Math.max(m, t[j * C + k]);
				tmp[j * C + i] = m;
			}
		}
		near = new Float32Array(C * R);
		for (let j = 0; j < R; j++) {
			for (let i = 0; i < C; i++) {
				let m = 0;
				for (let k = Math.max(0, j - rad); k <= Math.min(R - 1, j + rad); k++) m = Math.max(m, tmp[k * C + i]);
				near[j * C + i] = m;
			}
		}
	}
	for (let j = 0; j < R; j++) {
		for (let i = 0; i < C; i++) {
			const c = j * C + i;
			const o = ((R - 1 - j) * C + i) * 4;
			const t = p.copper[c] ? norm(p.field.mag[c], max) : 0;
			if (mode === 'panel') {
				if (!p.copper[c]) {
					data[o] = 12;
					data[o + 1] = 15;
					data[o + 2] = 20;
				}
				else if (t <= 0) {
					data[o] = 42;
					data[o + 1] = 50;
					data[o + 2] = 62;
				}
				else {
					// 与画布叠加同一色标（最强处最亮），面板和画布上同一种颜色表示同样的强度
					const [r, g, b] = osdColor(t);
					const m = Math.min(1, t * 1.6);
					data[o] = Math.round(42 + (r - 42) * m);
					data[o + 1] = Math.round(50 + (g - 50) * m);
					data[o + 2] = Math.round(62 + (b - 62) * m);
				}
				data[o + 3] = 255;
				continue;
			}
			if (!p.copper[c]) {
				const n = near![c];
				data[o] = 6;
				data[o + 1] = 8;
				data[o + 2] = 12;
				data[o + 3] = n > 0.5 ? Math.round(120 * Math.min(1, (n - 0.5) / 0.3)) : 0;
				continue;
			}
			// 只显示峰值约 1.6% 以上的回流（弱电流区域保持透明，不遮挡 PCB），到峰值 ~13% 时完全不透明
			const [r, g, b] = osdColor((t - 0.4) / 0.6);
			data[o] = r;
			data[o + 1] = g;
			data[o + 2] = b;
			data[o + 3] = t <= 0.4 ? 0 : Math.round(255 * Math.min(1, (t - 0.4) / 0.3));
		}
	}
	return { w: C, h: R, data };
}

export interface Streamline {
	/** 世界坐标（mm）点列 */
	pts: Float32Array;
	/** 起点处的归一化强度 0..1（线性，相对峰值） */
	s: number;
}

/** 流线：在 |K| 较大处播种，沿电流方向双向积分（中点法），用占用格防止拥挤 */
export function buildStreamlines(a: NetAnalysis, plane: number, maxLines = 260): Streamline[] {
	const out: Streamline[] = [];
	const p = a.planes[plane];
	if (!p || !p.field.max || !a.grid.nx) return out;
	const { x0, y0, d, nx, ny } = a.grid;
	const C = nx - 1;
	const R = ny - 1;
	const max = p.field.max;
	const sample = (x: number, y: number): [number, number, number] => {
		const fx = (x - x0) / d - 0.5;
		const fy = (y - y0) / d - 0.5;
		const i = Math.floor(fx);
		const j = Math.floor(fy);
		if (i < 0 || j < 0 || i >= C - 1 || j >= R - 1) return [0, 0, 0];
		const u = fx - i;
		const v = fy - j;
		const c = j * C + i;
		const kx = (1 - u) * (1 - v) * p.field.kxr[c] + u * (1 - v) * p.field.kxr[c + 1] + (1 - u) * v * p.field.kxr[c + C] + u * v * p.field.kxr[c + C + 1];
		const ky = (1 - u) * (1 - v) * p.field.kyr[c] + u * (1 - v) * p.field.kyr[c + 1] + (1 - u) * v * p.field.kyr[c + C] + u * v * p.field.kyr[c + C + 1];
		const cu = p.copper[c] && p.copper[c + 1] && p.copper[c + C] && p.copper[c + C + 1] ? 1 : 0;
		return [kx, ky, cu];
	};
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
		if (out.length >= maxLines) break;
		if (occ[Math.floor(i / sep) + Math.floor(j / sep) * occW]) continue;
		const sx0 = x0 + (i + 0.5) * d;
		const sy0 = y0 + (j + 0.5) * d;
		const trace = (dir: number): number[] => {
			const pts: number[] = [];
			let x = sx0;
			let y = sy0;
			for (let k = 0; k < 900; k++) {
				const [kx, ky, cu] = sample(x, y);
				const mag = Math.hypot(kx, ky);
				if (!cu || mag < 0.01 * max) break;
				const [kx2, ky2] = sample(x + (dir * step * kx) / mag / 2, y + (dir * step * ky) / mag / 2);
				const m2 = Math.hypot(kx2, ky2) || mag;
				x += (dir * step * kx2) / m2;
				y += (dir * step * ky2) / m2;
				const ci = Math.floor((x - x0) / d);
				const cj = Math.floor((y - y0) / d);
				if (ci < 0 || cj < 0 || ci >= C || cj >= R) break;
				if (k > 4 && occ[Math.floor(ci / sep) + Math.floor(cj / sep) * occW] === 2) break;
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
		out.push({ pts: Float32Array.from(pts), s: m });
	}
	return out;
}

export const SEV_COLOR = { high: '#ff4757', medium: '#ffa502', low: '#eccc68' } as const;
export const SEV_LABEL = { high: '高', medium: '中', low: '低' } as const;
export const FREQS = [0, 1e3, 1e4, 1e5, 1e6, 1e7, Infinity];
export const FREQ_LABEL = ['DC', '1 kHz', '10 kHz', '100 kHz', '1 MHz', '10 MHz', '高频极限'];
