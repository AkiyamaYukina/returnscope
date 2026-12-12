/**
 * 板级回流分析流水线：BoardModel + 网络名 → 回流电流分布、指标与问题清单。
 * 板模型单位 mm；求解器内部单位 m。
 */
import type { BoardModel, CopperLayer, Pad, Region, Track, Via } from './board.ts';
import { LAYER_MULTI } from './board.ts';
import { makeGrid, cellCenter, type Grid } from './grid.ts';
import { SolverContext, solve, MU0, type PlaneInput, type CurrentPath, type PlaneSolution, type SolveResult } from './solver.ts';
import type { DcResult } from './dc.ts';
import { cellField, returnPathLength, magneticMoment, planeInductanceTerm, verticalInductance, loopEField, cableCmEField, dBuV, type CellField, type Segment3 } from './metrics.ts';
import { nearestSet } from './raster.ts';
import { dist2PointSeg, pointInRegion, pointInRing, ringArea, ringBBox } from './geom.ts';
import { buildTopology, type FaceCuts, type Topology } from './topology.ts';
import { planeGeom, rasterGeom, outlineMaskOf, faceCuts, segmentCover, complement, unionIntervals, type PlaneGeom } from './cuts.ts';

const M = 1e-3; // mm → m
/** 0402 去耦电容本体的寄生电感（安装过孔作为竖直段另算） */
const CAP_ESL = 0.4e-9;
/** 回流过孔与信号过孔之间允许的最小间隙（mm）：理想参考的"紧挨着的回流孔"按它放 */
const VIA_GAP = 0.15;

export interface AnalyzeOptions {
	/** Hz；Infinity = 高频（纯电感）极限，0 = 直流 */
	freq?: number;
	/** 网格长边最大节点数（默认 128） */
	maxNodes?: number;
	/** 每个介质厚度至少几个网格（默认 3，受 maxNodes 限制） */
	cellsPerH?: number;
	/** 信号电流（A），默认 1 */
	current?: number;
	/** 指定驱动端焊盘 */
	driverPadId?: string;
	/** 计算附加电感 ΔL（需要额外一次理想平面求解），默认 true */
	computeDeltaL?: boolean;
	/** 端点就近地连接搜索半径（mm），默认 3 */
	terminalRadius?: number;
	/** 换层回流转移搜索半径（mm），默认 5 */
	transferRadius?: number;
	/** 只分析这些走线（例如画布中选中的） */
	trackIds?: string[];
	/** 跨调用缓存（同一板子、同一网络与精度下，直流解/高频解/ΔL 与频率无关，可复用） */
	cache?: Map<string, unknown>;
	/** 指定计算区域 [x0,y0,x1,y1]（mm），不再自动确定；用于验证自动区域是否截掉了回流 */
	window?: [number, number, number, number];
	/** 指定求偶极矩（环路面积）的原点（mm）；电流系统闭合时结果与原点无关，用于验证 */
	momentOrigin?: [number, number];
	/** 内部：夹在两个参考平面之间的走线层的分流（走线层 ID → 分到第一个参考平面的比例）。不给时按能量最小自动求 */
	splits?: Record<number, number>;
	/** 内部：只算到某一步就返回（grid 计算区域；lact 实际环路电感；lideal 理想参考的环路电感） */
	stopAfter?: 'grid' | 'lact' | 'lideal';
	/** 内部：理想参考的环路电感（nH），给了就不再求理想解 */
	idealLnH?: number;
}

interface CacheEntry {
	ctx?: SolverContext;
	labels?: string;
	dc?: DcResult[];
	hf?: SolveResult;
	deltaL?: number;
}

export type IssueKind = 'split-crossing' | 'plane-edge' | 'no-return-via' | 'far-return-via' | 'no-reference' | 'disconnected' | 'far-ground' | 'unrouted';

export interface Issue {
	kind: IssueKind;
	severity: 'high' | 'medium' | 'low';
	/** 走线所在层（或平面层） */
	layer: number;
	x: number;
	y: number;
	message: string;
	lengthMm?: number;
	distanceMm?: number;
	/** 跨分割：回流绕过这道缝要多走的路（mm）；缝通到板边、平面上绕不过去时不给 */
	detourMm?: number;
	/** 贴边：走线离铜皮边缘至少要留的距离（3h，mm） */
	needMm?: number;
	trackId?: string;
	/** 换层类问题：需要在其间转移回流的参考平面（图层 ID）及其网络；跨分割：缝两侧是不同网络时的两个网络 */
	planes?: number[];
	nets?: string[];
	/** 换层类问题：与 planes 一一对应的、换层点下方那块铜的网络 */
	planeNets?: string[];
	/** 跨分割：最近一颗承载回流的跨接电容离跨缝处的距离（mm） */
	bridgeMm?: number;
}

export interface PlaneView {
	layerId: number;
	name: string;
	net: string;
	z: number;
	/** 单元铜掩码（与 grid 对应） */
	copper: Uint8Array;
	field: CellField;
	/** 等效回流路径长度（mm） */
	returnPathMm: number;
	ok: boolean;
}

export interface TraceView {
	id: string;
	layer: number;
	x1: number;
	y1: number;
	x2: number;
	y2: number;
	width: number;
	/** 沿 (x1,y1)→(x2,y2) 的电流（A），0 表示不承载信号电流 */
	current: number;
}

export interface SourceView {
	layerId: number;
	x: number;
	y: number;
	current: number;
	kind: 'terminal' | 'transfer';
}

export interface NetAnalysis {
	net: string;
	freq: number;
	ok: boolean;
	/** 网格（mm） */
	grid: { x0: number; y0: number; d: number; nx: number; ny: number };
	planes: PlaneView[];
	traces: TraceView[];
	vias: Array<{ x: number; y: number; d: number; net: string; signal: boolean }>;
	sources: SourceView[];
	refs: Array<{ layer: number; layerName: string; refs: Array<{ layerId: number; name: string; fraction: number; net: string; coverage: number }> }>;
	metrics: {
		traceLengthMm: number;
		returnPathMm: number;
		detourMm: number;
		deltaLnH?: number;
		loopAreaMm2?: number;
		/** 差模辐射估算：板上环路本身，每 mA 谐波电流在 100 MHz、3 m 处（dBμV/m）。只算板上小环，是下限 */
		emi100MHzPerMa?: number;
		/** 共模辐射估算：ΔL 上的压降驱动 1 m 线缆，每 mA 谐波电流在 100 MHz、3 m 处（dBμV/m）。ΔL 很小时不给 */
		emiCm100MHzPerMa?: number;
		/** 有换层点找不到任何回流通道（板上没有对应的去耦电容 / 过孔） */
		noReturnPath?: boolean;
		/** 实际 / 理想参考的环路电感（nH），ΔL 是两者之差 */
		lActNh?: number;
		lIdealNh?: number;
	};
	issues: Issue[];
	warnings: string[];
	solve: { iterations: number; converged: boolean; ms: number };
}

// ---------------------------------------------------------------------------

interface Ref {
	layer: CopperLayer;
	fraction: number;
	net: string;
	coverage: number;
}

interface Loc {
	x: number;
	y: number;
	w: number;
	/** 去耦电容：各网络一侧的焊盘位置（GND 侧注入 GND 平面，电源侧注入电源平面） */
	perNet?: Record<string, [number, number]>;
	/** 电容本体所在铜层高度（mm） */
	capZ?: number;
}

class UnionFind {
	p: Int32Array;
	constructor(n: number) {
		this.p = new Int32Array(n);
		for (let i = 0; i < n; i++) this.p[i] = i;
	}

	find(a: number): number {
		while (this.p[a] !== a) {
			this.p[a] = this.p[this.p[a]];
			a = this.p[a];
		}
		return a;
	}

	union(a: number, b: number): void {
		const ra = this.find(a);
		const rb = this.find(b);
		if (ra !== rb) this.p[rb] = ra;
	}
}

const sevRank = { high: 0, medium: 1, low: 2 } as const;
const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** 板上某层某点是否有铜（排除指定网络），返回该铜的网络名或 null */
function copperNetAt(board: BoardModel, layer: CopperLayer, x: number, y: number, excludeNet: string, bbCache: Map<Region, number[]>): string | null {
	for (const a of board.areas) {
		if (a.layer !== layer.id || a.net === excludeNet) continue;
		for (const r of a.regions) {
			let bb = bbCache.get(r);
			if (!bb) {
				bb = ringBBox(r.outer);
				bbCache.set(r, bb);
			}
			if (x < bb[0] || x > bb[2] || y < bb[1] || y > bb[3]) continue;
			if (pointInRegion(r, x, y)) return a.net;
		}
	}
	return null;
}

/** 焊盘铜皮与以 (x, y) 为圆心、半径 tol 的圆有没有重叠：走线线头、过孔焊环压到焊盘边上也算连上 */
function padContains(p: Pad, x: number, y: number, tol: number): boolean {
	if (Math.hypot(p.x - x, p.y - y) <= tol) return true;
	const r = p.shape;
	if (r.length < 6) return false;
	if (pointInRing(r, x, y)) return true;
	const t2 = tol * tol;
	for (let i = 0; i < r.length; i += 2) {
		const j = (i + 2) % r.length;
		if (dist2PointSeg(x, y, r[i], r[i + 1], r[j], r[j + 1]) <= t2) return true;
	}
	return false;
}

/**
 * 走线中间接出去的结构（T 形接头、走线从过孔或焊盘上直接穿过）：把这段走线在接点处拆开，否则走线图里
 * 它们互不相连，会误报"没布通"。拆开的各段沿用原走线的 id，定位回编辑器仍是那条走线。
 */
function splitAtJunctions(tracks: Track[], vias: Via[], pads: Pad[]): Track[] {
	const out: Track[] = [];
	for (const b of tracks) {
		const dx = b.x2 - b.x1;
		const dy = b.y2 - b.y1;
		const L2 = dx * dx + dy * dy;
		const len = Math.sqrt(L2);
		const cuts: Array<[number, number, number]> = []; // [t, x, y]
		const at = (x: number, y: number, tol: number, snap: boolean): void => {
			const t = ((x - b.x1) * dx + (y - b.y1) * dy) / L2;
			const end = Math.max(0.5 * b.width, 0.01);
			// 落在两端附近的交给端点合并处理
			if (t * len <= end || (1 - t) * len <= end) return;
			const px = b.x1 + t * dx;
			const py = b.y1 + t * dy;
			if (Math.hypot(px - x, py - y) <= tol) cuts.push(snap ? [t, x, y] : [t, px, py]);
		};
		if (len > 1e-6) {
			for (const a of tracks) {
				if (a === b || a.layer !== b.layer) continue;
				const tol = Math.max(0.5 * Math.max(a.width, b.width), 0.01);
				at(a.x1, a.y1, tol, true);
				at(a.x2, a.y2, tol, true);
			}
			for (const v of vias) at(v.x, v.y, 0.5 * (v.diameter + b.width), true);
			for (const p of pads) {
				if (p.layer !== b.layer && p.layer !== LAYER_MULTI) continue;
				// 焊盘中心在走线中心线上的投影落在焊盘里：走线从焊盘上穿过
				const t = ((p.x - b.x1) * dx + (p.y - b.y1) * dy) / L2;
				if (padContains(p, b.x1 + t * dx, b.y1 + t * dy, 0.5 * b.width)) at(p.x, p.y, Infinity, false);
			}
		}
		if (!cuts.length) {
			out.push(b);
			continue;
		}
		cuts.sort((p, q) => p[0] - q[0]);
		let x0 = b.x1;
		let y0 = b.y1;
		for (const [, x, y] of [...cuts, [1, b.x2, b.y2] as [number, number, number]]) {
			if (Math.hypot(x - x0, y - y0) < 1e-4) continue;
			out.push({ ...b, x1: x0, y1: y0, x2: x, y2: y });
			x0 = x;
			y0 = y;
		}
	}
	return out;
}

