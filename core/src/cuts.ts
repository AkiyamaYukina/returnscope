/**
 * 参考平面铜皮的精确几何与"窄缝切边"。
 *
 * 网格按单元中心判定铜/空（raster.ts）。比单元还窄的缝（分割缝、细槽、铺铜避让走线留下的缝）可能一个中心都碰不到，
 * 光栅化后两侧铜皮就被"焊"在一起，回流从缝里直穿：跨分割会被判成"优秀"。
 * 这里沿每一行/列单元中心连线精确求铜皮覆盖区间：相邻两个铜单元中心之间只要有一点不是铜，就切断它们之间的网格边。
 * 切断的边在拓扑里与非铜单元同样处理（两端节点 ψ 相等，见 topology.ts），所以再窄的缝也保住了连通关系。
 *
 * 铜皮按 planeMask 的顺序构成：各铺铜区域（偶奇规则）+ 描边 − 内电层反焊盘，再加同网络焊盘/走线/过孔，最后与板框求交。
 */
import type { BoardModel, Ring } from './board.ts';
import { LAYER_MULTI } from './board.ts';
import type { Grid } from './grid.ts';
import type { FaceCuts } from './topology.ts';
import { fillCapsule, fillDisk, fillRings } from './raster.ts';

const M = 1e-3;

export type CuShape =
	| { t: 'rings'; rings: Ring[] }
	| { t: 'disk'; x: number; y: number; r: number }
	/** fat：与光栅化一致，不足半格的细线按半格算 */
	| { t: 'capsule'; x1: number; y1: number; x2: number; y2: number; r: number; fat: boolean };

export interface CuOp {
	add: boolean;
	s: CuShape;
	/** 包围盒（mm，懒计算，含线宽/半径） */
	bb?: [number, number, number, number];
}

/** 一个铜层的铜皮：ops 依次叠加（add）或挖去，最后与 outline（各板框区域的并）求交 */
export interface PlaneGeom {
	ops: CuOp[];
	outline: CuOp[];
}

export function planeGeom(board: BoardModel, pl: number): PlaneGeom {
	const ops: CuOp[] = [];
	for (const a of board.areas) {
		if (a.layer !== pl) continue;
		for (const r of a.regions) ops.push({ add: true, s: { t: 'rings', rings: [r.outer, ...r.holes] } });
		if (a.strokeWidth && a.strokeWidth > 0) {
			// 描边是真实铜皮（向外多出半个线宽），按实际宽度算，不加粗：加粗会把相邻铺铜之间的窄缝填死
			const w = a.strokeWidth / 2;
			for (const r of a.regions) {
				for (const ring of [r.outer, ...r.holes]) {
					const n = ring.length;
					for (let i = 0, j = n - 2; i < n; j = i, i += 2) ops.push({ add: true, s: { t: 'capsule', x1: ring[j], y1: ring[j + 1], x2: ring[i], y2: ring[i + 1], r: w, fat: false } });
				}
			}
		}
		if (a.kind === 'plane') {
			for (const v of board.vias) if (v.net !== a.net) ops.push({ add: false, s: { t: 'disk', x: v.x, y: v.y, r: v.diameter / 2 + board.planeClearance } });
			for (const p of board.pads) if (p.layer === LAYER_MULTI && p.net !== a.net) ops.push({ add: false, s: { t: 'disk', x: p.x, y: p.y, r: (p.drill ?? 0.3) / 2 + 0.15 + board.planeClearance } });
		}
	}
	// 只画与该层铜皮同网络、真正连在平面上的焊盘/走线/过孔。其他网络的过孔在平面上有反焊盘，
	// 若把它们画成铜，会在反焊盘里形成孤岛，回流注入点吸附上去就会误报"平面不连通"
	const nets = new Set(board.areas.filter((a) => a.layer === pl).map((a) => a.net));
	for (const p of board.pads) if (p.layer === pl && nets.has(p.net)) ops.push({ add: true, s: { t: 'rings', rings: [p.shape] } });
	for (const t of board.tracks) if (t.layer === pl && nets.has(t.net)) ops.push({ add: true, s: { t: 'capsule', x1: t.x1, y1: t.y1, x2: t.x2, y2: t.y2, r: t.width / 2, fat: true } });
	for (const v of board.vias) if (nets.has(v.net)) ops.push({ add: true, s: { t: 'disk', x: v.x, y: v.y, r: v.diameter / 2 } });
	return { ops, outline: board.outline.map((r) => ({ add: true, s: { t: 'rings', rings: [r.outer, ...r.holes] } })) };
}

