/**
 * 回流修复建议（版图优化，目标函数 = ΔL）：
 * 一、"换层处回流无法就近在参考平面间转移"：在换层过孔附近搜索可以放置的位置
 *   - 两侧参考平面是同一网络（如 GND/GND）：补一个该网络的缝合过孔
 *   - 两侧是不同网络（如 GND/3V3）：补一颗两网络之间的 0402 去耦电容，两个焊盘各打一个过孔到对应平面
 * 二、"走线跨过参考平面上两个不同网络之间的缝"（分割开的电源岛）：在跨缝处旁边补一颗跨缝的 0402 电容，
 *   两脚顺着走线方向分别落在缝两侧，各打一个过孔到自己那块铜皮
 * 候选位置先按可行性筛选（与其他网络铜皮的间距、板框、过孔落在对应平面的铜皮上），
 * 再按到换层过孔的距离挑出方向各异的前几个，逐个放进板模型、用同一个求解器复算 ΔL，取最好的。
 * 多个问题依次贪心处理，每一步都在前一步的结果上复算，最后给出总的 ΔL 变化。
 */
import type { BoardModel, Component, Pad, Ring, Via } from './board.ts';
import { LAYER_BOTTOM, LAYER_MULTI, LAYER_TOP } from './board.ts';
import { analyzeNet, type AnalyzeOptions, type Issue, type NetAnalysis } from './analyze.ts';
import { dist2PointSeg, pointInRegion, pointInRing, roundRectRing } from './geom.ts';

export interface ViaSpec {
	net: string;
	x: number;
	y: number;
	diameter: number;
	drill: number;
}

export interface FixVia extends ViaSpec {
	kind: 'via';
}

export interface FixCap {
	kind: 'cap';
	/** 贴装层：1 顶层、2 底层 */
	layer: number;
	/** 器件中心（mm）与方向（度） */
	x: number;
	y: number;
	rotation: number;
	pads: Array<{ net: string; x: number; y: number }>;
	vias: ViaSpec[];
}

export type Fix = (FixVia | FixCap) & {
	/** 针对的问题位置 */
	at: { x: number; y: number; kind: Issue['kind']; nets: string[] };
	/** 到换层过孔的距离（mm） */
	distanceMm: number;
	deltaLBefore: number;
	deltaLAfter: number;
	/** 用求解器复算过的候选数 */
	evaluated: number;
};

export interface OptimizeOptions extends AnalyzeOptions {
	/** 与其他网络铜皮的最小间距（mm），默认 0.15 */
	clearance?: number;
	/** 搜索半径（mm），默认 3 */
	searchRadius?: number;
	/** 每个问题用求解器复算的候选数，默认 4 */
	evaluate?: number;
	/** 新过孔尺寸（mm）；默认取板上最常用的过孔尺寸 */
	viaDiameter?: number;
	viaDrill?: number;
	/** ΔL 至少改善多少（nH）才采纳，默认 0.02 */
	minGain?: number;
}

export interface OptimizeResult {
	net: string;
	before?: number;
	after?: number;
	fixes: Fix[];
	skipped: Array<{ at: { x: number; y: number; kind: Issue['kind'] }; reason: string }>;
	/** 加入全部修复后的板模型与分析结果 */
	board: BoardModel;
	analysis: NetAnalysis;
	ms: number;
}

/** 0402：焊盘 0.6 × 0.5 mm，中心距 1.0 mm；过孔打在焊盘外侧 */
const CAP = { padW: 0.6, padH: 0.5, pitch: 1.0 };

type Candidate = (FixVia | FixCap) & { r: number; ang: number };