/** 跨接电容候选：两个焊盘、贴装层高度（mm）、离回流路径的距离（mm） */
interface Bridge {
	designator: string;
	pads: [Pad, Pad];
	z: number;
	dist: number;
}

/** 某层铺铜占板子面积的比例：大面积铺铜的层按参考平面看待；稀疏的信号层上走线下方没铜时，参考平面要隔着它往外找 */
const fillCache = new WeakMap<BoardModel, Map<number, number>>();
function layerFill(board: BoardModel, layer: number): number {
	let m = fillCache.get(board);
	if (!m) fillCache.set(board, (m = new Map()));
	let f = m.get(layer);
	if (f === undefined) {
		const area = (r: Region): number => Math.abs(ringArea(r.outer)) - r.holes.reduce((s, h) => s + Math.abs(ringArea(h)), 0);
		const board_ = board.outline.reduce((s, r) => s + area(r), 0);
		const cu = board.areas.filter((a) => a.layer === layer).reduce((s, a) => s + a.regions.reduce((t, r) => t + area(r), 0), 0);
		f = board_ > 0 ? cu / board_ : 1;
		m.set(layer, f);
	}
	return f;
}

function trackLen(t: Track): number {
	return Math.hypot(t.x2 - t.x1, t.y2 - t.y1);
}

export function listSignalNets(board: BoardModel): string[] {
	const planeNets = new Set(board.areas.map((a) => a.net));
	const nets = new Set<string>();
	for (const t of board.tracks) if (t.net && !planeNets.has(t.net)) nets.add(t.net);
	return [...nets].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN', { numeric: true }));
}

/**
 * 单网络回流分析。
 *
 * 夹在两个参考平面之间的走线（多层板的内层），回流在两个平面上怎么分不能按距离定死：比如一侧是电源层、
 * 换层处附近没有去耦电容，而另一侧的地层旁边就有地过孔，高频回流会更多地走地层。这里在分到第一个平面
 * 0、0.5、1 三个比例下各算一次实际环路电感，取最小处（电流走总磁能最小的路径）；ΔL 的基准仍是按距离分流的理想情况，
 * 几次计算用同一张网格。只有一个参考平面的走线不受影响。
 */
export function analyzeNet(board: BoardModel, net: string, opts: AnalyzeOptions = {}): NetAnalysis {
	if (opts.splits || opts.stopAfter || opts.idealLnH !== undefined || opts.computeDeltaL === false) return analyzeNetCore(board, net, opts);
	const g = analyzeNetCore(board, net, { ...opts, stopAfter: 'grid' });
	const dual = g.ok ? g.refs.filter((r) => r.refs.length === 2) : [];
	if (!dual.length) return analyzeNetCore(board, net, opts);
	const gd = g.grid;
	const window: [number, number, number, number] = [gd.x0, gd.y0, gd.x0 + (gd.nx - 1) * gd.d, gd.y0 + (gd.ny - 1) * gd.d];
	const base: AnalyzeOptions = { ...opts, window };
	// 找分流比例只要个大概：同一计算区域、粗一点的网格
	const probe: AnalyzeOptions = { ...base, maxNodes: Math.min(64, opts.maxNodes ?? 128) };
	const geo: Record<number, number> = Object.fromEntries(dual.map((r) => [r.layer, r.refs[0].fraction]));
	const splits = { ...geo };
	for (const r of dual) {
		const xs = [0, 0.5, 1];
		// 算不出的比例（那一层的回流不连通、换层处没有通道）当作代价无穷大：回流不会去走
		const ys = xs.map((x) => analyzeNetCore(board, net, { ...probe, splits: { ...splits, [r.layer]: x }, stopAfter: 'lact' }).metrics.lActNh ?? Infinity);
		if (ys.every((y) => !Number.isFinite(y))) continue;
		const [y0, y1, y2] = ys;
		// 三点都算得出：过三点的抛物线 y = a·x² + b·x + c（x = 0, 0.5, 1），开口向上且顶点在区间内取顶点；否则取三点里最小的
		const a = 2 * (y0 - 2 * y1 + y2);
		const b = -3 * y0 + 4 * y1 - y2;
		const xv = ys.every(Number.isFinite) && a > 1e-9 ? -b / (2 * a) : NaN;
		splits[r.layer] = xv > 0 && xv < 1 ? xv : xs[ys.indexOf(Math.min(...ys))];
	}
	if (dual.every((r) => Math.abs(splits[r.layer] - geo[r.layer]) < 0.02)) return analyzeNetCore(board, net, opts);
	// 计算区域按找到的分流重新确定：按距离分流时回流会经过的电源岛、跨接电容，实际不走了就不必包进来（区域小、网格细）
	const g2 = analyzeNetCore(board, net, { ...opts, splits, stopAfter: 'grid' }).grid;
	const fin: AnalyzeOptions = g2.nx > 1 ? { ...opts, window: [g2.x0, g2.y0, g2.x0 + (g2.nx - 1) * g2.d, g2.y0 + (g2.ny - 1) * g2.d] } : base;
	const lIdeal = analyzeNetCore(board, net, { ...fin, splits: geo, stopAfter: 'lideal' }).metrics.lIdealNh;
	let res = analyzeNetCore(board, net, { ...fin, splits, idealLnH: lIdeal });
	if (res.metrics.deltaLnH === undefined && dual.length <= 3) {
		// 比例是在粗网格上找的：比网格还窄的铜颈在粗网格上可能被看成连着、到了细网格才断开，这时按找到的比例反而走不通。
		// 退回各层只走一侧的组合里、在当前网格上算得出且电感最小的那个
		let best: Record<number, number> | null = null;
		let bl = Infinity;
		for (let mask = 0; mask < 1 << dual.length; mask++) {
			const sp = { ...splits };
			dual.forEach((r, k) => (sp[r.layer] = (mask >> k) & 1));
			const l = analyzeNetCore(board, net, { ...fin, splits: sp, stopAfter: 'lact' }).metrics.lActNh;
			if (l !== undefined && l < bl) {
				bl = l;
				best = sp;
			}
		}
		if (best) res = analyzeNetCore(board, net, { ...fin, splits: best, idealLnH: lIdeal });
	}
	res.solve.ms = res.solve.ms + g.solve.ms;
	return res;
}

