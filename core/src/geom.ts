/**
 * 几何工具：嘉立创EDA 多边形源数组解析（L/ARC/CARC/C/R/CIRCLE）、焊盘外形、点/环运算。
 * 约定：Y 向上、角度逆时针为正（与 API "负值顺时针" 一致）。
 */
import type { Region, Ring } from './board.ts';

/** 圆弧离散的最大弦长（与坐标同单位）和最少段数由调用方给定 */
export interface DiscretizeOpts {
	maxSeg: number;
}

const DEG = Math.PI / 180;

/** 在 out 末尾追加从 (x1,y1) 到 (x2,y2)、扫角 sweepDeg 的圆弧点（不含起点，含终点） */
export function appendArc(out: number[], x1: number, y1: number, x2: number, y2: number, sweepDeg: number, o: DiscretizeOpts): void {
	const th = sweepDeg * DEG;
	const cx0 = x2 - x1;
	const cy0 = y2 - y1;
	const chord = Math.hypot(cx0, cy0);
	if (chord === 0 || Math.abs(th) < 1e-9) {
		out.push(x2, y2);
		return;
	}
	const a = chord / 2;
	const dist = a / Math.tan(th / 2);
	const nxv = -cy0 / chord;
	const nyv = cx0 / chord;
	const cx = (x1 + x2) / 2 + dist * nxv;
	const cy = (y1 + y2) / 2 + dist * nyv;
	const r = Math.hypot(x1 - cx, y1 - cy);
	const phi0 = Math.atan2(y1 - cy, x1 - cx);
	const n = Math.max(2, Math.ceil((Math.abs(th) * r) / o.maxSeg), Math.ceil(Math.abs(th) / (15 * DEG)));
	for (let k = 1; k < n; k++) {
		const p = phi0 + (th * k) / n;
		out.push(cx + r * Math.cos(p), cy + r * Math.sin(p));
	}
	out.push(x2, y2);
}

export function circleRing(cx: number, cy: number, r: number, o: DiscretizeOpts): Ring {
	const n = Math.max(12, Math.ceil((2 * Math.PI * r) / o.maxSeg));
	const ring: Ring = [];
	for (let k = 0; k < n; k++) {
		const p = (2 * Math.PI * k) / n;
		ring.push(cx + r * Math.cos(p), cy + r * Math.sin(p));
	}
	return ring;
}

function rotatePts(ring: Ring, cx: number, cy: number, deg: number): Ring {
	if (!deg) return ring;
	const c = Math.cos(deg * DEG);
	const s = Math.sin(deg * DEG);
	const out: Ring = new Array(ring.length);
	for (let k = 0; k < ring.length; k += 2) {
		const dx = ring[k] - cx;
		const dy = ring[k + 1] - cy;
		out[k] = cx + dx * c - dy * s;
		out[k + 1] = cy + dx * s + dy * c;
	}
	return out;
}

/** 以 (cx,cy) 为中心的圆角矩形 */
export function roundRectRing(cx: number, cy: number, w: number, h: number, round: number, rot: number, o: DiscretizeOpts): Ring {
	const rr = Math.max(0, Math.min(round, w / 2, h / 2));
	const ring: Ring = [];
	const hw = w / 2;
	const hh = h / 2;
	if (rr <= 0) ring.push(cx - hw, cy - hh, cx + hw, cy - hh, cx + hw, cy + hh, cx - hw, cy + hh);
	else {
		const corners: Array<[number, number, number]> = [
			[cx + hw - rr, cy - hh + rr, -90],
			[cx + hw - rr, cy + hh - rr, 0],
			[cx - hw + rr, cy + hh - rr, 90],
			[cx - hw + rr, cy - hh + rr, 180],
		];
		const n = Math.max(2, Math.ceil(((Math.PI / 2) * rr) / o.maxSeg));
		for (const [ox, oy, a0] of corners) {
			for (let k = 0; k <= n; k++) {
				const p = (a0 + (90 * k) / n) * DEG;
				ring.push(ox + rr * Math.cos(p), oy + rr * Math.sin(p));
			}
		}
	}
	return rotatePts(ring, cx, cy, rot);
}

