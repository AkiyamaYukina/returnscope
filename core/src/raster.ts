/**
 * 把多边形 / 圆 / 走线光栅化为网格单元掩码（以单元中心判定）。
 * 输入坐标乘以 scale 后与网格同单位（板模型 mm → 网格 m 用 scale = 1e-3）。
 */
import type { Grid } from './grid.ts';
import type { Region, Ring } from './board.ts';

/** 偶奇规则扫描线填充一组环（外框 + 孔），写入 value */
export function fillRings(g: Grid, mask: Uint8Array, rings: Ring[], value: number, scale = 1): void {
	const { x0, y0, d, nx, ny } = g;
	const C = nx - 1;
	const R = ny - 1;
	let ymin = Infinity;
	let ymax = -Infinity;
	for (const r of rings) {
		for (let k = 1; k < r.length; k += 2) {
			const y = r[k] * scale;
			if (y < ymin) ymin = y;
			if (y > ymax) ymax = y;
		}
	}
	if (!Number.isFinite(ymin)) return;
	const j0 = Math.max(0, Math.floor((ymin - y0) / d - 0.5));
	const j1 = Math.min(R - 1, Math.ceil((ymax - y0) / d - 0.5));
	const xs: number[] = [];
	for (let j = j0; j <= j1; j++) {
		const yc = y0 + (j + 0.5) * d;
		xs.length = 0;
		for (const r of rings) {
			const n = r.length;
			for (let a = 0, b = n - 2; a < n; b = a, a += 2) {
				const ya = r[a + 1] * scale;
				const yb = r[b + 1] * scale;
				if (ya > yc !== yb > yc) {
					const xa = r[a] * scale;
					const xb = r[b] * scale;
					xs.push(xa + ((yc - ya) * (xb - xa)) / (yb - ya));
				}
			}
		}
		if (xs.length < 2) continue;
		xs.sort((p, q) => p - q);
		for (let k = 0; k + 1 < xs.length; k += 2) {
			const ia = Math.max(0, Math.ceil((xs[k] - x0) / d - 0.5));
			const ib = Math.min(C - 1, Math.floor((xs[k + 1] - x0) / d - 0.5));
			for (let i = ia; i <= ib; i++) mask[j * C + i] = value;
		}
	}
}

export function fillRegion(g: Grid, mask: Uint8Array, r: Region, value: number, scale = 1): void {
	fillRings(g, mask, [r.outer, ...r.holes], value, scale);
}

/** 圆盘（含半径），value 写入 */
export function fillDisk(g: Grid, mask: Uint8Array, cx: number, cy: number, radius: number, value: number, scale = 1): void {
	const { x0, y0, d, nx, ny } = g;
	const C = nx - 1;
	const X = cx * scale;
	const Y = cy * scale;
	const r = radius * scale;
	const i0 = Math.max(0, Math.floor((X - r - x0) / d));
	const i1 = Math.min(C - 1, Math.ceil((X + r - x0) / d));
	const j0 = Math.max(0, Math.floor((Y - r - y0) / d));
	const j1 = Math.min(ny - 2, Math.ceil((Y + r - y0) / d));
	const r2 = r * r;
	for (let j = j0; j <= j1; j++) {
		const yc = y0 + (j + 0.5) * d - Y;
		for (let i = i0; i <= i1; i++) {
			const xc = x0 + (i + 0.5) * d - X;
			if (xc * xc + yc * yc <= r2) mask[j * C + i] = value;
		}
	}
	// 半径小于半格时至少写中心所在单元
	const ci = Math.floor((X - x0) / d);
	const cj = Math.floor((Y - y0) / d);
	if (ci >= 0 && cj >= 0 && ci < C && cj < ny - 1 && r < d) mask[cj * C + ci] = value;
}

/** 带圆头的粗线段（走线）。fat：不足半格的细线按半格画，免得细走线在粗网格下断开 */
export function fillCapsule(g: Grid, mask: Uint8Array, xa: number, ya: number, xb: number, yb: number, halfWidth: number, value: number, scale = 1, fat = true): void {
	const { x0, y0, d, nx, ny } = g;
	const C = nx - 1;
	const X1 = xa * scale;
	const Y1 = ya * scale;
	const X2 = xb * scale;
	const Y2 = yb * scale;
	const r = halfWidth * scale;
	const i0 = Math.max(0, Math.floor((Math.min(X1, X2) - r - x0) / d));
	const i1 = Math.min(C - 1, Math.ceil((Math.max(X1, X2) + r - x0) / d));
	const j0 = Math.max(0, Math.floor((Math.min(Y1, Y2) - r - y0) / d));
	const j1 = Math.min(ny - 2, Math.ceil((Math.max(Y1, Y2) + r - y0) / d));
	const dx = X2 - X1;
	const dy = Y2 - Y1;
	const L = dx * dx + dy * dy;
	const r2 = fat ? Math.max(r * r, (d * d) / 4) : r * r;
	for (let j = j0; j <= j1; j++) {
		const yc = y0 + (j + 0.5) * d;
		for (let i = i0; i <= i1; i++) {
			const xc = x0 + (i + 0.5) * d;
			let t = L > 0 ? ((xc - X1) * dx + (yc - Y1) * dy) / L : 0;
			t = t < 0 ? 0 : t > 1 ? 1 : t;
			const ex = X1 + t * dx - xc;
			const ey = Y1 + t * dy - yc;
			if (ex * ex + ey * ey <= r2) mask[j * C + i] = value;
		}
	}
}

/** 从点出发在掩码中找最近的值为 1 的单元（螺旋搜索，最多 maxR 格） */
export function nearestSet(g: Grid, mask: Uint8Array, x: number, y: number, maxR: number): number {
	const C = g.nx - 1;
	const R = g.ny - 1;
	const ci = Math.floor((x - g.x0) / g.d);
	const cj = Math.floor((y - g.y0) / g.d);
	let best = -1;
	let bestD = Infinity;
	for (let rad = 0; rad <= maxR; rad++) {
		for (let j = cj - rad; j <= cj + rad; j++) {
			if (j < 0 || j >= R) continue;
			for (let i = ci - rad; i <= ci + rad; i++) {
				if (i < 0 || i >= C) continue;
				if (Math.max(Math.abs(i - ci), Math.abs(j - cj)) !== rad) continue;
				const c = j * C + i;
				if (!mask[c]) continue;
				const dd = (i - ci) ** 2 + (j - cj) ** 2;
				if (dd < bestD) {
					bestD = dd;
					best = c;
				}
			}
		}
		if (best >= 0) return best;
	}
	return -1;
}