function analyzeNetCore(board: BoardModel, net: string, opts: AnalyzeOptions = {}): NetAnalysis {
	const t0 = now();
	const freq = opts.freq ?? Infinity;
	const I = opts.current ?? 1;
	const maxNodes = opts.maxNodes ?? 128;
	const cellsPerH = opts.cellsPerH ?? 3;
	const rTerm = opts.terminalRadius ?? 3;
	const rTr = opts.transferRadius ?? 5;
	const warnings: string[] = [];
	const issues: Issue[] = [];
	const stack = board.stackup;
	const cacheKey = JSON.stringify({ net, maxNodes, cellsPerH, I, d: opts.driverPadId ?? '', t: opts.trackIds ?? null, rTerm, rTr, w: opts.window ?? null, s: opts.splits ?? null, sa: opts.stopAfter ?? '', il: opts.idealLnH ?? null });
	let entry = opts.cache?.get(cacheKey) as CacheEntry | undefined;
	if (opts.cache && !entry) {
		entry = {};
		opts.cache.set(cacheKey, entry);
	}
	const layerById = new Map(stack.copper.map((c) => [c.id, c]));
	const empty = (msg: string): NetAnalysis => ({
		net,
		freq,
		ok: false,
		grid: { x0: 0, y0: 0, d: 1, nx: 0, ny: 0 },
		planes: [],
		traces: [],
		vias: [],
		sources: [],
		refs: [],
		metrics: { traceLengthMm: 0, returnPathMm: 0, detourMm: 0 },
		issues,
		warnings: [...warnings, msg],
		solve: { iterations: 0, converged: false, ms: now() - t0 },
	});

	// ---- 1. 网络几何与连通 ----
	const idSet = opts.trackIds ? new Set(opts.trackIds) : null;
	const vias = board.vias.filter((v) => v.net === net);
	const pads = board.pads.filter((p) => p.net === net);
	const tracks = splitAtJunctions(board.tracks.filter((t) => t.net === net && layerById.has(t.layer) && (!idSet || idSet.has(t.id))), vias, pads);
	if (!tracks.length) return empty(`网络 ${net} 没有可分析的走线`);
	const T = tracks.length;
	const V0 = 2 * T;
	const P0 = V0 + vias.length;
	const uf = new UnionFind(P0 + pads.length);
	const ept = (k: number): [number, number, number] => {
		const t = tracks[k >> 1];
		return k & 1 ? [t.x2, t.y2, t.layer] : [t.x1, t.y1, t.layer];
	};
	for (let a = 0; a < V0; a++) {
		const [xa, ya, la] = ept(a);
		const wa = tracks[a >> 1].width;
		for (let b = a + 1; b < V0; b++) {
			const [xb, yb, lb] = ept(b);
			if (la !== lb) continue;
			const tol = Math.max(0.5 * Math.min(wa, tracks[b >> 1].width), 0.01);
			if (Math.hypot(xa - xb, ya - yb) <= tol) uf.union(a, b);
		}
		vias.forEach((v, k) => {
			if (Math.hypot(v.x - xa, v.y - ya) <= (v.diameter + wa) / 2) uf.union(a, V0 + k);
		});
		pads.forEach((p, k) => {
			if ((p.layer === la || p.layer === LAYER_MULTI) && padContains(p, xa, ya, wa / 2)) uf.union(a, P0 + k);
		});
	}
	vias.forEach((v, k) => pads.forEach((p, q) => {
		if (padContains(p, v.x, v.y, v.diameter / 2)) uf.union(V0 + k, P0 + q);
	}));
	const root = (k: number): number => uf.find(k);
	const nodePos = new Map<number, [number, number]>();
	for (let k = 0; k < V0; k++) {
		const r = root(k);
		if (!nodePos.has(r)) nodePos.set(r, [ept(k)[0], ept(k)[1]]);
	}
	vias.forEach((v, k) => nodePos.set(root(V0 + k), [v.x, v.y]));
	pads.forEach((p, k) => nodePos.set(root(P0 + k), [p.x, p.y]));
	const padOfRoot = new Map<number, Pad>();
	pads.forEach((p, k) => {
		if (!padOfRoot.has(root(P0 + k))) padOfRoot.set(root(P0 + k), p);
	});
	const viaRoots = new Set(vias.map((_, k) => root(V0 + k)));

	// 邻接
	const adj = new Map<number, Array<{ t: number; other: number; forward: boolean }>>();
	for (let t = 0; t < T; t++) {
		const a = root(2 * t);
		const b = root(2 * t + 1);
		if (a === b) continue;
		if (!adj.has(a)) adj.set(a, []);
		if (!adj.has(b)) adj.set(b, []);
		adj.get(a)!.push({ t, other: b, forward: true });
		adj.get(b)!.push({ t, other: a, forward: false });
	}
	// 端点：焊盘；无焊盘则取度为 1 的悬空端
	let terminals = [...padOfRoot.keys()].filter((r) => adj.has(r));
	if (terminals.length < 2) {
		const ends = [...adj.keys()].filter((r) => adj.get(r)!.length === 1);
		terminals = [...new Set([...terminals, ...ends])];
		if (!padOfRoot.size) warnings.push('网络没有焊盘端点，按走线两端作为源/受端');
	}
	if (terminals.length < 2) return empty(`网络 ${net} 未形成两端连接（可能未布通）`);
	// 驱动端：指定焊盘 → 引脚最多的器件 → 第一个
	let driver = terminals[0];
	if (opts.driverPadId) {
		const k = pads.findIndex((p) => p.id === opts.driverPadId);
		if (k >= 0) driver = root(P0 + k);
	}
	else {
		let best = -1;
		for (const r of terminals) {
			const p = padOfRoot.get(r);
			const comp = p?.componentId ? board.components.find((c) => c.id === p.componentId) : undefined;
			const n = comp ? comp.padIds.length : 0;
			if (n > best) {
				best = n;
				driver = r;
			}
		}
	}
	// BFS
	const parent = new Map<number, { t: number; from: number; forward: boolean }>();
	const seen = new Set([driver]);
	const queue = [driver];
	while (queue.length) {
		const u = queue.shift()!;
		for (const e of adj.get(u) ?? []) {
			if (seen.has(e.other)) continue;
			seen.add(e.other);
			parent.set(e.other, { t: e.t, from: u, forward: e.forward });
			queue.push(e.other);
		}
	}
	const receivers = terminals.filter((r) => r !== driver && seen.has(r));
	const unreached = terminals.filter((r) => r !== driver && !seen.has(r));
	for (const r of unreached) {
		const [x, y] = nodePos.get(r)!;
		issues.push({ kind: 'unrouted', severity: 'medium', layer: tracks[0].layer, x, y, message: `端点 ${padOfRoot.get(r)?.designator ?? ''}${padOfRoot.get(r)?.number ? `.${padOfRoot.get(r)!.number}` : ''} 与驱动端不连通（未布通）` });
	}
	if (!receivers.length) return empty('没有与驱动端连通的受端');
	const tCur = new Float64Array(T); // 沿 (x1,y1)→(x2,y2) 的电流
	for (const r of receivers) {
		let u = r;
		while (u !== driver) {
			const p = parent.get(u)!;
			tCur[p.t] += ((p.forward ? 1 : -1) * I) / receivers.length;
			u = p.from;
		}
	}

	// ---- 2. 参考平面 ----
	const bbCache = new Map<Region, number[]>();
	const usedLayers = [...new Set(tracks.filter((_, k) => tCur[k] !== 0).map((t) => t.layer))];
	const refsOf = new Map<number, Ref[]>();
	const refsView: NetAnalysis['refs'] = [];
	for (const L of usedLayers) {
		const li = stack.copper.findIndex((c) => c.id === L);
		const layer = stack.copper[li];
		const samples: Array<[number, number]> = [];
		tracks.forEach((t, k) => {
			if (t.layer !== L || tCur[k] === 0) return;
			const n = Math.max(1, Math.ceil(trackLen(t) / 0.2));
			for (let s = 0; s <= n; s++) samples.push([t.x1 + ((t.x2 - t.x1) * s) / n, t.y1 + ((t.y2 - t.y1) * s) / n]);
		});
		const cands: Ref[] = [];
		// 上下各找一层参考：紧邻层是稀疏的信号层（铺铜不到板子一半）且走线下方没铜时，隔着它再往外找一层
		// （例如 8 层板 S03 / S04 两层信号相邻，S04 上走线的参考是 S03 外侧的 GND02）。大面积铺铜的层上出现空洞，照常报问题
		const look = (nb: CopperLayer): Ref | null => {
			const count = new Map<string, number>();
			let cov = 0;
			for (const [x, y] of samples) {
				const nn = nb.kind === 'plane' ? copperNetAt(board, nb, x, y, net, bbCache) ?? '' : copperNetAt(board, nb, x, y, net, bbCache);
				if (nn !== null) {
					cov++;
					count.set(nn, (count.get(nn) ?? 0) + 1);
				}
			}
			const coverage = samples.length ? cov / samples.length : 0;
			let dom = '';
			let dn = -1;
			for (const [k, v] of count) {
				if (v > dn) {
					dn = v;
					dom = k;
				}
			}
			return coverage > 0 ? { layer: nb, fraction: 0, net: dom, coverage } : null;
		};
		for (const d of [-1, 1]) {
			const near = stack.copper[li + d];
			if (!near) continue;
			const r = look(near);
			const far = stack.copper[li + 2 * d];
			const r2 = (!r || r.coverage < 0.3) && layerFill(board, near.id) < 0.5 && far ? look(far) : null;
			if (r2 && r2.coverage >= 0.3) cands.push(r2);
			else if (r) cands.push(r);
		}
		let refs = cands.filter((c) => c.coverage >= 0.3);
		if (refs.length === 2) {
			const hA = Math.abs(refs[0].layer.z - layer.z);
			const hB = Math.abs(refs[1].layer.z - layer.z);
			refs[0].fraction = hB / (hA + hB);
			refs[1].fraction = hA / (hA + hB);
			const sp = opts.splits?.[L];
			if (sp !== undefined) {
				refs[0].fraction = sp;
				refs[1].fraction = 1 - sp;
			}
		}
		else if (refs.length === 1) refs[0].fraction = 1;
		else {
			// 没有参考的长度决定严重程度：焊盘出线这种 1 mm 以内的线头影响很小
			const on = tracks.filter((tt, k) => tt.layer === L && tCur[k] !== 0);
			const len = on.reduce((a, tt) => a + trackLen(tt), 0);
			const t = on.reduce((a, b) => (trackLen(b) > trackLen(a) ? b : a), on[0]);
			issues.push({ kind: 'no-reference', severity: len > 5 ? 'high' : len > 1 ? 'medium' : 'low', layer: L, trackId: t.id, x: (t.x1 + t.x2) / 2, y: (t.y1 + t.y2) / 2, lengthMm: len, message: `${layer.name} 上有 ${len.toFixed(1)} mm 走线下方没有连续的参考平面（相邻层铜皮覆盖 <30%）` });
			refs = [];
		}
		refsOf.set(L, refs);
		refsView.push({ layer: L, layerName: layer.name, refs: refs.map((r) => ({ layerId: r.layer.id, name: r.layer.name, fraction: r.fraction, net: r.net, coverage: r.coverage })) });
	}
	const refPlanes = new Map<number, { layer: CopperLayer; net: string }>();
	for (const rs of refsOf.values()) for (const r of rs) if (!refPlanes.has(r.layer.id)) refPlanes.set(r.layer.id, { layer: r.layer, net: r.net });

	// ---- 3. 回流注入：按节点汇总各平面净电流 ----
	const q = new Map<number, Map<number, number>>(); // root → plane → current
	const addQ = (r: number, pl: number, v: number): void => {
		if (!q.has(r)) q.set(r, new Map());
		const m = q.get(r)!;
		m.set(pl, (m.get(pl) ?? 0) + v);
	};
	tracks.forEach((t, k) => {
		const c = tCur[k];
		if (c === 0) return;
		const a = root(2 * k);
		const b = root(2 * k + 1);
		const [start, end] = c > 0 ? [a, b] : [b, a];
		for (const r of refsOf.get(t.layer) ?? []) {
			addQ(end, r.layer.id, r.fraction * Math.abs(c));
			addQ(start, r.layer.id, -r.fraction * Math.abs(c));
		}
	});
	const planeNetOf = (pl: number): string => refPlanes.get(pl)?.net ?? '';
	/**
	 * 平面在某点的网络：同一层上有几块不同网络的铜（分成几块的电源层）时，取该点下方那块铜的网络；
	 * 点落在反焊盘或空隙里就在 0.5–1.5 mm 的圆上取样按多数定。只有一个网络的平面直接用它。
	 */
	const localNetCache = new Map<string, string>();
	const localNet = (pl: number, x: number, y: number): string => {
		const dflt = planeNetOf(pl);
		if (!board.areas.some((a) => a.layer === pl && a.net !== dflt && a.net !== net)) return dflt;
		const key = `${pl}|${x.toFixed(3)}|${y.toFixed(3)}`;
		const hit = localNetCache.get(key);
		if (hit !== undefined) return hit;
		const layer = layerById.get(pl)!;
		let got = copperNetAt(board, layer, x, y, net, bbCache);
		if (!got) {
			const count = new Map<string, number>();
			for (const rr of [0.5, 1, 1.5]) {
				for (let k = 0; k < 8; k++) {
					const n2 = copperNetAt(board, layer, x + rr * Math.cos((k * Math.PI) / 4), y + rr * Math.sin((k * Math.PI) / 4), net, bbCache);
					if (n2) count.set(n2, (count.get(n2) ?? 0) + 1);
				}
				if (count.size) break;
			}
			got = [...count].sort((p2, q2) => q2[1] - p2[1])[0]?.[0] ?? null;
		}
		const out = got ?? dflt;
		localNetCache.set(key, out);
		return out;
	};
	const padById = new Map(board.pads.map((p) => [p.id, p]));
	/** 端点的地连接：就近的平面网络过孔/通孔焊盘（10 mm 内取最近，超出 rTerm 时提示） */
	const groundLocs = (px: number, py: number, pl: number): { locs: Loc[]; dist: number; net: string } => {
		const gnet = localNet(pl, px, py);
		let best: Loc | null = null;
		let bd = Infinity;
		if (gnet) {
			for (const v of board.vias) {
				if (v.net !== gnet) continue;
				const dd = Math.hypot(v.x - px, v.y - py);
				if (dd < bd) {
					bd = dd;
					best = { x: v.x, y: v.y, w: 1 };
				}
			}
			for (const p of board.pads) {
				if (p.net !== gnet || p.layer !== LAYER_MULTI) continue;
				const dd = Math.hypot(p.x - px, p.y - py);
				if (dd < bd) {
					bd = dd;
					best = { x: p.x, y: p.y, w: 1 };
				}
			}
		}
		if (best && bd <= Math.max(rTerm, 10)) return { locs: [best], dist: bd, net: gnet };
		return { locs: [{ x: px, y: py, w: 1 }], dist: bd, net: gnet };
	};
	/** 平面 A↔B 之间的回流转移位置（同网络：该网络过孔；不同网络：两网络间的去耦电容） */
	const transferLocs = (px: number, py: number, planes: number[], netOf: (pl: number) => string): { locs: Loc[]; dist: number } => {
		const nets = [...new Set(planes.map(netOf))];
		const cands: Array<{ x: number; y: number; s: number; cap: boolean; perNet?: Record<string, [number, number]>; capZ?: number }> = [];
		if (nets.length === 1) {
			for (const v of board.vias) if (v.net === nets[0]) cands.push({ x: v.x, y: v.y, s: Math.hypot(v.x - px, v.y - py), cap: false });
			for (const p of board.pads) if (p.net === nets[0] && p.layer === LAYER_MULTI) cands.push({ x: p.x, y: p.y, s: Math.hypot(p.x - px, p.y - py), cap: false });
		}
		else {
			const netSet = new Set(nets);
			// 只认两脚器件（去耦/跨接电容），IC 的电源/地引脚不算回流转移通路
			for (const comp of board.components) {
				if (comp.padIds.length !== 2) continue;
				const cp = comp.padIds.map((id) => padById.get(id)).filter(Boolean) as Pad[];
				if (cp.length !== 2 || !cp.every((p) => netSet.has(p.net)) || cp[0].net === cp[1].net) continue;
				const x = (cp[0].x + cp[1].x) / 2;
				const y = (cp[0].y + cp[1].y) / 2;
				cands.push({ x, y, s: Math.hypot(x - px, y - py), cap: true, perNet: { [cp[0].net]: [cp[0].x, cp[0].y], [cp[1].net]: [cp[1].x, cp[1].y] }, capZ: (layerById.get(comp.layer) ?? stack.copper[0]).z });
			}
		}
		if (!cands.length) return { locs: [], dist: Infinity };
		cands.sort((a, b) => a.s - b.s);
		const dist = cands[0].s;
		let use = cands.filter((c) => c.s <= rTr).slice(0, 6);
		if (!use.length) use = [cands[0]];
		// 两过孔环路电感 ∝ ln(s/r)，电容再加约 0.7 nH 的 ESL 等效
		const ids = [...planes];
		const zs = ids.map((id) => layerById.get(id)!.z);
		const hpp = Math.max(0.05, Math.max(...zs) - Math.min(...zs)) * M;
		const rv = 0.15;
		const Ls = use.map((c) => ((MU0 * hpp) / Math.PI) * Math.log(Math.max(c.s, 2 * rv) / rv) + (c.cap ? 0.7e-9 : 0));
		const inv = Ls.map((l) => 1 / l);
		const sum = inv.reduce((a, b) => a + b, 0);
		return { locs: use.map((c, k) => ({ x: c.x, y: c.y, w: inv[k] / sum, perNet: c.perNet, capZ: c.capZ })), dist };
	};
	const sourcesMm = new Map<number, Array<{ x: number; y: number; current: number; kind: 'terminal' | 'transfer'; net?: string }>>();
	/** 实际承载了回流的跨接电容（第 8 步判跨分割时用） */
	const bridgeUsed: Array<{ pl: number; designator: string; x: number; y: number; nets: [string, string]; current: number }> = [];
	const idealMm = new Map<number, Array<{ x: number; y: number; current: number }>>();
	const transferSegs: Segment3[] = [];
	const capPaths: CurrentPath[] = [];
	/** 理想参考里的平面间转移：紧挨信号过孔放一个回流孔（最小间距），而不是原位转移 */
	const idealVert: Segment3[] = [];
	/** 每颗去耦电容承载的转移电流（用于本体 ESL） */
	const capCurrent = new Map<string, number>();
	let noPath = false;
	const viaAt = (x: number, y: number): number => {
		let dmin = 0.6;
		let best = Infinity;
		for (const v of vias) {
			const dd = Math.hypot(v.x - x, v.y - y);
			if (dd < best) {
				best = dd;
				dmin = v.diameter;
			}
		}
		return best < 0.05 ? dmin : 0.6;
	};
	const terminalsXY: Array<{ px: number; py: number; gx: number; gy: number; pl: number; current: number }> = [];
	/** 每个平面上回流要走的线段（走线投影、端点→地孔、换层孔→转移点），用来判断哪些孔洞挡在回流路上 */
	const links = new Map<number, number[][]>();
	const link = (pl: number, x1: number, y1: number, x2: number, y2: number): void => {
		if (!links.has(pl)) links.set(pl, []);
		links.get(pl)!.push([x1, y1, x2, y2]);
	};
	tracks.forEach((t, k) => {
		if (tCur[k] !== 0) for (const r of refsOf.get(t.layer) ?? []) link(r.layer.id, t.x1, t.y1, t.x2, t.y2);
	});
	for (const pl of refPlanes.keys()) {
		sourcesMm.set(pl, []);
		idealMm.set(pl, []);
	}
	for (const [r, m] of q) {
		const [px, py] = nodePos.get(r)!;
		const nz = [...m].filter(([, v]) => Math.abs(v) > 1e-12 * Math.abs(I));
		if (!nz.length) continue;
		const isTerminal = padOfRoot.has(r) || terminals.includes(r);
		if (!isTerminal) for (const [pl, v] of nz) idealMm.get(pl)!.push({ x: px, y: py, current: v });
		if (isTerminal) {
			for (const [pl, v] of nz) {
				const g = groundLocs(px, py, pl);
				for (const l of g.locs) {
					sourcesMm.get(pl)!.push({ x: l.x, y: l.y, current: v * l.w, kind: 'terminal', net: g.net });
					idealMm.get(pl)!.push({ x: l.x, y: l.y, current: v * l.w });
					terminalsXY.push({ px, py, gx: l.x, gy: l.y, pl, current: v * l.w });
					link(pl, px, py, l.x, l.y);
				}
				if (g.dist > rTerm) {
					const pad = padOfRoot.get(r);
					const tail = g.dist <= 10 ? `，最近的在 ${g.dist.toFixed(1)} mm 外` : '，按理想连接计算';
					issues.push({ kind: 'far-ground', severity: 'low', layer: pl, x: px, y: py, distanceMm: g.dist, message: `${pad?.designator ?? '端点'}${pad?.number ? `.${pad.number}` : ''} 附近 ${rTerm} mm 内没有 ${g.net || '参考'} 过孔${tail}` });
				}
			}
		}
		else {
			const planes = nz.map(([pl]) => pl);
			const netOf = (pl: number): string => localNet(pl, px, py);
			const planeNets = planes.map(netOf);
			const tl = transferLocs(px, py, planes, netOf);
			const nets = [...new Set(planeNets)];
			const what = nets.length > 1 ? `${nets.join('↔')} 去耦电容` : `${nets[0]} 回流过孔`;
			if (!tl.locs.length) {
				// 没有任何转移通路：不能当成"原位转移"（那是理想情况），附加电感无法给出
				issues.push({ kind: 'no-return-via', severity: 'high', layer: planes[0], x: px, y: py, planes, nets, planeNets, message: `换层处找不到任何 ${what}，回流无法在参考平面间转移` });
				for (const [pl, v] of nz) sourcesMm.get(pl)!.push({ x: px, y: py, current: v, kind: 'transfer', net: netOf(pl) });
				noPath = true;
				continue;
			}
			// 真正要从这里转移的回流：同网络时是全部转移量；两个网络时是两网络之间的净转移（夹在地和电源之间的内层走线，
			// 大部分回流走地平面时只有一小部分要经电容转移）。不到三成的降一档
			const netSum = new Map<string, number>();
			for (const [pl, v] of nz) netSum.set(netOf(pl), (netSum.get(netOf(pl)) ?? 0) + v);
			const moved = (nets.length > 1 ? Math.max(...[...netSum.values()].map(Math.abs)) : nz.filter(([, v]) => v > 0).reduce((s2, [, v]) => s2 + v, 0)) / Math.abs(I);
			const part = moved < 0.95 ? `（约 ${Math.round(moved * 100)}% 的回流要从这里转移）` : '';
			if (tl.dist > rTr) issues.push({ kind: 'no-return-via', severity: moved >= 0.3 ? 'high' : 'medium', layer: planes[0], x: px, y: py, distanceMm: tl.dist, planes, nets, planeNets, message: `换层过孔 ${rTr} mm 内没有 ${what}（最近 ${tl.dist.toFixed(1)} mm）${part}` });
			else if (tl.dist > 2) issues.push({ kind: 'far-return-via', severity: moved >= 0.3 ? 'medium' : 'low', layer: planes[0], x: px, y: py, distanceMm: tl.dist, planes, nets, planeNets, message: `换层过孔最近的 ${what} 在 ${tl.dist.toFixed(1)} mm 外，建议 1–2 mm 内补一个${part}` });
			for (const [pl, v] of nz) {
				for (const l of tl.locs) {
					const [lx, ly] = l.perNet?.[netOf(pl)] ?? [l.x, l.y];
					sourcesMm.get(pl)!.push({ x: lx, y: ly, current: v * l.w, kind: 'transfer', net: netOf(pl) });
					link(pl, px, py, lx, ly);
				}
			}
			// 转移电流从净流出平面 pb 经过孔/电容流向净流入平面 pa：
			// 缝合过孔为一段竖直电流；去耦电容为"上孔 → 电容本体（水平）→ 下孔"
			const zOf = (pl: number): number => layerById.get(pl)!.z * M;
			const pos = nz.filter(([, v]) => v > 0);
			const neg = nz.filter(([, v]) => v < 0);
			const posSum = pos.reduce((s, [, v]) => s + v, 0);
			const sMin = viaAt(px, py) + VIA_GAP;
			for (const [pa, va] of pos) {
				for (const [pb, vb] of neg) {
					const cur = (va * -vb) / posSum;
					idealVert.push({ x1: (px + sMin) * M, y1: py * M, z1: zOf(pb), x2: (px + sMin) * M, y2: py * M, z2: zOf(pa), current: cur });
				}
			}
			for (const l of tl.locs) {
				if (l.perNet && l.capZ !== undefined) {
					const key = `${l.x.toFixed(4)},${l.y.toFixed(4)}`;
					capCurrent.set(key, (capCurrent.get(key) ?? 0) + Math.abs(nz.filter(([, v]) => v > 0).reduce((s2, [, v]) => s2 + v, 0)) * l.w);
				}
			}
			for (const l of tl.locs) {
				for (const [pa, va] of pos) {
					for (const [pb, vb] of neg) {
						const cur = ((va * -vb) / posSum) * l.w;
						const [xb, yb] = l.perNet?.[netOf(pb)] ?? [l.x, l.y];
						const [xa, ya] = l.perNet?.[netOf(pa)] ?? [l.x, l.y];
						if (l.perNet && l.capZ !== undefined) {
							const zc = l.capZ * M;
							transferSegs.push({ x1: xb * M, y1: yb * M, z1: zOf(pb), x2: xb * M, y2: yb * M, z2: zc, current: cur });
							capPaths.push({ z: zc, current: cur, points: [xb * M, yb * M, xa * M, ya * M] });
							transferSegs.push({ x1: xa * M, y1: ya * M, z1: zc, x2: xa * M, y2: ya * M, z2: zOf(pa), current: cur });
						}
						else transferSegs.push({ x1: xb * M, y1: yb * M, z1: zOf(pb), x2: xa * M, y2: ya * M, z2: zOf(pa), current: cur });
					}
				}
			}
		}
	}

	// ---- 3b. 跨接电容：两脚分别接在同一参考层上两个不同网络铺铜的两脚器件（电源岛之间、分割两侧的高频回流通路） ----
	const bridgeCands = new Map<number, Bridge[]>();
	for (const pl of refPlanes.keys()) {
		const netsOn = new Set(board.areas.filter((a) => a.layer === pl).map((a) => a.net));
		if (netsOn.size < 2) continue;
		const segs = links.get(pl) ?? [];
		const list: Bridge[] = [];
		for (const comp of board.components) {
			if (comp.padIds.length !== 2) continue;
			const cp = comp.padIds.map((id) => padById.get(id)).filter(Boolean) as Pad[];
			if (cp.length !== 2 || cp[0].net === cp[1].net || !netsOn.has(cp[0].net) || !netsOn.has(cp[1].net)) continue;
			const cx = (cp[0].x + cp[1].x) / 2;
			const cy = (cp[0].y + cp[1].y) / 2;
			let s2 = Infinity;
			for (const l of segs) s2 = Math.min(s2, dist2PointSeg(cx, cy, l[0], l[1], l[2], l[3]));
			const dist = Math.sqrt(s2);
			if (dist > rTr) continue;
			list.push({ designator: comp.designator, pads: [cp[0], cp[1]], z: (layerById.get(comp.layer) ?? stack.copper[0]).z, dist });
		}
		if (list.length) bridgeCands.set(pl, list);
	}

	// ---- 4. 计算区域与网格 ----
	let bb = [Infinity, Infinity, -Infinity, -Infinity];
	const grow = (x: number, y: number): void => {
		bb = [Math.min(bb[0], x), Math.min(bb[1], y), Math.max(bb[2], x), Math.max(bb[3], y)];
	};
	tracks.forEach((t, k) => {
		if (tCur[k] === 0) return;
		grow(t.x1, t.y1);
		grow(t.x2, t.y2);
	});
	for (const s of sourcesMm.values()) for (const p of s) grow(p.x, p.y);
	let hMin = Infinity;
	let hMax = 0;
	for (const [L, rs] of refsOf) {
		for (const r of rs) {
			const h = Math.abs(r.layer.z - layerById.get(L)!.z);
			hMin = Math.min(hMin, h);
			hMax = Math.max(hMax, h);
		}
	}
	if (!refPlanes.size || !Number.isFinite(hMin)) return { ...empty('没有可求解的参考平面'), traces: tracksView() };
	const margin = Math.max(1, 8 * hMax);
	let obb = [Infinity, Infinity, -Infinity, -Infinity];
	for (const r of board.outline) {
		const b2 = ringBBox(r.outer);
		obb = [Math.min(obb[0], b2[0]), Math.min(obb[1], b2[1]), Math.max(obb[2], b2[2]), Math.max(obb[3], b2[3])];
	}
	// 整板粗网格（窄缝按切边保留）上做两件事：
	//  1) 绕行通道 —— 正负注入点之间的最短铜皮通路并入计算区域，否则窄区域会截掉绕过分割端部的回流通道。
	//     从正、负两侧各做一次多源 BFS，计算区域与哪一端是驱动端无关。
	//  2) 封闭孔洞 —— 靠近走线的开槽/挖空若被计算区域截断，在区域里会变成"通到边界的缺口"，
	//     回流只能从一端绕（拓扑变了，ΔL 偏大且随网格跳动），所以把整个孔洞并进计算区域。
	const holeBoxes: number[][] = [];
	{
		const fb = Number.isFinite(obb[0]) ? obb : [bb[0] - 20, bb[1] - 20, bb[2] + 20, bb[3] + 20];
		const dc = Math.max(0.1, Math.max(fb[2] - fb[0], fb[3] - fb[1]) / 400);
		const pls = [...refPlanes.keys()];
		const coarse = pls.map((pl) => coarsePlane(board, pl, fb, dc));
		const snapC = Math.ceil(0.6 / dc);
		pls.forEach((pl, k) => {
			const cp = coarse[k];
			const srcs = sourcesMm.get(pl)!;
			const at = (s: { x: number; y: number }): number => snapCell(cp.g, cp.mask, cp.comp, s.x * M, s.y * M, snapC);
			const pos = srcs.filter((s) => s.current > 0).map(at).filter((c) => c >= 0);
			const neg = srcs.filter((s) => s.current < 0).map(at).filter((c) => c >= 0);
			if (!pos.length || !neg.length) return;
			const pad = 2 * hMax + dc;
			const growCells = (pb: [number, number, number, number] | null): void => {
				if (!pb) return;
				grow(fb[0] + pb[0] * dc - pad, fb[1] + pb[1] * dc - pad);
				grow(fb[0] + (pb[2] + 1) * dc + pad, fb[1] + (pb[3] + 1) * dc + pad);
			};
			for (const [from, to] of [[pos, neg], [neg, pos]]) growCells(corridorBBox(cp.g, cp.mask, cp.cuts, from, to));
			// 源与汇不在同一块铜上（分割开的电源岛）：回流只能经跨接电容过去，把电容和通往它们的通道并进来
			const bl = bridgeCands.get(pl);
			if (bl) {
				const kc = (c: number): number => cp.comp.cellComp[c];
				const pk = new Set(pos.map(kc));
				const nk = new Set(neg.map(kc));
				if ([...pk].some((x) => !nk.has(x)) || [...nk].some((x) => !pk.has(x))) {
					const bc = bl.flatMap((b) => b.pads.map(at)).filter((c) => c >= 0);
					for (const from of [pos, neg]) growCells(corridorBBox(cp.g, cp.mask, cp.cuts, from, bc));
					for (const b of bl) for (const p of b.pads) {
						grow(p.x - pad, p.y - pad);
						grow(p.x + pad, p.y + pad);
					}
				}
			}
		});
		// 只看挡在回流路上的孔洞：离该平面上任一回流线段 3h 以内（离得远的孔洞截断了也几乎不影响结果，却会让区域变大好几倍）
		const near = 3 * hMax;
		pls.forEach((pl, k) => {
			const ls = links.get(pl) ?? [];
			for (const hb of coarse[k].holes) if (ls.some((l) => segRectDist(l[0], l[1], l[2], l[3], hb) <= near)) holeBoxes.push(hb);
		});
	}
	let x0 = bb[0] - margin;
	let y0 = bb[1] - margin;
	let x1 = bb[2] + margin;
	let y1 = bb[3] + margin;
	for (const hb of holeBoxes) {
		if (hb[0] >= x0 && hb[1] >= y0 && hb[2] <= x1 && hb[3] <= y1) continue;
		const pad = margin;
		x0 = Math.min(x0, hb[0] - pad);
		y0 = Math.min(y0, hb[1] - pad);
		x1 = Math.max(x1, hb[2] + pad);
		y1 = Math.max(y1, hb[3] + pad);
	}
	if (Number.isFinite(obb[0])) {
		x0 = Math.max(x0, obb[0] - 0.5);
		y0 = Math.max(y0, obb[1] - 0.5);
		x1 = Math.min(x1, obb[2] + 0.5);
		y1 = Math.min(y1, obb[3] + 0.5);
	}
	if (opts.window) [x0, y0, x1, y1] = opts.window;
	const span = Math.max(x1 - x0, y1 - y0);
	const d = Math.max(hMin / cellsPerH, span / (maxNodes - 1));
	if (d > hMin / 1.5) warnings.push(`网格 ${d.toFixed(3)} mm 粗于介质厚度 ${hMin.toFixed(3)} mm 的 2/3，回流横向宽度为近似值；可提高"精度"`);
	const grid: Grid = makeGrid(x0 * M, y0 * M, x1 * M, y1 * M, d * M);
	const C = grid.nx - 1;
	const R = grid.ny - 1;
	/** 只算到中途时的结果：没有平面解、没有问题清单 */
	const partial = (m: Partial<NetAnalysis['metrics']> = {}): NetAnalysis => ({
		net, freq, ok: true, grid: { x0, y0, d, nx: grid.nx, ny: grid.ny }, planes: [], traces: tracksView(), vias: [], sources: [], refs: refsView,
		metrics: { traceLengthMm: 0, returnPathMm: 0, detourMm: 0, ...m }, issues: [], warnings, solve: { iterations: 0, converged: true, ms: now() - t0 },
	});
	if (opts.stopAfter === 'grid') return partial();

	// ---- 5. 参考平面铜皮掩码 ----
	const outlineMask = outlineMaskOf(grid, board);
	const planeIds = [...refPlanes.keys()];
	const masks = new Map<number, Uint8Array>();
	const cutsOf = new Map<number, FaceCuts>();
	const compOf = new Map<number, CompInfo>();
	for (const pl of planeIds) {
		const geom = geomOf(board, pl);
		const mask = rasterGeom(grid, geom, outlineMask);
		const cuts = faceCuts(grid, geom, mask);
		masks.set(pl, mask);
		cutsOf.set(pl, cuts);
		compOf.set(pl, compInfo(grid, buildTopology(grid, mask, cuts)));
	}

	/** 某单元中心是不是指定网络（缺省为该平面网络）的铺铜（用于注入点按网络吸附） */
	const netIsNet = (pl: number, want: string): ((c: number) => boolean) | undefined => {
		const layer = layerById.get(pl)!;
		if (!want || !board.areas.some((a) => a.layer === pl && a.net !== want)) return undefined;
		return (c: number): boolean => {
			const [cx, cy] = cellCenter(grid, c);
			return copperNetAt(board, layer, cx / M, cy / M, net, bbCache) === want;
		};
	};

	// ---- 6. 求解 ----
	const gridKey = `${grid.x0}|${grid.y0}|${grid.d}|${grid.nx}|${grid.ny}`;
	if (entry && (entry.labels?.split('#')[0] ?? '') !== gridKey) {
		entry.ctx = undefined;
		entry.dc = undefined;
		entry.hf = undefined;
		entry.deltaL = undefined;
	}
	const ctx = entry?.ctx ?? new SolverContext(grid);
	if (entry) entry.ctx = ctx;
	const snapR = Math.ceil(0.6 / d);
	const buildPlanes = (useIdeal: boolean): { inputs: PlaneInput[]; failed: number[] } => {
		const inputs: PlaneInput[] = [];
		const failed: number[] = [];
		for (const pl of planeIds) {
			const layer = layerById.get(pl)!;
			const mask = useIdeal ? new Uint8Array(C * R).fill(1) : masks.get(pl)!;
			const list = useIdeal ? idealMm.get(pl)! : sourcesMm.get(pl)!;
			const srcs = [];
			let bad = false;
			for (const s of list) {
				const cell = useIdeal ? nearestSet(grid, mask, s.x * M, s.y * M, snapR) : snapCell(grid, mask, compOf.get(pl)!, s.x * M, s.y * M, snapR, netIsNet(pl, ('net' in s && typeof s.net === 'string' && s.net) || planeNetOf(pl)));
				if (cell < 0) {
					bad = true;
					break;
				}
				srcs.push({ cell, current: s.current });
			}
			if (bad) {
				failed.push(pl);
				continue;
			}
			if (!useIdeal) bridgeBalance(pl, srcs);
			inputs.push({ z: layer.z * M, copper: mask, cuts: useIdeal ? undefined : cutsOf.get(pl), sources: srcs, thickness: layer.thickness * M, label: layer.name });
		}
		return { inputs, failed };
	};
	/**
	 * 同一参考层上被分割开的铜块（不同网络的电源岛等）：注入的回流在某块铜上进出不平衡时，只能经跨接电容流到别的铜块。
	 * 各电容看作电感为 L 的支路（本体 ESL + 两段引线围成的小环，离走线越远越大），按支路网络把不平衡量分到各电容上
	 * （各铜块"电位"满足 ΣG·ΔV = 注入量），每颗电容在两块铜上各加一个注入点，本体电流与引线竖直段计入环路电感。
	 */
	function bridgeBalance(pl: number, srcs: Array<{ cell: number; current: number }>): void {
		const bl = bridgeCands.get(pl);
		if (!bl) return;
		const cc = compOf.get(pl)!.cellComp;
		const sum = new Map<number, number>();
		for (const sc of srcs) sum.set(cc[sc.cell], (sum.get(cc[sc.cell]) ?? 0) + sc.current);
		const tiny = 1e-9 * Math.abs(I);
		if (![...sum.values()].some((v) => Math.abs(v) > tiny)) return;
		const mask = masks.get(pl)!;
		const zp = layerById.get(pl)!.z;
		const edges: Array<{ a: number; b: number; ca: number; cb: number; g: number; br: Bridge }> = [];
		for (const br of bl) {
			const [ca, cb] = br.pads.map((p) => snapCell(grid, mask, compOf.get(pl)!, p.x * M, p.y * M, snapR, netIsNet(pl, p.net)));
			if (ca < 0 || cb < 0 || cc[ca] < 0 || cc[cb] < 0 || cc[ca] === cc[cb]) continue;
			const hc = Math.max(0.05, Math.abs(br.z - zp)) * M;
			const L = ((MU0 * hc) / Math.PI) * Math.log(Math.max(br.dist, 0.3) / 0.15) + CAP_ESL;
			edges.push({ a: cc[ca], b: cc[cb], ca, cb, g: 1 / L, br });
		}
		if (!edges.length) return;
		// 铜块编号 → 节点；按电容连通分组，每组注入量之和为零才配得平
		const nodes = [...new Set([...sum.keys(), ...edges.flatMap((e) => [e.a, e.b])])].filter((k) => k >= 0);
		const idx = new Map(nodes.map((k, i) => [k, i]));
		const uf2 = new UnionFind(nodes.length);
		for (const e of edges) uf2.union(idx.get(e.a)!, idx.get(e.b)!);
		const groups = new Map<number, number[]>();
		nodes.forEach((_, i) => {
			const r = uf2.find(i);
			if (!groups.has(r)) groups.set(r, []);
			groups.get(r)!.push(i);
		});
		const V = new Float64Array(nodes.length);
		for (const g of groups.values()) {
			if (g.length < 2) continue;
			const inj = g.map((i) => sum.get(nodes[i]) ?? 0);
			if (Math.abs(inj.reduce((a, b) => a + b, 0)) > 1e-6 * Math.abs(I)) continue;
			if (!inj.some((v) => Math.abs(v) > tiny)) continue;
			// 以组内第一个节点为参考（电位 0），解其余节点：G·V = 注入量
			const n = g.length - 1;
			const pos = new Map(g.slice(1).map((i, k) => [i, k]));
			const A = Array.from({ length: n }, () => new Float64Array(n + 1));
			for (const e of edges) {
				const ia = pos.get(idx.get(e.a)!);
				const ib = pos.get(idx.get(e.b)!);
				if (!g.includes(idx.get(e.a)!)) continue;
				if (ia !== undefined) A[ia][ia] += e.g;
				if (ib !== undefined) A[ib][ib] += e.g;
				if (ia !== undefined && ib !== undefined) {
					A[ia][ib] -= e.g;
					A[ib][ia] -= e.g;
				}
			}
			g.slice(1).forEach((i, k) => (A[k][n] = sum.get(nodes[i]) ?? 0));
			for (let c = 0; c < n; c++) {
				let piv = c;
				for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
				[A[c], A[piv]] = [A[piv], A[c]];
				if (Math.abs(A[c][c]) < 1e-30) continue;
				for (let r = 0; r < n; r++) {
					if (r === c) continue;
					const f = A[r][c] / A[c][c];
					if (f) for (let q = c; q <= n; q++) A[r][q] -= f * A[c][q];
				}
			}
			g.slice(1).forEach((i, k) => (V[i] = Math.abs(A[k][k]) > 1e-30 ? A[k][n] / A[k][k] : 0));
			for (const e of edges) {
				if (!g.includes(idx.get(e.a)!)) continue;
				const f = e.g * (V[idx.get(e.a)!] - V[idx.get(e.b)!]);
				if (Math.abs(f) < tiny) continue;
				// 电流从铜块 a 经电容流到铜块 b：a 上抽出、b 上注入；竖直段 a 平面 → 电容 → b 平面
				const [pa, pb] = e.br.pads;
				srcs.push({ cell: e.ca, current: -f }, { cell: e.cb, current: f });
				const list = sourcesMm.get(pl)!;
				list.push({ x: pa.x, y: pa.y, current: -f, kind: 'transfer', net: pa.net }, { x: pb.x, y: pb.y, current: f, kind: 'transfer', net: pb.net });
				const zc = e.br.z * M;
				closures.push({ x1: pa.x * M, y1: pa.y * M, z1: zp * M, x2: pa.x * M, y2: pa.y * M, z2: zc, current: f });
				capPaths.push({ z: zc, current: f, points: [pa.x * M, pa.y * M, pb.x * M, pb.y * M] });
				closures.push({ x1: pb.x * M, y1: pb.y * M, z1: zc, x2: pb.x * M, y2: pb.y * M, z2: zp * M, current: f });
				const key = `bridge:${e.br.designator}`;
				capCurrent.set(key, (capCurrent.get(key) ?? 0) + Math.abs(f));
				bridgeUsed.push({ pl, designator: e.br.designator, x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2, nets: [pa.net, pb.net], current: f });
			}
		}
	}

	const paths: CurrentPath[] = [];
	tracks.forEach((t, k) => {
		const c = tCur[k];
		if (c === 0) return;
		const z = layerById.get(t.layer)!.z * M;
		const pts = c > 0 ? [t.x1 * M, t.y1 * M, t.x2 * M, t.y2 * M] : [t.x2 * M, t.y2 * M, t.x1 * M, t.y1 * M];
		paths.push({ z, current: Math.abs(c), points: pts });
	});
	// 端点闭合段：器件内部"信号脚 → 地脚"的水平电流（位于走线层高度）。高频回流会被吸到它正下方，
	// 且它与平面上横向流向地过孔的电流相互抵消；漏掉它会把端点地孔偏移误算成附加电感。
	const terminalZ = (tm: { px: number; py: number }): number => {
		const pad = [...padOfRoot.values()].find((p) => Math.hypot(p.x - tm.px, p.y - tm.py) < 1e-6);
		return (layerById.get(pad && pad.layer !== LAYER_MULTI ? pad.layer : tracks[0].layer)?.z ?? 0) * M;
	};
	const pathsIdeal: CurrentPath[] = [...paths];
	for (const tm of terminalsXY) {
		if (Math.hypot(tm.gx - tm.px, tm.gy - tm.py) < 1e-9) continue;
		pathsIdeal.push({ z: terminalZ(tm), current: tm.current, points: [tm.px * M, tm.py * M, tm.gx * M, tm.gy * M] });
	}
	// 电容本体不再用零宽细丝进平面求解（其自感随网格 ∝ ln(1/d)，结果不收敛），改为固定 ESL；
	// 偶极矩仍包含本体电流，保持电流系统闭合
	const pathsAct: CurrentPath[] = pathsIdeal;
	// 偶极矩：平面 + 走线 + 端点竖直段 + 换层信号过孔 + 平面间转移
	const closures: Segment3[] = [];
	for (const tm of terminalsXY) {
		// 受端（v>0）：焊盘 → 地点（水平段已在 pathsAct 中）→ 向下到平面；源端反之
		const zp = layerById.get(tm.pl)!.z * M;
		closures.push({ x1: tm.gx * M, y1: tm.gy * M, z1: terminalZ(tm), x2: tm.gx * M, y2: tm.gy * M, z2: zp, current: tm.current });
	}
	tracks.forEach((t, k) => {
		// 换层信号过孔：在一条走线终点所在节点，若下一段在别的层，加竖直段
		if (tCur[k] === 0) return;
		const end = tCur[k] > 0 ? root(2 * k + 1) : root(2 * k);
		if (!viaRoots.has(end)) return;
		for (const e of adj.get(end) ?? []) {
			const t2 = tracks[e.t];
			if (e.t === k || tCur[e.t] === 0 || t2.layer === t.layer) continue;
			const outgoing = (tCur[e.t] > 0) === e.forward;
			if (!outgoing) continue;
			const [vx, vy] = nodePos.get(end)!;
			closures.push({ x1: vx * M, y1: vy * M, z1: layerById.get(t.layer)!.z * M, x2: vx * M, y2: vy * M, z2: layerById.get(t2.layer)!.z * M, current: Math.abs(tCur[e.t]) });
		}
	});
	const baseClosures = [...closures];
	closures.push(...transferSegs);
	// 竖直段（过孔、电容引线）的部分电感按过孔孔径平均算
	const rv = vias.length ? Math.max(0.05, vias.reduce((s2, v) => s2 + v.drill, 0) / vias.length / 2) * M : 0.15e-3;
	if (opts.stopAfter === 'lideal') {
		// 只要理想参考的环路电感（双平面分流时 ΔL 的基准固定按距离分流的理想情况）
		const resI = solve(ctx, buildPlanes(true).inputs, pathsIdeal, { freq: Infinity });
		const lIdeal = planeInductanceTerm(ctx, resI.planes, pathsIdeal, I) + verticalInductance([...baseClosures, ...idealVert], I, rv);
		return partial({ lIdealNh: lIdeal * 1e9 });
	}
	let { inputs, failed } = buildPlanes(false);
	for (const pl of failed) {
		const s = sourcesMm.get(pl)![0];
		issues.push({ kind: 'disconnected', severity: 'high', layer: pl, x: s?.x ?? 0, y: s?.y ?? 0, message: `${layerById.get(pl)!.name} 在回流注入点附近没有铜皮` });
	}
	const labelKey = `${gridKey}#${inputs.map((p) => p.label).join(',')}`;
	const cachedDc = entry?.labels === labelKey ? entry.dc : undefined;
	let res = solve(ctx, inputs, pathsAct, { freq, dc: cachedDc });
	// 直流不连通：源/汇落在不同铜块 → 该平面没有回流通路
	const badPlanes = res.planes.map((p, i) => (p.dc.ok ? -1 : i)).filter((i) => i >= 0);
	if (badPlanes.length) {
		for (const i of badPlanes) {
			const pl = planeIds.find((id) => layerById.get(id)!.name === inputs[i].label)!;
			const s = sourcesMm.get(pl)![0];
			issues.push({ kind: 'disconnected', severity: 'high', layer: pl, x: s?.x ?? 0, y: s?.y ?? 0, message: `${inputs[i].label} 上回流的源端与受端位于互不相连的铜皮上（分割/孤岛），回流只能经电容或其他层绕行` });
		}
		inputs = inputs.filter((_, i) => !badPlanes.includes(i));
		res = solve(ctx, inputs, pathsAct, { freq });
	}
	let iterations = res.iterations;
	let converged = res.converged;
	const finalKey = `${gridKey}#${inputs.map((p) => p.label).join(',')}`;
	const reuse = !!entry && entry.labels === finalKey;
	if (entry) {
		if (!reuse) {
			entry.hf = undefined;
			entry.deltaL = undefined;
		}
		entry.labels = finalKey;
		entry.dc = res.planes.map((p) => p.dc);
	}
	let hf = res;
	if (Number.isFinite(freq)) {
		hf = (reuse && entry?.hf) || solve(ctx, inputs, pathsAct, { freq: Infinity, dc: res.planes.map((p) => p.dc) });
		if (!(reuse && entry?.hf)) iterations += hf.iterations;
	}
	if (entry) entry.hf = hf;

	// ---- 7. 指标 ----
	const planesView: PlaneView[] = [];
	let returnPath = 0;
	for (const p of res.planes) {
		const id = planeIds.find((pl) => layerById.get(pl)!.name === p.label)!;
		const f = cellField(grid, p);
		const rp = returnPathLength(grid, f, I) / M;
		returnPath += rp;
		planesView.push({ layerId: id, name: p.label ?? '', net: planeNetOf(id), z: layerById.get(id)!.z, copper: masks.get(id)!, field: f, returnPathMm: rp, ok: true });
	}
	for (const pl of planeIds) {
		if (!planesView.some((p) => p.layerId === pl)) {
			planesView.push({ layerId: pl, name: layerById.get(pl)!.name, net: planeNetOf(pl), z: layerById.get(pl)!.z, copper: masks.get(pl)!, field: cellField(grid, emptySolution(grid, layerById.get(pl)!.z * M)), returnPathMm: 0, ok: false });
		}
	}
	const traceLen = tracks.reduce((s, t, k) => s + (tCur[k] !== 0 ? (trackLen(t) * Math.abs(tCur[k])) / I : 0), 0);
	const metrics: NetAnalysis['metrics'] = { traceLengthMm: traceLen, returnPathMm: returnPath, detourMm: Math.max(0, returnPath - traceLen) };
	// 平面电流从吸附后的单元中心注入，竖直段却落在过孔/焊盘的精确位置：补上两者之间的水平连接段，
	// 电流系统才闭合，偶极矩（环路面积）才与原点无关（以前原点移 20 mm，环路面积能从 4.75 变到 7.65 mm²）
	const connectors: Segment3[] = [];
	for (const inp of inputs) {
		const pl = planeIds.find((id) => layerById.get(id)!.name === inp.label)!;
		const list = sourcesMm.get(pl)!;
		inp.sources.forEach((src, k) => {
			const [xc, yc] = cellCenter(grid, src.cell);
			const p = list[k];
			if (Math.hypot(xc - p.x * M, yc - p.y * M) > 1e-12) connectors.push({ x1: p.x * M, y1: p.y * M, z1: inp.z, x2: xc, y2: yc, z2: inp.z, current: src.current });
		});
	}
	const cx = (opts.momentOrigin ? opts.momentOrigin[0] : (bb[0] + bb[2]) / 2) * M;
	const cy = (opts.momentOrigin ? opts.momentOrigin[1] : (bb[1] + bb[3]) / 2) * M;
	const mvec = magneticMoment(grid, hf.planes, [...pathsAct, ...capPaths], [...closures, ...connectors], cx, cy, true);
	metrics.loopAreaMm2 = Math.hypot(...mvec) / Math.abs(I) / (M * M);
	metrics.emi100MHzPerMa = dBuV(loopEField(100e6, (metrics.loopAreaMm2 * M * M) * 1e-3));
	// 有参考平面被剔除（注入点附近没有铜皮，或源/受端落在互不相连的铜块上）时，真实回流经电容或其他层绕行，
	// 模型里没有这条通路，算出的 ΔL 与理想参考不可比（真机上会出现负值），不给数值
	const dropped = failed.length > 0 || badPlanes.length > 0;
	if (noPath) {
		// 换层处没有任何转移通路：实际回流只能经平面间分布电容或更远的路径，附加电感视为无穷大
		warnings.push('换层处找不到任何回流通道（板上没有对应的去耦电容或过孔），附加电感无法给出');
		metrics.noReturnPath = true;
		metrics.deltaLnH = undefined;
		// 模型里只能按原位转移注入，环路面积会偏小，同样不给
		metrics.loopAreaMm2 = undefined;
		metrics.emi100MHzPerMa = undefined;
	}
	else if (dropped) {
		warnings.push('有参考平面上的回流不连通，ΔL 与环路面积不可比，未给出数值');
		metrics.deltaLnH = undefined;
		metrics.loopAreaMm2 = undefined;
		metrics.emi100MHzPerMa = undefined;
	}
	else if (opts.computeDeltaL !== false && hf.planes.length && entry?.deltaL !== undefined && reuse) metrics.deltaLnH = entry.deltaL;
	else if (opts.computeDeltaL !== false && hf.planes.length) {
		// 竖直段（过孔、电容引线）的部分电感与电容本体 ESL：只算水平电流会把换层的附加电感低估约一半
		let esl = 0;
		for (const c of capCurrent.values()) esl += CAP_ESL * (c / I) ** 2;
		const lAct = planeInductanceTerm(ctx, hf.planes, pathsAct, I) + verticalInductance(closures, I, rv) + esl;
		metrics.lActNh = lAct * 1e9;
		if (opts.stopAfter === 'lact') return partial({ lActNh: lAct * 1e9 });
		let lIdeal: number;
		if (opts.idealLnH !== undefined) lIdeal = opts.idealLnH * 1e-9;
		else {
			const ideal = buildPlanes(true);
			const keep = new Set(hf.planes.map((p) => p.label));
			const idealInputs = ideal.inputs.filter((p) => keep.has(p.label));
			const resI = solve(ctx, idealInputs, pathsIdeal, { freq: Infinity });
			iterations += resI.iterations;
			converged = converged && resI.converged;
			lIdeal = planeInductanceTerm(ctx, resI.planes, pathsIdeal, I) + verticalInductance([...baseClosures, ...idealVert], I, rv);
		}
		metrics.lIdealNh = lIdeal * 1e9;
		metrics.deltaLnH = (lAct - lIdeal) * 1e9;
		if (entry) entry.deltaL = metrics.deltaLnH;
	}
	if (opts.stopAfter === 'lact') return partial({ lActNh: metrics.lActNh });

	if (metrics.deltaLnH !== undefined && metrics.deltaLnH > 0.01) metrics.emiCm100MHzPerMa = dBuV(cableCmEField(100e6, metrics.deltaLnH * 1e-9, 1e-3));

	// ---- 8. 走线级问题：跨分割、贴边 ----
	// 信号自身过孔/通孔焊盘周围的反焊盘是必然存在的空隙，不算跨分割
	const exPad = Math.max(board.planeClearance, 0.3) + d;
	const ownHoles: Array<[number, number, number]> = [];
	for (const v of vias) ownHoles.push([v.x, v.y, v.diameter / 2 + exPad]);
	for (const p of pads) if (p.layer === LAYER_MULTI) ownHoles.push([p.x, p.y, (p.drill ?? 0.6) / 2 + 0.3 + exPad]);
	const nearOwn = (x: number, y: number, extra: number): boolean => ownHoles.some(([hx, hy, r]) => (x - hx) ** 2 + (y - hy) ** 2 <= (r + extra) ** 2);
	const probeLen = Number.isFinite(obb[0]) ? Math.hypot(obb[2] - obb[0], obb[3] - obb[1]) + 1 : 100;
	tracks.forEach((t, k) => {
		if (tCur[k] === 0) return;
		const len = trackLen(t);
		if (!(len > 0)) return;
		const ux = (t.x2 - t.x1) / len;
		const uy = (t.y2 - t.y1) / len;
		for (const r of refsOf.get(t.layer) ?? []) {
			// 回流几乎不走的那一层（双平面分流后分到不足四分之一）：它上面的缝和边缘对回流影响很小，不报
			if (r.fraction < 0.25) continue;
			const geom = geomOf(board, r.layer.id);
			const h = Math.abs(r.layer.z - layerById.get(t.layer)!.z);
			// 跨分割：沿走线中心线按精确铜皮几何找空隙（比网格还窄的缝也算），严重度按回流要绕多远
			let cov = segmentCover(geom, t.x1, t.y1, t.x2, t.y2, d / 2);
			if (cov.length) {
				const own: number[] = [];
				for (const [hx, hy, hr] of ownHoles) {
					const w = -(hx - t.x1) * uy + (hy - t.y1) * ux;
					if (Math.abs(w) >= hr) continue;
					const u = (hx - t.x1) * ux + (hy - t.y1) * uy;
					const hw = Math.sqrt(hr * hr - w * w);
					own.push(u - hw, u + hw);
				}
				if (own.length) cov = unionIntervals(cov, own);
				const gaps = complement(cov, len);
				for (let q = 0; q < gaps.length; q += 2) {
					const runLen = gaps[q + 1] - gaps[q];
					if (runLen < 1e-3) continue;
					const sm = (gaps[q] + gaps[q + 1]) / 2;
					const x = t.x1 + ux * sm;
					const y = t.y1 + uy * sm;
					const det = detourAround(geom, x, y, -uy, ux, probeLen, d / 2);
					const open = !Number.isFinite(det);
					// 缝两侧的铜皮网络：不同网络（电源岛之间）时只能靠跨接电容连通
					const sideNet = (u: number): string | null => (u < 0 || u > len ? null : copperNetAt(board, r.layer, t.x1 + ux * u, t.y1 + uy * u, net, bbCache));
					const na = sideNet(gaps[q] - 0.15);
					const nb = sideNet(gaps[q + 1] + 0.15);
					const sides = na && nb && na !== nb ? [na, nb] : undefined;
					const br = sides ? bridgeUsed.filter((b) => b.pl === r.layer.id && b.nets.includes(sides[0]) && b.nets.includes(sides[1]) && Math.abs(b.current) > 0.05 * Math.abs(I)).map((b) => ({ ...b, dd: Math.hypot(b.x - x, b.y - y) })).sort((p2, q2) => p2.dd - q2.dd)[0] : undefined;
					const where = `走线跨越 ${r.layer.name}（${sides ? sides.join(' / ') : r.net || '参考平面'}）的分割/挖槽 ${runLen.toFixed(2)} mm`;
					if (br && br.dd <= 3) {
						issues.push({ kind: 'split-crossing', severity: 'low', layer: t.layer, trackId: t.id, x, y, lengthMm: runLen, nets: sides, bridgeMm: br.dd, message: `${where}，缝两侧经跨接电容 ${br.designator}（离跨缝处 ${br.dd.toFixed(1)} mm）连通` });
						continue;
					}
					issues.push({
						kind: 'split-crossing',
						severity: open || det > 25 * h ? 'high' : det > 10 * h ? 'medium' : 'low',
						layer: t.layer,
						trackId: t.id,
						x,
						y,
						lengthMm: runLen,
						detourMm: open ? undefined : det,
						nets: sides,
						bridgeMm: br?.dd,
						message: `${where}，${br ? `最近的跨接电容 ${br.designator} 离跨缝处 ${br.dd.toFixed(1)} mm，回流要绕过去` : open ? '这道缝通到铜皮外，回流在这一层上绕不过去' : `高频回流要绕行约 ${det.toFixed(1)} mm`}`,
					});
				}
			}
			// 贴边：铜上但 3h 内有空隙（含比网格还窄的缝）
			const mask = masks.get(r.layer.id)!;
			const cuts = cutsOf.get(r.layer.id)!;
			const n = Math.max(2, Math.ceil(len / (d / 2)));
			let edgeRun = 0;
			let edgeStart = -1;
			const edgeR = Math.max(1, Math.round((3 * h) / d));
			const voidAt = (ii: number, jj: number): boolean => {
				if (ii < 0 || jj < 0 || ii >= C || jj >= R || !mask[jj * C + ii]) return true;
				return !!(cuts.cutX[jj * grid.nx + ii] || cuts.cutX[jj * grid.nx + ii + 1] || cuts.cutY[jj * C + ii] || cuts.cutY[(jj + 1) * C + ii]);
			};
			for (let s2 = 0; s2 <= n; s2++) {
				const x = t.x1 + ((t.x2 - t.x1) * s2) / n;
				const y = t.y1 + ((t.y2 - t.y1) * s2) / n;
				const i = Math.floor((x - x0) / d);
				const j = Math.floor((y - y0) / d);
				const cu = (i >= 0 && j >= 0 && i < C && j < R && mask[j * C + i] === 1) || nearOwn(x, y, 0);
				let nearEdge = false;
				if (cu && !nearOwn(x, y, 3 * h)) {
					for (let dj = -edgeR; dj <= edgeR && !nearEdge; dj++) {
						for (let di = -edgeR; di <= edgeR; di++) {
							if (di * di + dj * dj > edgeR * edgeR) continue;
							if (voidAt(i + di, j + dj)) {
								nearEdge = true;
								break;
							}
						}
					}
				}
				if (nearEdge) {
					if (edgeStart < 0) edgeStart = s2;
					edgeRun = s2 - edgeStart + 1;
				}
				if ((!nearEdge || s2 === n) && edgeStart >= 0) {
					const runLen = (edgeRun * len) / n;
					if (runLen >= 5 * h) {
						const sm = edgeStart + edgeRun / 2;
						issues.push({ kind: 'plane-edge', severity: runLen > 30 * h ? 'medium' : 'low', layer: t.layer, trackId: t.id, x: t.x1 + ((t.x2 - t.x1) * sm) / n, y: t.y1 + ((t.y2 - t.y1) * sm) / n, lengthMm: runLen, needMm: 3 * h, message: `走线有 ${runLen.toFixed(1)} mm 距 ${r.layer.name} 铜皮边缘/空隙不足 3h（${(3 * h).toFixed(2)} mm），回流受挤压、边缘辐射增大` });
					}
					edgeStart = -1;
					edgeRun = 0;
				}
			}
		}
	});
	issues.sort((a, b) => sevRank[a.severity] - sevRank[b.severity]);

	const sourcesView: SourceView[] = [];
	for (const [pl, list] of sourcesMm) for (const s of list) sourcesView.push({ layerId: pl, x: s.x, y: s.y, current: s.current, kind: s.kind });
	return {
		net,
		freq,
		ok: res.planes.length > 0,
		grid: { x0, y0, d, nx: grid.nx, ny: grid.ny },
		planes: planesView,
		traces: tracksView(),
		vias: board.vias.filter((v) => v.x >= x0 && v.x <= x1 && v.y >= y0 && v.y <= y1).map((v) => ({ x: v.x, y: v.y, d: v.diameter, net: v.net, signal: v.net === net })),
		sources: sourcesView,
		refs: refsView,
		metrics,
		issues,
		warnings,
		solve: { iterations, converged, ms: now() - t0 },
	};

	function tracksView(): TraceView[] {
		return tracks.map((t, k) => ({ id: t.id, layer: t.layer, x1: t.x1, y1: t.y1, x2: t.x2, y2: t.y2, width: t.width, current: tCur[k] }));
	}
}