/** 板框掩码（没有板框时全为 1） */
export function outlineMaskOf(g: Grid, board: BoardModel): Uint8Array {
	const m = new Uint8Array((g.nx - 1) * (g.ny - 1));
	if (board.outline.length) for (const r of board.outline) fillRings(g, m, [r.outer, ...r.holes], 1, M);
	else m.fill(1);
	return m;
}

/** 按单元中心光栅化（与 planeMask 原实现逐步一致） */
export function rasterGeom(g: Grid, geom: PlaneGeom, outlineMask: Uint8Array): Uint8Array {
	const mask = new Uint8Array((g.nx - 1) * (g.ny - 1));
	for (const op of geom.ops) {
		const s = op.s;
		const v = op.add ? 1 : 0;
		if (s.t === 'rings') fillRings(g, mask, s.rings, v, M);
		else if (s.t === 'disk') fillDisk(g, mask, s.x, s.y, s.r, v, M);
		else fillCapsule(g, mask, s.x1, s.y1, s.x2, s.y2, s.r, v, M, s.fat);
	}
	for (let c = 0; c < mask.length; c++) mask[c] &= outlineMask[c];
	return mask;
}

// ---------------------------------------------------------------------------------------------
// 区间工具：扁平数组 [a0,b0,a1,b1,...]，升序且互不相交

function normalize(iv: number[], eps: number): number[] {
	const n = iv.length / 2;
	if (n <= 1) return iv.slice();
	const idx = Array.from({ length: n }, (_, k) => k).sort((p, q) => iv[2 * p] - iv[2 * q]);
	const out: number[] = [];
	for (const k of idx) {
		const a = iv[2 * k];
		const b = iv[2 * k + 1];
		if (out.length && a <= out[out.length - 1] + eps) out[out.length - 1] = Math.max(out[out.length - 1], b);
		else out.push(a, b);
	}
	return out;
}

function subtract(S: number[], T: number[]): number[] {
	const out: number[] = [];
	let q = 0;
	for (let p = 0; p < S.length; p += 2) {
		let a = S[p];
		const b = S[p + 1];
		while (q < T.length && T[q + 1] <= a) q += 2;
		let k = q;
		while (k < T.length && T[k] < b) {
			if (T[k] > a) out.push(a, T[k]);
			a = Math.max(a, T[k + 1]);
			k += 2;
		}
		if (a < b) out.push(a, b);
	}
	return out;
}

function intersect(S: number[], T: number[]): number[] {
	const out: number[] = [];
	let p = 0;
	let q = 0;
	while (p < S.length && q < T.length) {
		const a = Math.max(S[p], T[q]);
		const b = Math.min(S[p + 1], T[q + 1]);
		if (a < b) out.push(a, b);
		if (S[p + 1] < T[q + 1]) p += 2;
		else q += 2;
	}
	return out;
}

/** 胶囊（线段 + 半径 r）与直线 w = W 的交，沿线坐标 [lo,hi]；无交返回 null。坐标 (u,w)：u 沿线、w 垂直于线 */
function capsuleLine(ua: number, wa: number, ub: number, wb: number, r: number, W: number): [number, number] | null {
	let lo = Infinity;
	let hi = -Infinity;
	for (const [cu, cw] of [[ua, wa], [ub, wb]]) {
		const dl = W - cw;
		const h2 = r * r - dl * dl;
		if (h2 >= 0) {
			const h = Math.sqrt(h2);
			lo = Math.min(lo, cu - h);
			hi = Math.max(hi, cu + h);
		}
	}
	const du = ub - ua;
	const dw = wb - wa;
	const L = Math.hypot(du, dw);
	if (L > 0) {
		const tu = du / L;
		const tw = dw / L;
		let a = -Infinity;
		let b = Infinity;
		// 沿线段方向的投影 ∈ [0,L]
		const c1 = (W - wa) * tw;
		if (Math.abs(tu) > 1e-12) {
			let p = ua - c1 / tu;
			let q = ua + (L - c1) / tu;
			if (p > q) [p, q] = [q, p];
			a = Math.max(a, p);
			b = Math.min(b, q);
		}
		else if (c1 < 0 || c1 > L) a = Infinity;
		// 到线段所在直线的距离 ≤ r
		const c2 = (W - wa) * tu;
		if (Math.abs(tw) > 1e-12) {
			let p = ua + (c2 - r) / tw;
			let q = ua + (c2 + r) / tw;
			if (p > q) [p, q] = [q, p];
			a = Math.max(a, p);
			b = Math.min(b, q);
		}
		else if (Math.abs(c2) > r) a = Infinity;
		if (a <= b) {
			lo = Math.min(lo, a);
			hi = Math.max(hi, b);
		}
	}
	return lo <= hi ? [lo, hi] : null;
}

