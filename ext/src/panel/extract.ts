/**
 * 从嘉立创EDA 当前 PCB 读取板模型（API 单位 mil → 模型单位 mm）。
 * 只用官方类型包里声明的公开接口；BETA 接口（getStackup）失败时按铜层数回退到预设层叠。
 * 面板运行在 IFrame 里，全局枚举不一定注入，所以枚举一律用字面值比较。
 */
import type { BoardModel, CopperArea, Component, Pad, Region, Stackup, Track, Via } from '../../../core/src/board.ts';
import { LAYER_MULTI, LAYER_OUTLINE } from '../../../core/src/board.ts';
import { appendArc, chainToRings, parseComplexPolygon, parsePolygonSource, padShapeRing, ringBBox, ringsToRegions } from '../../../core/src/geom.ts';
import { buildStackup, presetStackup, type StackItem } from '../../../core/src/stackup.ts';
import { layerLabel } from '../../../core/src/stackup.ts';

const MIL = 0.0254;
const SEG = { maxSeg: 4 }; // 圆弧离散最大弦长（mil）
/** EPCB_PrimitiveFillMode.INNER_ELECTRICAL_LAYER */
const FILL_INNER_PLANE = 2;

type Progress = (msg: string) => void;

const toMm = (r: number[]): number[] => r.map((v) => v * MIL);

function regionFromRings(rings: number[][]): Region | null {
	if (!rings.length) return null;
	return { outer: toMm(rings[0]), holes: rings.slice(1).map(toMm) };
}

function safe<T>(fn: () => T, fallback: T): T {
	try {
		const v = fn();
		return v === undefined || v === null ? fallback : v;
	}
	catch {
		return fallback;
	}
}

async function attempt<T>(fn: () => Promise<T>): Promise<T | undefined> {
	try {
		return await fn();
	}
	catch {
		return undefined;
	}
}

async function inChunks<T>(items: T[], size: number, fn: (t: T) => Promise<void>): Promise<void> {
	for (let k = 0; k < items.length; k += size) await Promise.all(items.slice(k, k + size).map(fn));
}

/** 叠层厚度单位换算到 mm */
function unitFactor(unit: string | undefined): number {
	const u = (unit ?? 'mil').toLowerCase();
	if (u.includes('mm')) return 1;
	if (u.includes('um') || u.includes('μm') || u.includes('µm')) return 0.001;
	if (u.includes('inch')) return 25.4;
	return MIL;
}

/** 当前 PCB 启用的铜层（id、名称、是否内电层），按 顶层 → 内层 → 底层 排序 */
async function copperLayers(): Promise<Array<{ id: number; name: string; plane: boolean }>> {
	const layers = (await attempt(() => eda.pcb_Layer.getAllLayers())) ?? [];
	const out: Array<{ id: number; name: string; plane: boolean }> = [];
	for (const l of layers) {
		const id = Number(l.id);
		const type = String(l.type);
		const isCopperId = id === 1 || id === 2 || (id >= 15 && id <= 46);
		if (!isCopperId || (type !== 'SIGNAL' && type !== 'PLANE') || Number(l.layerStatus) === 0) continue;
		out.push({ id, name: l.name, plane: type === 'PLANE' });
	}
	const rank = (id: number): number => (id === 1 ? 0 : id === 2 ? 1000 : id);
	return out.sort((a, b) => rank(a.id) - rank(b.id));
}