/** 某铜层在网格上的铜皮掩码：铺铜/填充（内电层减反焊盘）+ 同网络焊盘/走线/过孔，限制在板框内 */
export function planeMask(board: BoardModel, grid: Grid, pl: number, outlineMask: Uint8Array): Uint8Array {
	return rasterGeom(grid, geomOf(board, pl), outlineMask);
}

/** 板级缓存（板模型不可变：改板都会生成新对象），全板体检时各网络共用 */
const boardCache = new WeakMap<BoardModel, Map<string, unknown>>();
function cached<T>(board: BoardModel, key: string, make: () => T): T {
	let m = boardCache.get(board);
	if (!m) {
		m = new Map();
		boardCache.set(board, m);
	}
	if (!m.has(key)) m.set(key, make());
	return m.get(key) as T;
}

function geomOf(board: BoardModel, pl: number): PlaneGeom {
	return cached(board, `geom#${pl}`, () => planeGeom(board, pl));
}

/** 铜块编号与各铜块的单元包围盒 [i0,j0,i1,j1] */
interface CompInfo {
	cellComp: Int32Array;
	bb: Int32Array;
}

function compInfo(g: Grid, topo: Topology): CompInfo {
	const C = g.nx - 1;
	const bb = new Int32Array(4 * topo.nComp);
	for (let k = 0; k < topo.nComp; k++) {
		bb[4 * k] = 1 << 30;
		bb[4 * k + 1] = 1 << 30;
		bb[4 * k + 2] = -1;
		bb[4 * k + 3] = -1;
	}
	const cc = topo.cellComp;
	for (let c = 0; c < cc.length; c++) {
		const k = cc[c];
		if (k < 0) continue;
		const i = c % C;
		const j = (c - i) / C;
		if (i < bb[4 * k]) bb[4 * k] = i;
		if (j < bb[4 * k + 1]) bb[4 * k + 1] = j;
		if (i > bb[4 * k + 2]) bb[4 * k + 2] = i;
		if (j > bb[4 * k + 3]) bb[4 * k + 3] = j;
	}
	return { cellComp: cc, bb };
}