/** 一条线上按操作顺序合成：items 为 (操作序号, 沿线坐标)；同一操作的交点按偶奇规则成对 */
function compose(ops: CuOp[], opIdx: number[], u: number[], outline: { idx: number[]; u: number[] } | null, eps: number): number[] {
	const order = (idx: number[], uu: number[]): number[] => idx.map((_, k) => k).sort((p, q) => idx[p] - idx[q] || uu[p] - uu[q]);
	const ord = order(opIdx, u);
	let S: number[] = [];
	let run: number[] = [];
	let runAdd = true;
	let has = false;
	const flush = (): void => {
		if (!has) return;
		const T = normalize(run, eps);
		S = runAdd ? normalize([...S, ...T], eps) : subtract(S, T);
		run = [];
		has = false;
	};
	for (let p = 0; p < ord.length;) {
		const k = opIdx[ord[p]];
		let q = p;
		while (q < ord.length && opIdx[ord[q]] === k) q++;
		const add = ops[k].add;
		if (has && add !== runAdd) flush();
		runAdd = add;
		has = true;
		for (let r = p; r + 1 < q; r += 2) run.push(u[ord[r]], u[ord[r + 1]]);
		p = q;
	}
	flush();
	if (outline) {
		const oo = order(outline.idx, outline.u);
		const O: number[] = [];
		for (let p = 0; p < oo.length;) {
			const k = outline.idx[oo[p]];
			let q = p;
			while (q < oo.length && outline.idx[oo[q]] === k) q++;
			for (let r = p; r + 1 < q; r += 2) O.push(outline.u[oo[r]], outline.u[oo[r + 1]]);
			p = q;
		}
		S = intersect(S, normalize(O, eps));
	}
	return S;
}

/**
 * 一族等距平行线上的铜皮覆盖区间（单位 m，与光栅化同一套算式，保证单元中心判定一致）。
 * axis 0：水平线 y = base + (m+0.5)·step，沿线坐标 x；axis 1：竖直线 x = base + (m+0.5)·step，沿线坐标 y。
 */
function familyCover(geom: PlaneGeom, axis: 0 | 1, base: number, step: number, n: number, fatHalf: number, eps: number): number[][] {
	const items = (list: CuOp[]): { idx: number[][]; u: number[][] } => {
		const idx: number[][] = Array.from({ length: n }, () => []);
		const uu: number[][] = Array.from({ length: n }, () => []);
		const lineRange = (lo: number, hi: number): [number, number] => [Math.max(0, Math.floor((lo - base) / step - 0.5)), Math.min(n - 1, Math.ceil((hi - base) / step - 0.5))];
		const W = (m: number): number => base + (m + 0.5) * step;
		list.forEach((op, k) => {
			const s = op.s;
			if (s.t === 'rings') {
				for (const r of s.rings) {
					const nn = r.length;
					for (let a = 0, b = nn - 2; a < nn; b = a, a += 2) {
						const ua = (axis ? r[a + 1] : r[a]) * M;
						const wa = (axis ? r[a] : r[a + 1]) * M;
						const ub = (axis ? r[b + 1] : r[b]) * M;
						const wb = (axis ? r[b] : r[b + 1]) * M;
						if (wa === wb) continue;
						const [m0, m1] = lineRange(Math.min(wa, wb), Math.max(wa, wb));
						for (let m = m0; m <= m1; m++) {
							const Y = W(m);
							if (wa > Y !== wb > Y) {
								idx[m].push(k);
								uu[m].push(ua + ((Y - wa) * (ub - ua)) / (wb - wa));
							}
						}
					}
				}
			}
			else if (s.t === 'disk') {
				const cu = (axis ? s.y : s.x) * M;
				const cw = (axis ? s.x : s.y) * M;
				const r = s.r * M;
				const [m0, m1] = lineRange(cw - r, cw + r);
				for (let m = m0; m <= m1; m++) {
					const dl = W(m) - cw;
					const h2 = r * r - dl * dl;
					if (h2 < 0) continue;
					const h = Math.sqrt(h2);
					idx[m].push(k, k);
					uu[m].push(cu - h, cu + h);
				}
			}
			else {
				const r = (s.fat ? Math.max(s.r * M, fatHalf) : s.r * M);
				const ua = (axis ? s.y1 : s.x1) * M;
				const wa = (axis ? s.x1 : s.y1) * M;
				const ub = (axis ? s.y2 : s.x2) * M;
				const wb = (axis ? s.x2 : s.y2) * M;
				const [m0, m1] = lineRange(Math.min(wa, wb) - r, Math.max(wa, wb) + r);
				for (let m = m0; m <= m1; m++) {
					const iv = capsuleLine(ua, wa, ub, wb, r, W(m));
					if (!iv) continue;
					idx[m].push(k, k);
					uu[m].push(iv[0], iv[1]);
				}
			}
		});
		return { idx, u: uu };
	};
	const it = items(geom.ops);
	const ot = geom.outline.length ? items(geom.outline) : null;
	const out: number[][] = [];
	for (let m = 0; m < n; m++) out.push(compose(geom.ops, it.idx[m], it.u[m], ot ? { idx: ot.idx[m], u: ot.u[m] } : null, eps));
	return out;
}