export async function readStackup(progress?: Progress): Promise<{ stackup: Stackup; warnings: string[] }> {
	const warnings: string[] = [];
	const layers = await copperLayers();
	const planeIds = new Set(layers.filter((l) => l.plane).map((l) => l.id));
	try {
		const st = await eda.pcb_Layer.getStackup();
		if (st && Array.isArray(st.layers) && st.layers.length) {
			const f = unitFactor(st.unit);
			const items: StackItem[] = [];
			for (const l of [...st.layers].sort((a, b) => a.zIndex - b.zIndex)) {
				if (l.kind === 'copper') {
					let t = Number(l.thickness) * f;
					if (!(t > 0.003 && t < 0.3)) {
						warnings.push(`铜层 ${l.layerName} 厚度 ${l.thickness} ${st.unit ?? ''} 异常，按 1oz 处理`);
						t = 0.035;
					}
					const plane = planeIds.has(Number(l.layerId)) || String(l.layerType).toUpperCase() === 'PLANE';
					items.push({ kind: 'copper', layerId: Number(l.layerId), name: layerLabel(l.layerName || `L${l.layerId}`), thickness: t, copperKind: plane ? 'plane' : 'signal' });
				}
				else if (l.kind === 'dielectric') {
					const t = Number(l.thickness) * f;
					items.push({ kind: 'dielectric', name: l.material || l.layerName || '介质', thickness: t > 0 ? t : 0.1, dk: Number(l.permittivity) || 4.4, df: Number(l.lossTangent) || undefined, material: l.material });
				}
			}
			const s = buildStackup(items, 'eda');
			if (s.copper.length >= 2) {
				progress?.(`已读取叠层：${s.copper.length} 层，板厚 ${s.totalThickness.toFixed(2)} mm`);
				return { stackup: s, warnings };
			}
		}
	}
	catch (e) {
		warnings.push(`读取物理叠层失败（需要嘉立创EDA ≥ 4.1.93）：${(e as Error)?.message ?? e}`);
	}
	// 回退：按铜层数选预设，并换成实际图层 ID 与名称
	const s = presetStackup(layers.length >= 4 ? 'JLC04161H-7628' : '2层 1.6mm FR4');
	if (layers.length === s.copper.length) {
		s.copper.forEach((c, i) => {
			c.id = layers[i].id;
			c.name = layerLabel(layers[i].name);
			c.kind = layers[i].plane ? 'plane' : 'signal';
		});
	}
	else if (layers.length) warnings.push(`铜层数 ${layers.length} 与预设层叠不符，层间距为近似值`);
	warnings.push(`使用预设层叠 ${s.name}（近似值），结果仅供参考`);
	return { stackup: s, warnings };
}

export interface ExtractResult {
	board: BoardModel;
	warnings: string[];
	ms: number;
}