/**
 * 注入点吸附到铜单元。
 * - 同一层上常有好几个网络的铺铜（电源层的各个电源岛）。电容焊盘、过孔离自己网络的铺铜边缘只差零点几毫米时，
 *   最近的铜单元可能属于隔壁网络，吸附上去会误报"不连通"，而且结果随网格粗细跳变：先在附近找同网络（right）的铜。
 * - 花焊盘里的过孔在粗网格下会被十字缝切成只有一两格的孤岛，吸附到它上面同样会误报：
 *   最近的铜单元若属于只围着该点（1 mm 内）的小铜块，改吸附到附近的大铜块。
 */
function snapCell(g: Grid, mask: Uint8Array, comp: CompInfo, x: number, y: number, maxR: number, right?: (c: number) => boolean): number {
	const c0 = nearestSet(g, mask, x, y, maxR);
	if (c0 < 0) return c0;
	const C = g.nx - 1;
	const ci = Math.floor((x - g.x0) / g.d);
	const cj = Math.floor((y - g.y0) / g.d);
	const W = Math.max(maxR, Math.ceil(1e-3 / g.d));
	const small = (c: number): boolean => {
		const k = comp.cellComp[c];
		if (k < 0) return true;
		const b = 4 * k;
		return comp.bb[b] >= ci - W && comp.bb[b + 2] <= ci + W && comp.bb[b + 1] >= cj - W && comp.bb[b + 3] <= cj + W;
	};
	const wrong = right ? !right(c0) : false;
	if (!small(c0) && !wrong) return c0;
	const nearest = (ok: (c: number) => boolean): number => {
		let best = -1;
		let bd = Infinity;
		for (let j = cj - W - 1; j <= cj + W + 1; j++) {
			if (j < 0 || j >= g.ny - 1) continue;
			for (let i = ci - W - 1; i <= ci + W + 1; i++) {
				if (i < 0 || i >= C) continue;
				const c = j * C + i;
				const dd = (i - ci) ** 2 + (j - cj) ** 2;
				if (dd >= bd || !mask[c] || small(c) || !ok(c)) continue;
				bd = dd;
				best = c;
			}
		}
		return best;
	};
	if (wrong) {
		const c = nearest(right!);
		if (c >= 0) return c;
	}
	const c = nearest(() => true);
	return c >= 0 ? c : c0;
}