/** 解析单个多边形源数组为点环（单位不变）。keepClose=true 时保留与起点重合的终点（用于判断折线是否闭合） */
export function parsePolygonSource(src: ReadonlyArray<string | number>, o: DiscretizeOpts, keepClose = false): Ring {
	const out: number[] = [];
	let i = 0;
	let mode = 'L';
	const num = (k: number): number => Number(src[k]);
	while (i < src.length) {
		const tok = src[i];
		if (typeof tok === 'string') {
			const t = tok.toUpperCase();
			if (t === 'R') {
				// R x y width height rot round —— (x,y) 为左上角（Y 向上时矩形向 −y 方向展开）
				const x = num(i + 1);
				const y = num(i + 2);
				const w = num(i + 3);
				const h = num(i + 4);
				const rot = num(i + 5) || 0;
				const round = num(i + 6) || 0;
				const ring = roundRectRing(x + w / 2, y - h / 2, w, h, round, 0, o);
				return rotatePts(ring, x, y, rot);
			}
			if (t === 'CIRCLE') return circleRing(num(i + 1), num(i + 2), num(i + 3), o);
			if (t === 'ARC' || t === 'CARC') {
				const sweep = num(i + 1);
				const x2 = num(i + 2);
				const y2 = num(i + 3);
				const x1 = out[out.length - 2];
				const y1 = out[out.length - 1];
				appendArc(out, x1, y1, x2, y2, sweep, o);
				i += 4;
				mode = 'L';
				continue;
			}
			if (t === 'C') {
				mode = 'C';
				i++;
				continue;
			}
			mode = 'L';
			i++;
			continue;
		}
		if (mode === 'C') {
			// 三次贝塞尔：当前点 + 3 个控制点
			const x0 = out[out.length - 2];
			const y0 = out[out.length - 1];
			const x1 = num(i);
			const y1 = num(i + 1);
			const x2 = num(i + 2);
			const y2 = num(i + 3);
			const x3 = num(i + 4);
			const y3 = num(i + 5);
			const len = Math.hypot(x1 - x0, y1 - y0) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(x3 - x2, y3 - y2);
			const n = Math.max(4, Math.ceil(len / o.maxSeg));
			for (let k = 1; k <= n; k++) {
				const t = k / n;
				const a = (1 - t) ** 3;
				const b = 3 * (1 - t) ** 2 * t;
				const c = 3 * (1 - t) * t * t;
				const e = t ** 3;
				out.push(a * x0 + b * x1 + c * x2 + e * x3, a * y0 + b * y1 + c * y2 + e * y3);
			}
			i += 6;
			continue;
		}
		out.push(num(i), num(i + 1));
		i += 2;
	}
	// 去掉与起点重合的终点
	if (!keepClose && out.length >= 4 && out[0] === out[out.length - 2] && out[1] === out[out.length - 1]) out.length -= 2;
	return out;
}

/** 解析复杂多边形（单个或多个源数组）。第一个为外框，其余为孔（与 EDA 约定一致）。 */
export function parseComplexPolygon(src: unknown, o: DiscretizeOpts): Ring[] {
	if (!Array.isArray(src) || src.length === 0) return [];
	if (Array.isArray(src[0])) return (src as Array<Array<string | number>>).map((s) => parsePolygonSource(s, o)).filter((r) => r.length >= 6);
	const r = parsePolygonSource(src as Array<string | number>, o);
	return r.length >= 6 ? [r] : [];
}

export function ringsToRegion(rings: Ring[]): Region | null {
	if (!rings.length) return null;
	return { outer: rings[0], holes: rings.slice(1) };
}

/**
 * 焊盘外形（API TPCB_PrimitivePadShape）：
 *  ['ELLIPSE', w, h] | ['OVAL', w, h] | ['RECT', w, h, round] | ['NGON', d, n] | ['POLYGON', complexPolygon]
 */
export function padShapeRing(shape: unknown, x: number, y: number, rot: number, o: DiscretizeOpts): Ring {
	if (!Array.isArray(shape) || shape.length < 2) return circleRing(x, y, 0.1, o);
	const type = String(shape[0]).toUpperCase();
	if (type === 'ELLIPSE') {
		const w = Number(shape[1]);
		const h = Number(shape[2] ?? shape[1]);
		const n = Math.max(16, Math.ceil((Math.PI * Math.max(w, h)) / o.maxSeg));
		const ring: Ring = [];
		for (let k = 0; k < n; k++) {
			const p = (2 * Math.PI * k) / n;
			ring.push(x + (w / 2) * Math.cos(p), y + (h / 2) * Math.sin(p));
		}
		return rotatePts(ring, x, y, rot);
	}
	if (type === 'OVAL' || type === 'OBLONG') {
		const w = Number(shape[1]);
		const h = Number(shape[2]);
		return roundRectRing(x, y, w, h, Math.min(w, h) / 2, rot, o);
	}
	if (type === 'RECT' || type === 'RECTANGLE') return roundRectRing(x, y, Number(shape[1]), Number(shape[2]), Number(shape[3]) || 0, rot, o);
	if (type === 'NGON' || type === 'REGULAR_POLYGON') {
		const r = Number(shape[1]) / 2;
		const n = Math.max(3, Number(shape[2]) || 6);
		const ring: Ring = [];
		for (let k = 0; k < n; k++) {
			const p = (2 * Math.PI * k) / n;
			ring.push(x + r * Math.cos(p), y + r * Math.sin(p));
		}
		return rotatePts(ring, x, y, rot);
	}
	if (type === 'POLYGON' || type === 'POLYLINE_COMPLEX_POLYGON') {
		const rings = parseComplexPolygon(shape[1], o);
		if (!rings.length) return circleRing(x, y, 0.1, o);
		// 多边形焊盘坐标相对焊盘中心
		const ring = rings[0].map((v, k) => (k % 2 === 0 ? v + x : v + y));
		return rotatePts(ring, x, y, rot);
	}
	return circleRing(x, y, 0.1, o);
}