/**
 * 两个相邻铜单元中心连线上只要有不是铜的地方（缝），就切断它们之间的网格边。
 * 返回切边（索引与 fx/fy 相同）与切断条数。
 */
export function faceCuts(g: Grid, geom: PlaneGeom, copper: Uint8Array): FaceCuts & { count: number } {
	const { x0, y0, d, nx, ny } = g;
	const C = nx - 1;
	const R = ny - 1;
	const eps = 1e-6 * d;
	const cutX = new Uint8Array(nx * R);
	const cutY = new Uint8Array(C * ny);
	let count = 0;
	const covered = (S: number[], p: number, a: number, b: number): [boolean, number] => {
		while (p < S.length && S[p + 1] < a - eps) p += 2;
		return [p < S.length && S[p] <= a + eps && S[p + 1] >= b - eps, p];
	};
	const rows = familyCover(geom, 0, y0, d, R, d / 2, eps);
	for (let j = 0; j < R; j++) {
		const S = rows[j];
		let p = 0;
		for (let i = 1; i < C; i++) {
			const a = j * C + i - 1;
			if (!copper[a] || !copper[a + 1]) continue;
			const [ok, p2] = covered(S, p, x0 + (i - 0.5) * d, x0 + (i + 0.5) * d);
			p = p2;
			if (!ok) {
				cutX[j * nx + i] = 1;
				count++;
			}
		}
	}
	const cols = familyCover(geom, 1, x0, d, C, d / 2, eps);
	for (let i = 0; i < C; i++) {
		const S = cols[i];
		let p = 0;
		for (let j = 1; j < R; j++) {
			if (!copper[(j - 1) * C + i] || !copper[j * C + i]) continue;
			const [ok, p2] = covered(S, p, y0 + (j - 0.5) * d, y0 + (j + 0.5) * d);
			p = p2;
			if (!ok) {
				cutY[j * C + i] = 1;
				count++;
			}
		}
	}
	// 擦边不算缝：中心连线只是擦到大空洞（反焊盘等）的圆角时，旁边一圈（相邻两格、三条边）能绕过去，
	// 切断它只会把空洞平白放大半格；真正贯穿的缝在两侧都绕不过去，保持切断。按切边原始状态判断，与遍历顺序无关
	const cu = (i: number, j: number): boolean => i >= 0 && j >= 0 && i < C && j < R && copper[j * C + i] === 1;
	const openX = (i: number, j: number): boolean => cutX[j * nx + i] === 0;
	const openY = (i: number, j: number): boolean => cutY[j * C + i] === 0;
	const reX: number[] = [];
	const reY: number[] = [];
	for (let j = 0; j < R; j++) {
		for (let i = 1; i < C; i++) {
			if (!cutX[j * nx + i]) continue;
			// 单元 (i−1,j)–(i,j)：从上方或下方绕
			const up = cu(i - 1, j + 1) && cu(i, j + 1) && openY(i - 1, j + 1) && openX(i, j + 1) && openY(i, j + 1);
			const dn = cu(i - 1, j - 1) && cu(i, j - 1) && openY(i - 1, j) && openX(i, j - 1) && openY(i, j);
			if (up || dn) reX.push(j * nx + i);
		}
	}
	for (let j = 1; j < R; j++) {
		for (let i = 0; i < C; i++) {
			if (!cutY[j * C + i]) continue;
			// 单元 (i,j−1)–(i,j)：从右侧或左侧绕
			const rt = cu(i + 1, j - 1) && cu(i + 1, j) && openX(i + 1, j - 1) && openY(i + 1, j) && openX(i + 1, j);
			const lf = cu(i - 1, j - 1) && cu(i - 1, j) && openX(i, j - 1) && openY(i - 1, j) && openX(i, j);
			if (rt || lf) reY.push(j * C + i);
		}
	}
	for (const k of reX) cutX[k] = 0;
	for (const k of reY) cutY[k] = 0;
	count -= reX.length + reY.length;
	return { cutX, cutY, count };
}

