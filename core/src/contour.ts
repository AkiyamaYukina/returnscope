/**
 * 超水平集多边形提取（marching squares）：把定义在单元中心网格上的标量场转成 field ≥ level 的区域多边形。
 * 用于把回流密度场画成 EDA 里的原生填充图元——多个阈值得到一组嵌套区域，叠在同一半透明图层上即成强弱层次。
 *
 * 约定：单元 (i, j) 的采样点在网格坐标 (i + 0.5, j + 0.5)；外环逆时针、孔顺时针；网格范围之外视为低于任何阈值。
 */

export interface ContourPolygon {
	/** 外环 [x0, y0, x1, y1, ...]（网格坐标，逆时针，隐式闭合） */
	outer: number[];
	/** 孔（顺时针） */
	holes: number[][];
}

function ringArea(r: number[]): number {
	let a = 0;
	for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) a += r[j] * r[i + 1] - r[i] * r[j + 1];
	return a / 2;
}

function pointInRing(r: number[], x: number, y: number): boolean {
	let inside = false;
	for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
		const xi = r[i];
		const yi = r[i + 1];
		const xj = r[j];
		const yj = r[j + 1];
		if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
	}
	return inside;
}

/** Douglas–Peucker 化简闭合环（保留首点） */
function simplifyRing(r: number[], tol: number): number[] {
	const n = r.length / 2;
	if (n <= 4 || tol <= 0) return r;
	// 以首点和离它最远的点把闭合环拆成两条开折线
	let far = 0;
	let fd = -1;
	for (let k = 1; k < n; k++) {
		const d = (r[2 * k] - r[0]) ** 2 + (r[2 * k + 1] - r[1]) ** 2;
		if (d > fd) {
			fd = d;
			far = k;
		}
	}
	const keep = new Uint8Array(n + 1);
	keep[0] = 1;
	keep[far] = 1;
	keep[n] = 1;
	const px = (k: number): number => r[2 * (k % n)];
	const py = (k: number): number => r[2 * (k % n) + 1];
	const stack: Array<[number, number]> = [[0, far], [far, n]];
	const t2 = tol * tol;
	while (stack.length) {
		const [a, b] = stack.pop() as [number, number];
		if (b - a < 2) continue;
		const ax = px(a);
		const ay = py(a);
		const dx = px(b) - ax;
		const dy = py(b) - ay;
		const len2 = dx * dx + dy * dy;
		let worst = -1;
		let wi = -1;
		for (let k = a + 1; k < b; k++) {
			const ex = px(k) - ax;
			const ey = py(k) - ay;
			let d2: number;
			if (len2 === 0) d2 = ex * ex + ey * ey;
			else {
				const t = Math.max(0, Math.min(1, (ex * dx + ey * dy) / len2));
				d2 = (ex - t * dx) ** 2 + (ey - t * dy) ** 2;
			}
			if (d2 > worst) {
				worst = d2;
				wi = k;
			}
		}
		if (worst > t2) {
			keep[wi] = 1;
			stack.push([a, wi], [wi, b]);
		}
	}
	const out: number[] = [];
	for (let k = 0; k < n; k++) if (keep[k]) out.push(r[2 * k], r[2 * k + 1]);
	return out.length >= 6 ? out : r;
}

/**
 * field ≥ level 的区域。
 * @param simplifyTol 化简容差（网格单位），0 不化简
 * @param minArea 丢弃面积小于该值（网格单位²）的环
 */