export function ringBBox(ring: Ring, bb: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity]): [number, number, number, number] {
	for (let k = 0; k < ring.length; k += 2) {
		if (ring[k] < bb[0]) bb[0] = ring[k];
		if (ring[k + 1] < bb[1]) bb[1] = ring[k + 1];
		if (ring[k] > bb[2]) bb[2] = ring[k];
		if (ring[k + 1] > bb[3]) bb[3] = ring[k + 1];
	}
	return bb;
}

export function pointInRing(ring: Ring, x: number, y: number): boolean {
	let inside = false;
	const n = ring.length;
	for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
		const xi = ring[i];
		const yi = ring[i + 1];
		const xj = ring[j];
		const yj = ring[j + 1];
		if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
	}
	return inside;
}

export function pointInRegion(r: Region, x: number, y: number): boolean {
	if (!pointInRing(r.outer, x, y)) return false;
	for (const h of r.holes) if (pointInRing(h, x, y)) return false;
	return true;
}

export function scaleRing(ring: Ring, s: number): Ring {
	return ring.map((v) => v * s);
}

export function dist2PointSeg(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
	const dx = x2 - x1;
	const dy = y2 - y1;
	const L = dx * dx + dy * dy;
	let t = L > 0 ? ((px - x1) * dx + (py - y1) * dy) / L : 0;
	t = Math.max(0, Math.min(1, t));
	const ex = x1 + t * dx - px;
	const ey = y1 + t * dy - py;
	return ex * ex + ey * ey;
}

export function ringArea(ring: Ring): number {
	let a = 0;
	const n = ring.length;
	for (let i = 0, j = n - 2; i < n; j = i, i += 2) a += ring[j] * ring[i + 1] - ring[i] * ring[j + 1];
	return a / 2;
}

/**
 * 把若干折线（[x0,y0,x1,y1,...]，可能是板框上独立的线段/圆弧）按端点相接串成闭合环。
 * 已闭合的折线（首尾重合）直接成环；串不成环的丢弃。
 */
export function chainToRings(polys: number[][], tol: number): Ring[] {
	const rings: Ring[] = [];
	const open: number[][] = [];
	const close = (p: number[]): boolean => p.length >= 8 && Math.hypot(p[0] - p[p.length - 2], p[1] - p[p.length - 1]) <= tol;
	for (const p of polys) {
		if (p.length < 4) continue;
		if (close(p)) rings.push(p.slice(0, p.length - 2));
		else open.push(p);
	}
	const used = new Array<boolean>(open.length).fill(false);
	for (let i = 0; i < open.length; i++) {
		if (used[i]) continue;
		used[i] = true;
		const cur = open[i].slice();
		for (let grew = true; grew && !close(cur);) {
			grew = false;
			const ex = cur[cur.length - 2];
			const ey = cur[cur.length - 1];
			for (let j = 0; j < open.length; j++) {
				if (used[j]) continue;
				const q = open[j];
				if (Math.hypot(q[0] - ex, q[1] - ey) <= tol) {
					for (let k = 2; k < q.length; k++) cur.push(q[k]);
				}
				else if (Math.hypot(q[q.length - 2] - ex, q[q.length - 1] - ey) <= tol) {
					for (let k = q.length - 4; k >= 0; k -= 2) cur.push(q[k], q[k + 1]);
				}
				else continue;
				used[j] = true;
				grew = true;
				break;
			}
		}
		if (close(cur)) rings.push(cur.slice(0, cur.length - 2));
	}
	return rings.filter((r) => r.length >= 6);
}

/** 按包含关系把环分组为区域：不被任何环包含的为外框，被外框直接包含的为孔（板内开槽） */
export function ringsToRegions(rings: Ring[]): Region[] {
	const sorted = [...rings].sort((a, b) => Math.abs(ringArea(b)) - Math.abs(ringArea(a)));
	const regions: Region[] = [];
	for (const r of sorted) {
		const host = regions.find((reg) => pointInRing(reg.outer, r[0], r[1]) && !reg.holes.some((h) => pointInRing(h, r[0], r[1])));
		if (host) host.holes.push(r);
		else regions.push({ outer: r, holes: [] });
	}
	return regions;
}