function bbOf(op: CuOp, fatHalf: number): [number, number, number, number] {
	if (op.bb) return op.bb;
	const s = op.s;
	let bb: [number, number, number, number];
	if (s.t === 'rings') {
		bb = [Infinity, Infinity, -Infinity, -Infinity];
		for (const r of s.rings) {
			for (let k = 0; k + 1 < r.length; k += 2) {
				if (r[k] < bb[0]) bb[0] = r[k];
				if (r[k + 1] < bb[1]) bb[1] = r[k + 1];
				if (r[k] > bb[2]) bb[2] = r[k];
				if (r[k + 1] > bb[3]) bb[3] = r[k + 1];
			}
		}
	}
	else if (s.t === 'disk') bb = [s.x - s.r, s.y - s.r, s.x + s.r, s.y + s.r];
	else {
		const r = s.fat ? Math.max(s.r, fatHalf) : s.r;
		bb = [Math.min(s.x1, s.x2) - r, Math.min(s.y1, s.y2) - r, Math.max(s.x1, s.x2) + r, Math.max(s.y1, s.y2) + r];
	}
	if (s.t !== 'capsule' || !s.fat) op.bb = bb;
	return bb;
}

/**
 * 线段 A→B（mm）上的铜皮覆盖区间，沿线距离（mm），已裁到 [0, 线长]。fatHalf：细走线的最小半宽（mm）。
 */
export function segmentCover(geom: PlaneGeom, ax: number, ay: number, bx: number, by: number, fatHalf = 0): number[] {
	const len = Math.hypot(bx - ax, by - ay);
	if (!(len > 0)) return [];
	const tx = (bx - ax) / len;
	const ty = (by - ay) / len;
	const U = (x: number, y: number): number => (x - ax) * tx + (y - ay) * ty;
	const V = (x: number, y: number): number => -(x - ax) * ty + (y - ay) * tx;
	const sb = [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
	const gather = (list: CuOp[]): { idx: number[]; u: number[] } => {
		const idx: number[] = [];
		const uu: number[] = [];
		list.forEach((op, k) => {
			const bb = bbOf(op, fatHalf);
			if (bb[0] > sb[2] || bb[2] < sb[0] || bb[1] > sb[3] || bb[3] < sb[1]) return;
			const s = op.s;
			if (s.t === 'rings') {
				for (const r of s.rings) {
					const nn = r.length;
					for (let a = 0, b = nn - 2; a < nn; b = a, a += 2) {
						const va = V(r[a], r[a + 1]);
						const vb = V(r[b], r[b + 1]);
						if (va > 0 !== vb > 0) {
							const ua = U(r[a], r[a + 1]);
							const ub = U(r[b], r[b + 1]);
							idx.push(k);
							uu.push(ua + ((0 - va) * (ub - ua)) / (vb - va));
						}
					}
				}
			}
			else if (s.t === 'disk') {
				const v = V(s.x, s.y);
				const h2 = s.r * s.r - v * v;
				if (h2 < 0) return;
				const h = Math.sqrt(h2);
				const u = U(s.x, s.y);
				idx.push(k, k);
				uu.push(u - h, u + h);
			}
			else {
				const r = s.fat ? Math.max(s.r, fatHalf) : s.r;
				const iv = capsuleLine(U(s.x1, s.y1), V(s.x1, s.y1), U(s.x2, s.y2), V(s.x2, s.y2), r, 0);
				if (!iv) return;
				idx.push(k, k);
				uu.push(iv[0], iv[1]);
			}
		});
		return { idx, u: uu };
	};
	const it = gather(geom.ops);
	const S = compose(geom.ops, it.idx, it.u, geom.outline.length ? gather(geom.outline) : null, 1e-9);
	return intersect(S, [0, len]);
}

/** 区间集合在 [0,len] 内的补集 */
export function complement(S: number[], len: number): number[] {
	return subtract([0, len], S);
}

/** 区间并（供调用方把额外的"视为有铜"的区间并进来） */
export function unionIntervals(S: number[], T: number[]): number[] {
	return normalize([...S, ...T], 1e-9);
}