/** 整板粗网格上的参考平面：掩码、窄缝切边、铜块、封闭孔洞（含窄缝围成的）包围盒 [x0,y0,x1,y1]（mm） */
interface CoarsePlane {
	g: Grid;
	mask: Uint8Array;
	cuts: FaceCuts;
	comp: CompInfo;
	holes: number[][];
}

function coarsePlane(board: BoardModel, pl: number, fb: number[], dc: number): CoarsePlane {
	return cached(board, `coarse#${pl}#${fb.join(',')}#${dc}`, () => {
		const g = makeGrid(fb[0] * M, fb[1] * M, fb[2] * M, fb[3] * M, dc * M);
		const geom = geomOf(board, pl);
		const mask = rasterGeom(g, geom, outlineMaskOf(g, board));
		const cuts = faceCuts(g, geom, mask);
		const topo = buildTopology(g, mask, cuts);
		const holes: number[][] = Array.from({ length: topo.nGroups }, () => [Infinity, Infinity, -Infinity, -Infinity]);
		for (let n = 0; n < g.nx * g.ny; n++) {
			const v = topo.nodeVar[n];
			if (v < topo.nFree) continue;
			const hb = holes[v - topo.nFree];
			const i = n % g.nx;
			const x = fb[0] + i * dc;
			const y = fb[1] + ((n - i) / g.nx) * dc;
			if (x < hb[0]) hb[0] = x;
			if (y < hb[1]) hb[1] = y;
			if (x > hb[2]) hb[2] = x;
			if (y > hb[3]) hb[3] = y;
		}
		return { g, mask, cuts, comp: compInfo(g, topo), holes };
	});
}