function now(): number {
	return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/** 板上最常用的过孔尺寸 */
function commonVia(board: BoardModel): { diameter: number; drill: number } {
	const count = new Map<string, number>();
	for (const v of board.vias) {
		const k = `${v.diameter.toFixed(3)}/${v.drill.toFixed(3)}`;
		count.set(k, (count.get(k) ?? 0) + 1);
	}
	let best = '';
	let n = 0;
	for (const [k, c] of count) {
		if (c > n) {
			n = c;
			best = k;
		}
	}
	if (!best) return { diameter: 0.6, drill: 0.3 };
	const [d, h] = best.split('/').map(Number);
	return { diameter: d, drill: h };
}

function distToRing(ring: Ring, x: number, y: number): number {
	if (pointInRing(ring, x, y)) return 0;
	let m = Infinity;
	const n = ring.length / 2;
	for (let i = 0; i < n; i++) {
		const j = (i + 1) % n;
		m = Math.min(m, dist2PointSeg(x, y, ring[2 * i], ring[2 * i + 1], ring[2 * j], ring[2 * j + 1]));
	}
	return Math.sqrt(m);
}

/** 局部障碍物：搜索区域内其他网络的走线、焊盘、过孔，以及板框 */
class Obstacles {
	private board: BoardModel;
	private tracks: BoardModel['tracks'];
	private pads: Pad[];
	private vias: Via[];

	constructor(board: BoardModel, cx: number, cy: number, radius: number) {
		this.board = board;
		const near = (x1: number, y1: number, x2: number, y2: number, pad: number): boolean =>
			Math.max(x1, x2) >= cx - radius - pad && Math.min(x1, x2) <= cx + radius + pad && Math.max(y1, y2) >= cy - radius - pad && Math.min(y1, y2) <= cy + radius + pad;
		this.tracks = board.tracks.filter((t) => near(t.x1, t.y1, t.x2, t.y2, t.width));
		this.pads = board.pads.filter((p) => near(p.x, p.y, p.x, p.y, 3));
		this.vias = board.vias.filter((v) => near(v.x, v.y, v.x, v.y, v.diameter));
	}

	/**
	 * 半径 r 的圆形铜皮（网络 net）放在 (x, y) 是否满足间距。
	 * layers 为该铜皮占用的铜层；过孔贯穿所有层，传 null。
	 */
	fits(x: number, y: number, r: number, net: string, layers: number[] | null, clearance: number): boolean {
		const onLayer = (l: number): boolean => layers === null || l === LAYER_MULTI || layers.includes(l);
		for (const t of this.tracks) {
			if (t.net === net || !onLayer(t.layer)) continue;
			if (Math.sqrt(dist2PointSeg(x, y, t.x1, t.y1, t.x2, t.y2)) < r + t.width / 2 + clearance) return false;
		}
		for (const p of this.pads) {
			if (p.net === net && p.net !== '') continue;
			if (!onLayer(p.layer)) continue;
			if (distToRing(p.shape, x, y) < r + clearance) return false;
		}
		// 过孔贯穿所有层：任何网络的过孔都不能重叠（同网络重叠也没有意义）
		for (const v of this.vias) {
			if (Math.hypot(v.x - x, v.y - y) < r + v.diameter / 2 + clearance) return false;
		}
		return this.insideOutline(x, y, r + 0.3);
	}

	/** 在板框内，且离板框（含开孔）边界至少 margin */
	insideOutline(x: number, y: number, margin: number): boolean {
		const edge = (ring: Ring): number => {
			let m = Infinity;
			const n = ring.length / 2;
			for (let i = 0; i < n; i++) {
				const j = (i + 1) % n;
				m = Math.min(m, dist2PointSeg(x, y, ring[2 * i], ring[2 * i + 1], ring[2 * j], ring[2 * j + 1]));
			}
			return Math.sqrt(m);
		};
		return this.board.outline.some((reg) => pointInRegion(reg, x, y) && edge(reg.outer) >= margin && reg.holes.every((h) => edge(h) >= margin));
	}
}

/** 点 (x, y) 是否落在分析结果中某个平面的铜皮上 */
function onPlaneCopper(a: NetAnalysis, layerId: number, x: number, y: number): boolean {
	const p = a.planes.find((pl) => pl.layerId === layerId);
	if (!p) return false;
	const { x0, y0, d, nx, ny } = a.grid;
	const i = Math.floor((x - x0) / d);
	const j = Math.floor((y - y0) / d);
	if (i < 0 || j < 0 || i >= nx - 1 || j >= ny - 1) return false;
	return p.copper[j * (nx - 1) + i] === 1;
}

/** 在换层点周围生成可行的候选（按距离排序，方向错开） */
function candidates(board: BoardModel, a: NetAnalysis, iss: Issue, o: Required<Pick<OptimizeOptions, 'clearance' | 'searchRadius' | 'viaDiameter' | 'viaDrill'>>): Candidate[] {
	const planes = iss.planes ?? [];
	const nets = iss.nets ?? [];
	const obs = new Obstacles(board, iss.x, iss.y, o.searchRadius + 3);
	const rv = o.viaDiameter / 2;
	const out: Candidate[] = [];
	// 平面在换层点下方那块铜的网络（分成几块的电源层上不一定是整层的主网络）
	const netOfPlane = (pl: number, k: number): string | undefined => iss.planeNets?.[k] ?? a.planes.find((p) => p.layerId === pl)?.net;
	const planeOf = (net: string): number[] => planes.filter((pl, k) => netOfPlane(pl, k) === net);
	const multi = (pl: number): boolean => new Set(board.areas.filter((ar) => ar.layer === pl).map((ar) => ar.net)).size > 1;
	const lands = (pl: number, net: string, x: number, y: number): boolean => onPlaneCopper(a, pl, x, y) && (!multi(pl) || onNetCopper(board, pl, net, x, y));
	for (let r = rv * 2 + o.clearance; r <= o.searchRadius + 1e-9; r += 0.15) {
		for (let k = 0; k < 24; k++) {
			const ang = (k * Math.PI) / 12;
			const cx = iss.x + r * Math.cos(ang);
			const cy = iss.y + r * Math.sin(ang);
			if (nets.length === 1) {
				const net = nets[0];
				if (!planeOf(net).every((pl) => lands(pl, net, cx, cy))) continue;
				if (!obs.fits(cx, cy, rv, net, null, o.clearance)) continue;
				out.push({ kind: 'via', net, x: cx, y: cy, diameter: o.viaDiameter, drill: o.viaDrill, r, ang });
			}
			else if (nets.length === 2) {
				// 切向放置：两个焊盘到换层过孔的距离相同
				for (const layer of [LAYER_TOP, LAYER_BOTTOM]) {
					const th = ang + Math.PI / 2;
					const ux = Math.cos(th);
					const uy = Math.sin(th);
					const pads = nets.map((net, s) => ({ net, x: cx + (s ? 1 : -1) * ux * CAP.pitch / 2, y: cy + (s ? 1 : -1) * uy * CAP.pitch / 2 }));
					// 过孔放在焊盘外侧，紧挨焊盘
					const off = CAP.pitch / 2 + CAP.padW / 2 + rv + 0.05;
					const vias = nets.map((net, s) => ({ net, x: cx + (s ? 1 : -1) * ux * off, y: cy + (s ? 1 : -1) * uy * off, diameter: o.viaDiameter, drill: o.viaDrill }));
					const padR = Math.hypot(CAP.padW, CAP.padH) / 2;
					const ok = pads.every((p) => obs.fits(p.x, p.y, padR, p.net, [layer], o.clearance))
						&& vias.every((v) => obs.fits(v.x, v.y, rv, v.net, null, o.clearance) && planeOf(v.net).every((pl) => lands(pl, v.net, v.x, v.y)));
					if (!ok) continue;
					out.push({ kind: 'cap', layer, x: cx, y: cy, rotation: ((th * 180) / Math.PI + 360) % 180, pads, vias, r, ang });
				}
			}
		}
	}
	return out;
}

/** 点是否落在某层某网络的铺铜上 */
function onNetCopper(board: BoardModel, layer: number, net: string, x: number, y: number): boolean {
	return board.areas.some((a) => a.layer === layer && a.net === net && a.regions.some((r) => pointInRegion(r, x, y)));
}

/** 跨分割（缝两侧是不同网络）：在跨缝处旁边生成跨缝电容的候选（离跨缝处由近到远，走线两侧各一串） */
function bridgeCandidates(board: BoardModel, a: NetAnalysis, iss: Issue, o: Required<Pick<OptimizeOptions, 'clearance' | 'searchRadius' | 'viaDiameter' | 'viaDrill'>>): Candidate[] {
	const nets = iss.nets ?? [];
	const t = board.tracks.find((x) => x.id === iss.trackId && x.layer === iss.layer);
	if (!t || nets.length !== 2) return [];
	const len = Math.hypot(t.x2 - t.x1, t.y2 - t.y1);
	if (!(len > 0)) return [];
	const ux = (t.x2 - t.x1) / len;
	const uy = (t.y2 - t.y1) / len;
	const pl = a.refs.find((r) => r.layer === t.layer)?.refs.map((r) => r.layerId).find((id) => nets.every((n) => board.areas.some((ar) => ar.layer === id && ar.net === n)));
	if (pl === undefined) return [];
	const zOf = (id: number): number => board.stackup.copper.find((c) => c.id === id)?.z ?? 0;
	// 电容贴在离这层平面更近的外层，引线最短
	const layer = Math.abs(zOf(LAYER_TOP) - zOf(pl)) <= Math.abs(zOf(LAYER_BOTTOM) - zOf(pl)) ? LAYER_TOP : LAYER_BOTTOM;
	const obs = new Obstacles(board, iss.x, iss.y, o.searchRadius + 3);
	const rv = o.viaDiameter / 2;
	const padR = Math.hypot(CAP.padW, CAP.padH) / 2;
	const off = CAP.pitch / 2 + CAP.padW / 2 + rv + 0.05;
	const rotation = ((Math.atan2(uy, ux) * 180) / Math.PI + 360) % 180;
	const out: Candidate[] = [];
	for (const side of [-1, 1]) {
		for (let w = t.width / 2 + padR + o.clearance; w <= o.searchRadius + 1e-9; w += 0.15) {
			// 缝不一定垂直于走线：沿走线方向小范围平移，找到两个过孔正好各落在自己网络铜皮上的位置
			for (const sh of [0, -0.2, 0.2, -0.4, 0.4, -0.6, 0.6]) {
				const cx = iss.x - side * w * uy + sh * ux;
				const cy = iss.y + side * w * ux + sh * uy;
				const pads = nets.map((net, k) => ({ net, x: cx + (k ? 1 : -1) * ux * CAP.pitch / 2, y: cy + (k ? 1 : -1) * uy * CAP.pitch / 2 }));
				const vias = nets.map((net, k) => ({ net, x: cx + (k ? 1 : -1) * ux * off, y: cy + (k ? 1 : -1) * uy * off, diameter: o.viaDiameter, drill: o.viaDrill }));
				const ok = pads.every((p) => obs.fits(p.x, p.y, padR, p.net, [layer], o.clearance))
					&& vias.every((v) => obs.fits(v.x, v.y, rv, v.net, null, o.clearance) && onNetCopper(board, pl, v.net, v.x, v.y));
				if (!ok) continue;
				out.push({ kind: 'cap', layer, x: cx, y: cy, rotation, pads, vias, r: Math.hypot(cx - iss.x, cy - iss.y), ang: side > 0 ? Math.PI / 2 : -Math.PI / 2 });
				break;
			}
		}
	}
	return out;
}

/** 挑出距离最近、方向至少错开 60° 的若干个 */
function pickDiverse(cands: Candidate[], n: number): Candidate[] {
	const sorted = [...cands].sort((p, q) => p.r - q.r);
	const picked: Candidate[] = [];
	for (const c of sorted) {
		if (picked.length >= n) break;
		const close = picked.some((p) => {
			let da = Math.abs(p.ang - c.ang) % (2 * Math.PI);
			if (da > Math.PI) da = 2 * Math.PI - da;
			return da < Math.PI / 3 && (p.kind !== 'cap' || c.kind !== 'cap' || p.layer === c.layer);
		});
		if (!close) picked.push(c);
	}
	return picked;
}

let seq = 0;

/** 把修复加进板模型（返回新对象，不改原板） */
export function applyFix(board: BoardModel, f: FixVia | FixCap): BoardModel {
	const vias = [...board.vias];
	const pads = [...board.pads];
	const components = [...board.components];
	const id = `rs${++seq}`;
	if (f.kind === 'via') vias.push({ id: `${id}-via`, net: f.net, x: f.x, y: f.y, diameter: f.diameter, drill: f.drill });
	else {
		const comp: Component = { id: `${id}-cap`, designator: `C_RS${seq}`, layer: f.layer, x: f.x, y: f.y, padIds: [] };
		f.pads.forEach((p, k) => {
			const pad: Pad = { id: `${id}-pad${k + 1}`, net: p.net, layer: f.layer, x: p.x, y: p.y, shape: roundRectRing(p.x, p.y, CAP.padW, CAP.padH, 0.05, f.rotation, { maxSeg: 0.1 }), componentId: comp.id, designator: comp.designator, number: String(k + 1) };
			pads.push(pad);
			comp.padIds.push(pad.id);
		});
		components.push(comp);
		f.vias.forEach((v, k) => vias.push({ id: `${id}-via${k + 1}`, net: v.net, x: v.x, y: v.y, diameter: v.diameter, drill: v.drill }));
	}
	return { ...board, vias, pads, components };
}

const TRANSFER: Array<Issue['kind']> = ['no-return-via', 'far-return-via'];

/** 对一个网络的换层回流问题逐个给出修复，并复算 ΔL */
export function optimizeNet(board: BoardModel, net: string, opts: OptimizeOptions = {}): OptimizeResult {
	const t0 = now();
	const via = commonVia(board);
	const o = {
		clearance: opts.clearance ?? 0.15,
		searchRadius: opts.searchRadius ?? 3,
		viaDiameter: opts.viaDiameter ?? via.diameter,
		viaDrill: opts.viaDrill ?? via.drill,
	};
	const nEval = opts.evaluate ?? 4;
	const minGain = opts.minGain ?? 0.02;
	const aOpts: AnalyzeOptions = { ...opts, freq: Infinity, computeDeltaL: true, cache: undefined };
	let cur = board;
	let a = analyzeNet(cur, net, aOpts);
	const before = a.metrics.deltaLnH;
	const fixes: Fix[] = [];
	const skipped: OptimizeResult['skipped'] = [];
	const isBridge = (i: Issue): boolean => i.kind === 'split-crossing' && i.severity !== 'low' && i.nets?.length === 2 && i.nets[0] !== i.nets[1];
	const targets = a.issues.filter((i) => (TRANSFER.includes(i.kind) && (i.nets?.length ?? 0) >= 1 && (i.planes?.length ?? 0) >= 2) || isBridge(i));
	// 先接通被分割切断的回流（跨缝电容），再处理换层：回流不通时，换层处补什么 ΔL 都算不出来
	targets.sort((p, q) => Number(isBridge(q)) - Number(isBridge(p)));
	let pending = targets;
	for (let pass = 0; pass < 2 && pending.length; pass++) {
		const retry: Issue[] = [];
		const nFix = fixes.length;
		for (const iss of pending) {
			const at = { x: iss.x, y: iss.y, kind: iss.kind };
			// 换层处原本没有任何回流通道、或回流被分割切断：附加电感视为无穷大，任何能给出通路的候选都算改善
			const base = a.metrics.deltaLnH ?? (a.metrics.noReturnPath || a.issues.some((i) => i.kind === 'disconnected') ? Infinity : undefined);
			if (base === undefined) {
				skipped.push({ at, reason: 'ΔL 不可比（回流不连通），无法评估修复效果' });
				continue;
			}
			const cands = pickDiverse(isBridge(iss) ? bridgeCandidates(cur, a, iss, o) : candidates(cur, a, iss, o), nEval);
			if (!cands.length) {
				skipped.push({ at, reason: `${o.searchRadius} mm 内没有满足间距的位置` });
				continue;
			}
			let best: { c: Candidate; b: BoardModel; a: NetAnalysis; dl: number } | null = null;
			for (const c of cands) {
				const b2 = applyFix(cur, c);
				const a2 = analyzeNet(b2, net, aOpts);
				const dl = a2.metrics.deltaLnH;
				if (dl !== undefined && (!best || dl < best.dl)) best = { c, b: b2, a: a2, dl };
			}
			if (!best || best.dl > base - minGain) {
				// 当时回流还不通（ΔL 算不出）：等别处的修复接通后再试一次
				if (!best && base === Infinity && pass === 0) retry.push(iss);
				else skipped.push({ at, reason: '补上后 ΔL 没有明显改善' });
				continue;
			}
			const { r, ang, ...spec } = best.c;
			void ang;
			fixes.push({ ...spec, at: { ...at, nets: iss.nets ?? [] }, distanceMm: r, deltaLBefore: base, deltaLAfter: best.dl, evaluated: cands.length } as Fix);
			cur = best.b;
			a = best.a;
		}
		if (fixes.length === nFix) {
			for (const iss of retry) skipped.push({ at: { x: iss.x, y: iss.y, kind: iss.kind }, reason: '补上后 ΔL 没有明显改善' });
			break;
		}
		pending = retry;
	}
	return { net, before, after: a.metrics.deltaLnH, fixes, skipped, board: cur, analysis: a, ms: now() - t0 };
}