export function superlevelPolygons(field: ArrayLike<number>, w: number, h: number, level: number, simplifyTol = 0.2, minArea = 0.6): ContourPolygon[] {
	// 采样网格外扩一圈（视为低于阈值），保证所有等值线闭合
	const W = w + 2;
	const H = h + 2;
	const val = (i: number, j: number): number => (i < 1 || j < 1 || i > w || j > h ? -Infinity : field[(j - 1) * w + (i - 1)]);
	const inside = (i: number, j: number): boolean => val(i, j) >= level;
	// 边编号：水平边 (i,j)-(i+1,j) → 2·(j·W+i)；竖直边 (i,j)-(i,j+1) → 2·(j·W+i)+1
	const hEdge = (i: number, j: number): number => 2 * (j * W + i);
	const vEdge = (i: number, j: number): number => 2 * (j * W + i) + 1;
	const next = new Map<number, number>();
	const link = (a: number, b: number): void => {
		next.set(a, b);
	};
	for (let j = 0; j < H - 1; j++) {
		for (let i = 0; i < W - 1; i++) {
			const bl = inside(i, j);
			const br = inside(i + 1, j);
			const tr = inside(i + 1, j + 1);
			const tl = inside(i, j + 1);
			const code = (bl ? 1 : 0) | (br ? 2 : 0) | (tr ? 4 : 0) | (tl ? 8 : 0);
			if (code === 0 || code === 15) continue;
			const B = hEdge(i, j);
			const T = hEdge(i, j + 1);
			const L = vEdge(i, j);
			const R = vEdge(i + 1, j);
			// 线段方向：区域内部在左侧（外环逆时针）
			switch (code) {
				case 1: link(B, L); break;
				case 2: link(R, B); break;
				case 4: link(T, R); break;
				case 8: link(L, T); break;
				case 3: link(R, L); break;
				case 6: link(T, B); break;
				case 12: link(L, R); break;
				case 9: link(B, T); break;
				case 7: link(T, L); break;
				case 11: link(R, T); break;
				case 13: link(B, R); break;
				case 14: link(L, B); break;
				default: {
					// 鞍点（5 或 10）：按中心平均值决定两个对角是否连通
					const finite = (v: number): number => (Number.isFinite(v) ? v : level - 1);
					const c = (finite(val(i, j)) + finite(val(i + 1, j)) + finite(val(i + 1, j + 1)) + finite(val(i, j + 1))) / 4 >= level;
					if (code === 5) {
						if (c) {
							link(T, L);
							link(B, R);
						}
						else {
							link(B, L);
							link(T, R);
						}
					}
					else if (c) {
						link(L, B);
						link(R, T);
					}
					else {
						link(R, B);
						link(L, T);
					}
				}
			}
		}
	}
	// 边上的交点位置（线性插值）；外扩采样点按"略低于阈值"处理，交点贴近有效单元
	const pos = (e: number): [number, number] => {
		const vert = e & 1;
		const k = e >> 1;
		const i = k % W;
		const j = (k - i) / W;
		const a = val(i, j);
		const b = vert ? val(i, j + 1) : val(i + 1, j);
		let t: number;
		if (!Number.isFinite(a)) t = 0.5;
		else if (!Number.isFinite(b)) t = 0.5;
		else t = b === a ? 0.5 : Math.min(1, Math.max(0, (level - a) / (b - a)));
		// 采样点 (i, j) 对应网格坐标 (i − 0.5, j − 0.5)
		return vert ? [i - 0.5, j - 0.5 + t] : [i - 0.5 + t, j - 0.5];
	};
	const rings: number[][] = [];
	const seen = new Set<number>();
	for (const start of next.keys()) {
		if (seen.has(start)) continue;
		const ring: number[] = [];
		let e = start;
		let guard = 0;
		while (!seen.has(e) && guard++ < 4 * W * H) {
			seen.add(e);
			const [x, y] = pos(e);
			ring.push(x, y);
			const n = next.get(e);
			if (n === undefined) break;
			e = n;
		}
		if (e === start && ring.length >= 6) rings.push(ring);
	}
	const outers: ContourPolygon[] = [];
	const holes: number[][] = [];
	for (const raw of rings) {
		const a = ringArea(raw);
		if (Math.abs(a) < minArea) continue;
		const r = simplifyRing(raw, simplifyTol);
		if (a > 0) outers.push({ outer: r, holes: [] });
		else holes.push(r);
	}
	// 孔归属：包含它的面积最小的外环
	const areas = outers.map((p) => Math.abs(ringArea(p.outer)));
	for (const hRing of holes) {
		let best = -1;
		for (let k = 0; k < outers.length; k++) {
			if (!pointInRing(outers[k].outer, hRing[0], hRing[1])) continue;
			if (best < 0 || areas[k] < areas[best]) best = k;
		}
		if (best >= 0) outers[best].holes.push(hRing);
	}
	return outers;
}

/** 多边形面积（外环减孔），网格单位² */
export function polygonArea(p: ContourPolygon): number {
	return Math.abs(ringArea(p.outer)) - p.holes.reduce((s, r) => s + Math.abs(ringArea(r)), 0);
}

/** 点是否在多边形内（外环内且不在孔内） */
export function pointInPolygon(p: ContourPolygon, x: number, y: number): boolean {
	return pointInRing(p.outer, x, y) && !p.holes.some((r) => pointInRing(r, x, y));
}