/** 多源 BFS（只走未切断的边）：从 starts 到各 goal 的最短路径所经单元的包围盒 [i0,j0,i1,j1]；不可达的 goal 跳过 */
function corridorBBox(g: Grid, mask: Uint8Array, cuts: FaceCuts, starts: number[], goals: number[]): [number, number, number, number] | null {
	const { nx } = g;
	const C = nx - 1;
	const R = g.ny - 1;
	const prev = new Int32Array(C * R).fill(-1);
	const queue = new Int32Array(C * R);
	let head = 0;
	let tail = 0;
	for (const s of starts) {
		if (s < 0 || prev[s] >= 0) continue;
		prev[s] = s;
		queue[tail++] = s;
	}
	const go = (n: number, from: number): void => {
		if (!mask[n] || prev[n] >= 0) return;
		prev[n] = from;
		queue[tail++] = n;
	};
	while (head < tail) {
		const c = queue[head++];
		const i = c % C;
		const j = (c - i) / C;
		if (i > 0 && !cuts.cutX[j * nx + i]) go(c - 1, c);
		if (i < C - 1 && !cuts.cutX[j * nx + i + 1]) go(c + 1, c);
		if (j > 0 && !cuts.cutY[j * C + i]) go(c - C, c);
		if (j < R - 1 && !cuts.cutY[(j + 1) * C + i]) go(c + C, c);
	}
	let bb: [number, number, number, number] | null = null;
	for (const gl of goals) {
		if (gl < 0 || prev[gl] < 0) continue;
		bb ??= [Infinity, Infinity, -Infinity, -Infinity];
		let c = gl;
		for (;;) {
			const i = c % C;
			const j = (c - i) / C;
			if (i < bb[0]) bb[0] = i;
			if (j < bb[1]) bb[1] = j;
			if (i > bb[2]) bb[2] = i;
			if (j > bb[3]) bb[3] = j;
			if (prev[c] === c) break;
			c = prev[c];
		}
	}
	return bb;
}