export async function extractBoard(progress?: Progress): Promise<ExtractResult> {
	const t0 = Date.now();
	const warnings: string[] = [];
	const { stackup, warnings: w1 } = await readStackup(progress);
	warnings.push(...w1);
	const copperIds = new Set(stackup.copper.map((c) => c.id));

	progress?.('读取走线…');
	const tracks: Track[] = [];
	const outlinePolys: number[][] = [];
	const outlineRings: number[][] = [];
	for (const l of (await attempt(() => eda.pcb_PrimitiveLine.getAll())) ?? []) {
		const layer = Number(l.getState_Layer());
		const seg = [l.getState_StartX(), l.getState_StartY(), l.getState_EndX(), l.getState_EndY()];
		if (layer === LAYER_OUTLINE) outlinePolys.push(seg);
		if (!copperIds.has(layer)) continue;
		tracks.push({ id: l.getState_PrimitiveId(), net: l.getState_Net() ?? '', layer, x1: seg[0] * MIL, y1: seg[1] * MIL, x2: seg[2] * MIL, y2: seg[3] * MIL, width: l.getState_LineWidth() * MIL });
	}
	for (const a of (await attempt(() => eda.pcb_PrimitiveArc.getAll())) ?? []) {
		const layer = Number(a.getState_Layer());
		if (layer !== LAYER_OUTLINE && !copperIds.has(layer)) continue;
		const sx = a.getState_StartX();
		const sy = a.getState_StartY();
		const pts = [sx, sy];
		appendArc(pts, sx, sy, a.getState_EndX(), a.getState_EndY(), a.getState_ArcAngle(), SEG);
		if (layer === LAYER_OUTLINE) {
			outlinePolys.push(pts);
			continue;
		}
		const id = a.getState_PrimitiveId();
		const net = a.getState_Net() ?? '';
		const width = a.getState_LineWidth() * MIL;
		for (let k = 0; k + 3 < pts.length; k += 2) tracks.push({ id, net, layer, x1: pts[k] * MIL, y1: pts[k + 1] * MIL, x2: pts[k + 2] * MIL, y2: pts[k + 3] * MIL, width });
	}
	for (const pl of (await attempt(() => eda.pcb_PrimitivePolyline.getAll())) ?? []) {
		const layer = Number(pl.getState_Layer());
		if (layer !== LAYER_OUTLINE && !copperIds.has(layer)) continue;
		const src = safe(() => pl.getState_Polygon().getSource(), [] as Array<string | number>);
		const head = String(src[0]).toUpperCase();
		if (layer === LAYER_OUTLINE) {
			if (head === 'R' || head === 'CIRCLE') outlineRings.push(parsePolygonSource(src, SEG));
			else outlinePolys.push(parsePolygonSource(src, SEG, true));
			continue;
		}
		// 铜层上的折线：按走线处理
		const pts = parsePolygonSource(src, SEG, true);
		if (head === 'R' || head === 'CIRCLE') pts.push(pts[0], pts[1]);
		const id = pl.getState_PrimitiveId();
		const net = pl.getState_Net() ?? '';
		const width = pl.getState_LineWidth() * MIL;
		for (let k = 0; k + 3 < pts.length; k += 2) tracks.push({ id, net, layer, x1: pts[k] * MIL, y1: pts[k + 1] * MIL, x2: pts[k + 2] * MIL, y2: pts[k + 3] * MIL, width });
	}

	progress?.('读取过孔…');
	const vias: Via[] = ((await attempt(() => eda.pcb_PrimitiveVia.getAll())) ?? []).map((v) => ({
		id: v.getState_PrimitiveId(),
		net: v.getState_Net() ?? '',
		x: v.getState_X() * MIL,
		y: v.getState_Y() * MIL,
		diameter: v.getState_Diameter() * MIL,
		drill: v.getState_HoleDiameter() * MIL,
	}));

	progress?.('读取器件与焊盘…');
	const pads: Pad[] = [];
	const components: Component[] = [];
	const padSeen = new Set<string>();
	const toPad = (p: IPCB_PrimitivePad, comp?: Component): Pad | null => {
		const id = safe(() => p.getState_PrimitiveId(), '');
		if (!id || padSeen.has(id)) return null;
		padSeen.add(id);
		const x = p.getState_X();
		const y = p.getState_Y();
		const rot = safe(() => p.getState_Rotation(), 0);
		const ring = toMm(padShapeRing(safe(() => p.getState_Pad() as unknown, undefined), x, y, rot, SEG));
		const hole = safe(() => p.getState_Hole() as unknown as Array<string | number> | null, null);
		const drill = Array.isArray(hole) && hole.length > 1 ? Number(hole[1]) * MIL : undefined;
		return { id, net: safe(() => p.getState_Net(), '') ?? '', layer: Number(safe(() => p.getState_Layer(), 1)), x: x * MIL, y: y * MIL, shape: ring, drill, componentId: comp?.id, designator: comp?.designator, number: safe(() => p.getState_PadNumber(), '') };
	};
	const comps = (await attempt(() => eda.pcb_PrimitiveComponent.getAll())) ?? [];
	await inChunks(comps, 16, async (c) => {
		const comp: Component = { id: c.getState_PrimitiveId(), designator: safe(() => c.getState_Designator(), '') ?? '', layer: Number(safe(() => c.getState_Layer(), 1)), x: c.getState_X() * MIL, y: c.getState_Y() * MIL, padIds: [] };
		const pins = (await attempt(() => eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(comp.id))) ?? [];
		for (const p of pins) {
			const pad = toPad(p as unknown as IPCB_PrimitivePad, comp);
			if (pad) {
				pads.push(pad);
				comp.padIds.push(pad.id);
			}
		}
		components.push(comp);
	});
	for (const p of (await attempt(() => eda.pcb_PrimitivePad.getAll())) ?? []) {
		const pad = toPad(p);
		if (pad) pads.push(pad);
	}

	progress?.('读取铺铜与填充…');
	const areas: CopperArea[] = [];
	// 铺铜填充结果的坐标单位与其他接口不一致：真机实测（v4.1.128）为 0.01 inch（10 mil，文件格式内部单位），
	// 其余接口为 mil。这里不写死倍数：用"填充结果必须落在铺铜边框内"逐块判定，判不出的按多数表决。
	interface RawPour { id: string; net: string; layer: number; name: string; border: number[] | null; fills: Array<{ src: unknown; bb: number[]; fill: boolean; lineWidth: number }>; scale: number }
	const rawPours: RawPour[] = [];
	for (const pour of (await attempt(() => eda.pcb_PrimitivePour.getAll())) ?? []) {
		const layer = Number(pour.getState_Layer());
		if (!copperIds.has(layer)) continue;
		const borderRings = parseComplexPolygon(safe(() => pour.getState_ComplexPolygon().getSource() as unknown, null), SEG);
		const poured = await attempt(() => pour.getCopperRegion());
		const fills: RawPour['fills'] = [];
		for (const f of safe(() => poured?.getState_PourFills() ?? [], [])) {
			const src = safe(() => f.path.getSource() as unknown, null);
			const bb = sourceBBox(src);
			if (bb) fills.push({ src, bb, fill: f.fill !== false, lineWidth: Number(f.lineWidth) || 0 });
		}
		const rp: RawPour = { id: pour.getState_PrimitiveId(), net: pour.getState_Net() ?? '', layer, name: safe(() => pour.getState_PourName(), '') || pour.getState_PrimitiveId(), border: borderRings.length ? ringBBox(borderRings[0]) : null, fills, scale: Number.NaN };
		if (rp.border && fills.length) {
			const all = fills.reduce((b, x) => [Math.min(b[0], x.bb[0]), Math.min(b[1], x.bb[1]), Math.max(b[2], x.bb[2]), Math.max(b[3], x.bb[3])], [Infinity, Infinity, -Infinity, -Infinity]);
			const tol = 25;
			const fits = (k: number): boolean => all[0] * k >= rp.border![0] - tol && all[1] * k >= rp.border![1] - tol && all[2] * k <= rp.border![2] + tol && all[3] * k <= rp.border![3] + tol;
			const f1 = fits(1);
			const f10 = fits(10);
			if (f1 !== f10) rp.scale = f10 ? 10 : 1;
		}
		rawPours.push(rp);
	}
	const votes10 = rawPours.filter((p) => p.scale === 10).length;
	const votes1 = rawPours.filter((p) => p.scale === 1).length;
	let fallbackScale = votes1 > votes10 ? 1 : 10;
	if (votes1 + votes10 === 0 && rawPours.some((p) => p.fills.length)) {
		// 边框判不出（例如铺铜靠近原点时两种单位都落在边框内）：比较全部填充结果与走线/过孔/焊盘包围盒的重合度
		let pb: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
		for (const t of tracks) pb = ringBBox([t.x1, t.y1, t.x2, t.y2], pb);
		for (const v of vias) pb = ringBBox([v.x, v.y], pb);
		for (const p of pads) pb = ringBBox([p.x, p.y], pb);
		const fb = rawPours.flatMap((p) => p.fills).reduce((b, x) => [Math.min(b[0], x.bb[0]), Math.min(b[1], x.bb[1]), Math.max(b[2], x.bb[2]), Math.max(b[3], x.bb[3])], [Infinity, Infinity, -Infinity, -Infinity]);
		const iou = (k: number): number => {
			const a = fb.map((v) => v * k * MIL);
			const iw = Math.min(a[2], pb[2]) - Math.max(a[0], pb[0]);
			const ih = Math.min(a[3], pb[3]) - Math.max(a[1], pb[1]);
			if (!(iw > 0 && ih > 0)) return 0;
			const uw = Math.max(a[2], pb[2]) - Math.min(a[0], pb[0]);
			const uh = Math.max(a[3], pb[3]) - Math.min(a[1], pb[1]);
			return (iw * ih) / (uw * uh);
		};
		const s1 = iou(1);
		const s10 = iou(10);
		fallbackScale = s1 > s10 ? 1 : 10;
		if (s1 === 0 && s10 === 0) warnings.push('无法判定铺铜填充结果的坐标单位，按 10 mil 处理');
	}
	if (votes1 && votes10) warnings.push(`铺铜填充结果的坐标单位判定不一致（${votes10} 块为 10 mil，${votes1} 块为 mil）`);
	for (const rp of rawPours) {
		const k = Number.isNaN(rp.scale) ? fallbackScale : rp.scale;
		const regions: Region[] = [];
		let stroke = 0;
		for (const f of rp.fills) {
			const rings = parseComplexPolygon(f.src, { maxSeg: SEG.maxSeg / k });
			if (!rings.length || !f.fill) continue;
			regions.push({ outer: rings[0].map((v) => v * k * MIL), holes: rings.slice(1).map((h) => h.map((v) => v * k * MIL)) });
			stroke = Math.max(stroke, f.lineWidth * k);
		}
		if (regions.length) areas.push({ id: rp.id, net: rp.net, layer: rp.layer, regions, kind: 'pour', strokeWidth: stroke * MIL });
		else warnings.push(`铺铜"${rp.name}"没有填充结果（请先重建铺铜）`);
	}
	for (const fill of (await attempt(() => eda.pcb_PrimitiveFill.getAll())) ?? []) {
		const layer = Number(fill.getState_Layer());
		if (!copperIds.has(layer)) continue;
		const r = regionFromRings(parseComplexPolygon(safe(() => fill.getState_ComplexPolygon().getSource() as unknown, null), SEG));
		if (!r) continue;
		const mode = safe(() => fill.getState_FillMode() as unknown, undefined);
		const plane = mode === FILL_INNER_PLANE || String(mode).toUpperCase().includes('INNER');
		areas.push({ id: fill.getState_PrimitiveId(), net: safe(() => fill.getState_Net(), '') ?? '', layer, regions: [r], kind: plane ? 'plane' : 'fill', strokeWidth: (Number(safe(() => fill.getState_LineWidth(), 0)) || 0) * MIL });
	}

	progress?.('读取板框…');
	const rings = [...outlineRings, ...chainToRings(outlinePolys, 1)];
	const outline: Region[] = ringsToRegions(rings.map(toMm));
	if (!outline.length) {
		let bb: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
		for (const t of tracks) bb = ringBBox([t.x1, t.y1, t.x2, t.y2], bb);
		for (const a of areas) for (const r of a.regions) bb = ringBBox(r.outer, bb);
		for (const p of pads) bb = ringBBox([p.x, p.y], bb);
		if (Number.isFinite(bb[0])) {
			outline.push({ outer: [bb[0] - 1, bb[1] - 1, bb[2] + 1, bb[1] - 1, bb[2] + 1, bb[3] + 1, bb[0] - 1, bb[3] + 1], holes: [] });
			warnings.push('未识别到闭合板框，用图元包围盒代替');
		}
	}

	// 内电层没有读到任何区域图元时：按"整层一个网络"处理（网络取该板过孔最多的地网络）
	for (const c of stackup.copper) {
		if (c.kind !== 'plane' || areas.some((a) => a.layer === c.id) || !outline.length) continue;
		const count = new Map<string, number>();
		for (const v of vias) count.set(v.net, (count.get(v.net) ?? 0) + (/gnd|vss|地/i.test(v.net) ? 3 : 1));
		const net = [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
		areas.push({ id: `plane-${c.id}`, net, layer: c.id, regions: outline.map((r) => ({ outer: r.outer, holes: r.holes })), kind: 'plane' });
		warnings.push(`内电层 ${c.name} 未读到区域图元，按整层 ${net || '同一网络'} 处理`);
	}

	const info = await attempt(() => eda.dmt_Pcb.getCurrentPcbInfo());
	const board: BoardModel = {
		name: info?.name ?? 'PCB',
		source: 'easyeda',
		outline,
		stackup,
		tracks,
		vias,
		pads: pads.filter((p) => p.layer === LAYER_MULTI || copperIds.has(p.layer)),
		areas,
		components,
		planeClearance: 0.25,
	};
	progress?.(`读取完成：走线 ${tracks.length}、过孔 ${vias.length}、焊盘 ${pads.length}、铜皮 ${areas.length}`);
	return { board, warnings, ms: Date.now() - t0 };
}

/** 多边形源数组的粗略包围盒（只看数字坐标，不展开圆弧），用于判定坐标单位 */
function sourceBBox(src: unknown): number[] | null {
	if (!Array.isArray(src) || !src.length) return null;
	const rings = (Array.isArray(src[0]) ? src : [src]) as Array<Array<string | number>>;
	const bb = [Infinity, Infinity, -Infinity, -Infinity];
	const add = (x: number, y: number): void => {
		if (!Number.isFinite(x) || !Number.isFinite(y)) return;
		bb[0] = Math.min(bb[0], x);
		bb[1] = Math.min(bb[1], y);
		bb[2] = Math.max(bb[2], x);
		bb[3] = Math.max(bb[3], y);
	};
	for (const r of rings) {
		for (let i = 0; i < r.length;) {
			const t = r[i];
			if (typeof t === 'string') {
				const u = t.toUpperCase();
				if (u === 'R') {
					const x = Number(r[i + 1]);
					const y = Number(r[i + 2]);
					add(x, y);
					add(x + Number(r[i + 3]), y - Number(r[i + 4]));
					break;
				}
				if (u === 'CIRCLE') {
					const rad = Number(r[i + 3]);
					add(Number(r[i + 1]) - rad, Number(r[i + 2]) - rad);
					add(Number(r[i + 1]) + rad, Number(r[i + 2]) + rad);
					break;
				}
				i += u === 'ARC' || u === 'CARC' ? 2 : 1;
				continue;
			}
			add(Number(t), Number(r[i + 1]));
			i += 2;
		}
	}
	return Number.isFinite(bb[0]) ? bb : null;
}

/** 当前选中图元里的网络与走线 ID */
export async function readSelection(): Promise<{ net?: string; trackIds: string[] }> {
	const prims = (await attempt(() => eda.pcb_SelectControl.getAllSelectedPrimitives())) ?? [];
	const trackIds: string[] = [];
	let net: string | undefined;
	for (const p of prims) {
		const n = safe(() => (p as unknown as { getState_Net?: () => string | undefined }).getState_Net?.(), undefined);
		if (n && !net) net = n;
		const type = String(safe(() => p.getState_PrimitiveType() as unknown, '')).toUpperCase();
		if (type === 'LINE' || type === 'ARC' || type === 'POLYLINE') trackIds.push(safe(() => p.getState_PrimitiveId(), ''));
	}
	return { net, trackIds: trackIds.filter(Boolean) };
}

/** 画布定位到 (x,y) mm 附近，并可选中指定图元 */
export async function locate(x: number, y: number, radiusMm = 3, primitiveId?: string): Promise<void> {
	const r = radiusMm / MIL;
	const X = x / MIL;
	const Y = y / MIL;
	await attempt(() => eda.pcb_Document.navigateToRegion(X - r, X + r, Y + r, Y - r));
	if (primitiveId) await attempt(() => eda.pcb_SelectControl.doSelectPrimitives(primitiveId));
}

export async function highlightNet(net: string): Promise<void> {
	await attempt(() => eda.pcb_Net.unhighlightAllNets());
	await attempt(() => eda.pcb_Net.highlightNet(net));
}
