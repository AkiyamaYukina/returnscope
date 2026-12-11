/**
 * 磁耦合核：两个边长 d 的方格（中心偏移 (p·d, q·d)，两者所在平面相距 h）之间
 * 1/sqrt(r² + h²) 的平均值。它是离散后 Bz 通量 / 矢量位相互作用的唯一几何量：
 *   Φ_n = (μ0/4π)·d²·Σ_m K_h(n−m)·Γ_m
 * 近场（|p|,|q| ≤ R_NEAR）用带三角权重的数值积分，远场用二阶泰勒修正。
 */
import { FFT2D } from './fft.ts';

const R_NEAR = 6;
/** 单位方格自身 <1/R> 的解析值：4ln(1+√2) − (4/3)(√2 − 1) */
export const SELF0 = 4 * Math.log(1 + Math.SQRT2) - (4 / 3) * (Math.SQRT2 - 1);

const nearCache = new Map<string, Float64Array>();

/** d = 1 时的近场积分。两方格内点差 (u,v) 服从三角分布 T(u) = (1−|u|)。 */
function nearQuad(p: number, q: number, hr: number): number {
	if (p === 0 && q === 0 && hr === 0) return SELF0;
	const n = p <= 1 && q <= 1 ? 200 : 48;
	const h2 = hr * hr;
	let sum = 0;
	for (let su = -1; su <= 1; su += 2) {
		for (let a = 0; a < n; a++) {
			const tu = (a + 0.5) / n;
			const wu = 1 - tu;
			const X = p + su * tu;
			const X2 = X * X + h2;
			for (let sv = -1; sv <= 1; sv += 2) {
				for (let b = 0; b < n; b++) {
					const tv = (b + 0.5) / n;
					const Y = q + sv * tv;
					sum += (wu * (1 - tv)) / Math.sqrt(X2 + Y * Y);
				}
			}
		}
	}
	return sum / (n * n);
}

function nearTable(hr: number): Float64Array {
	const key = hr.toPrecision(9);
	let t = nearCache.get(key);
	if (t) return t;
	const W = R_NEAR + 1;
	t = new Float64Array(W * W);
	for (let q = 0; q <= R_NEAR; q++) {
		for (let p = 0; p <= q; p++) {
			const v = nearQuad(p, q, hr);
			t[q * W + p] = v;
			t[p * W + q] = v;
		}
	}
	nearCache.set(key, t);
	return t;
}

/** 方格平均核 K_h(p, q)，单位 1/m。 */
export function kernelValue(p: number, q: number, h: number, d: number): number {
	const ap = Math.abs(p);
	const aq = Math.abs(q);
	if (ap > R_NEAR || aq > R_NEAR) {
		const r2 = (ap * ap + aq * aq) * d * d;
		const s = r2 + h * h;
		return 1 / Math.sqrt(s) + ((d * d) / 12) * (r2 - 2 * h * h) / (s * s * Math.sqrt(s));
	}
	return nearTable(h / d)[aq * (R_NEAR + 1) + ap] / d;
}

/**
 * 核的频谱（实数，因核为实偶函数）。网格节点 nx×ny，FFT 尺寸需满足 mx ≥ 2nx−1、my ≥ 2ny−1，
 * 这样周期卷积在节点区域内等价于非周期（自由空间）卷积。
 */
export function kernelSpectrum(fft: FFT2D, nx: number, ny: number, h: number, d: number): Float64Array {
	const { mx, my } = fft;
	if (mx < 2 * nx - 1 || my < 2 * ny - 1) throw new Error('FFT 尺寸不足以做非周期卷积');
	const re = new Float64Array(mx * my);
	const im = new Float64Array(mx * my);
	for (let q = 0; q < ny; q++) {
		for (let p = 0; p < nx; p++) {
			const v = kernelValue(p, q, h, d);
			const xs = p === 0 ? [0] : [p, mx - p];
			const ys = q === 0 ? [0] : [q, my - q];
			for (const y of ys) for (const x of xs) re[y * mx + x] = v;
		}
	}
	fft.forward(re, im);
	return re;
}