/** 线段到矩形 [x0,y0,x1,y1] 的距离（相交为 0） */
function segRectDist(ax: number, ay: number, bx: number, by: number, r: number[]): number {
	// Liang–Barsky：线段有一部分落在矩形内则为 0
	let t0 = 0;
	let t1 = 1;
	const dx = bx - ax;
	const dy = by - ay;
	let hit = true;
	for (const [p, q] of [[-dx, ax - r[0]], [dx, r[2] - ax], [-dy, ay - r[1]], [dy, r[3] - ay]]) {
		if (p === 0) {
			if (q < 0) hit = false;
			continue;
		}
		const t = q / p;
		if (p < 0) t0 = Math.max(t0, t);
		else t1 = Math.min(t1, t);
	}
	if (hit && t0 <= t1) return 0;
	const ptRect = (x: number, y: number): number => Math.hypot(Math.max(r[0] - x, 0, x - r[2]), Math.max(r[1] - y, 0, y - r[3]));
	const ptSeg = (x: number, y: number): number => {
		const L = dx * dx + dy * dy;
		const t = L > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L)) : 0;
		return Math.hypot(ax + t * dx - x, ay + t * dy - y);
	};
	return Math.min(ptRect(ax, ay), ptRect(bx, by), ptSeg(r[0], r[1]), ptSeg(r[2], r[1]), ptSeg(r[0], r[3]), ptSeg(r[2], r[3]));
}

/**
 * 跨缝处回流要绕多远：过 (x,y) 沿缝的走向（取走线法向 (nx,ny)）量空隙两侧各延伸多远，取短的一侧来回 ×2。
 * 空隙一直通到探测线尽头（板外/铜皮外）的一侧绕不过去；两侧都通 → Infinity（平面在这里被整条切开）。
 */
function detourAround(geom: PlaneGeom, x: number, y: number, nx: number, ny: number, L: number, fatHalf: number): number {
	const cov = segmentCover(geom, x - nx * L, y - ny * L, x + nx * L, y + ny * L, fatHalf);
	const gaps = complement(cov, 2 * L);
	for (let q = 0; q < gaps.length; q += 2) {
		if (gaps[q] > L + 1e-9 || gaps[q + 1] < L - 1e-9) continue;
		const a = gaps[q] <= 1e-6 ? Infinity : L - gaps[q];
		const b = gaps[q + 1] >= 2 * L - 1e-6 ? Infinity : gaps[q + 1] - L;
		return 2 * Math.min(a, b);
	}
	return 0;
}

function emptySolution(g: Grid, z: number): PlaneSolution {
	const nfx = g.nx * (g.ny - 1);
	const nfy = (g.nx - 1) * g.ny;
	return {
		z,
		fxr: new Float64Array(nfx),
		fxi: new Float64Array(nfx),
		fyr: new Float64Array(nfy),
		fyi: new Float64Array(nfy),
		dc: { fx: new Float64Array(nfx), fy: new Float64Array(nfy), iterations: 0, ok: false },
		topo: { nFree: 0, nGroups: 0, nodeVar: new Int32Array(0), groupSize: new Int32Array(0), cellComp: new Int32Array(0), nComp: 0 },
		rs: 0,
	};
}
