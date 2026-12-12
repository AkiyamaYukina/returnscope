/**
 * 嘉立创EDA 专业版工程（.epro2 解压后的 .epru 日志）→ 板模型，不依赖编辑器，命令行工具、GitHub Action、MCP 服务用。
 *
 * 日志格式（V3）：每行"头||内容|"，头里有 type / id / ticket；遇到 DOCHEAD 开始一个新文档（PCB、FOOTPRINT 等）。
 * 同一文档里同一 type+id 出现多次时以 ticket 大者为准，内容为空视为删除。
 *
 * 与格式文档不同、以真实工程为准的地方（泰山派 1F 工程实测）：
 *  - PCB 与封装里的图元坐标、线宽单位是 mil（文档写的是 0.01 inch）；铺铜填充结果 POURED 是 10 mil，逐块按"必须落在铺铜边框内"判定
 *  - 元件实例字段是 x / y / angle / layerId；封装、位号在 ATTR 里（parentId = 元件 ID，key = Footprint / Designator）
 *  - 焊盘的网络在 PAD_NET 里，id 是 JSON 数组字符串 ["PAD_NET", 元件 ID, 焊盘号, 封装内焊盘 ID]
 *  - POURED 的 id 是 ["POURED", 铺铜 ID]，内容是 pourFill 数组
 * 元件焊盘的绝对位置要自己从封装变换过来，见 placePoint：
 *  - 封装文档自己有画布原点（CANVAS.originX/Y），焊盘相对元件锚点的位置 = 焊盘坐标 − 封装原点
 *  - 顶层元件：按 angle 逆时针旋转再平移；底层元件：先把封装坐标的 y 取反（绕 X 轴镜像）再旋转、平移
 *  以上约定用"焊盘中心是否落在同网络走线端点上"逐个元件验证过（RK3566 的 559 个焊盘对上 558 个，底层 153 球 eMMC 全部对上）。
 */
import type { BoardModel, Component, CopperArea, Pad, Region, Ring, Track, Via } from './board.ts';
import { LAYER_MULTI, LAYER_OUTLINE, MIL } from './board.ts';
import { appendArc, chainToRings, parseComplexPolygon, parsePolygonSource, padShapeRing, ringBBox, ringsToRegions } from './geom.ts';
import { buildStackup, layerLabel, presetStackup, type StackItem } from './stackup.ts';

/** 圆弧离散最大弦长（mil），与插件读板一致 */
const SEG = { maxSeg: 4 };

type Body = Record<string, unknown>;

export interface LogRecord {
	type: string;
	id: string;
	ticket: number;
	body: Body;
}

export interface LogDoc {
	docType: string;
	uuid: string;
	records: LogRecord[];
}

/** 解析工程日志：按文档分组，去掉被覆盖与删除的记录 */
export function parseProjectLog(text: string): LogDoc[] {
	const docs: LogDoc[] = [];
	let cur: { docType: string; uuid: string; map: Map<string, LogRecord> } | null = null;
	const flush = (): void => {
		if (cur) docs.push({ docType: cur.docType, uuid: cur.uuid, records: [...cur.map.values()].filter((r) => r.body) });
	};
	for (const raw of text.split('\n')) {
		const line = raw.trim();
		if (!line) continue;
		const sep = line.indexOf('||');
		if (sep < 0) continue;
		let head: { type?: string; id?: unknown; ticket?: number };
		let body: Body | null;
		try {
			head = JSON.parse(line.slice(0, sep));
			const b = line.slice(sep + 2).replace(/\|$/, '').trim();
			body = b ? (JSON.parse(b) as Body) : null;
		}
		catch {
			continue;
		}
		const type = String(head.type ?? '');
		if (type === 'DOCHEAD') {
			flush();
			cur = { docType: String(body?.docType ?? ''), uuid: String(body?.uuid ?? ''), map: new Map() };
			continue;
		}
		if (!cur) continue;
		const id = typeof head.id === 'string' ? head.id : JSON.stringify(head.id ?? '');
		const key = `${type}\u0000${id}`;
		const ticket = Number(head.ticket) || 0;
		const prev = cur.map.get(key);
		if (prev && prev.ticket > ticket) continue;
		cur.map.set(key, { type, id, ticket, body: body && Object.keys(body).length ? body : (null as unknown as Body) });
	}
	flush();
	return docs;
}

const num = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
const str = (v: unknown): string => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v));
const toMm = (r: number[]): number[] => r.map((v) => v * MIL);

/** 元件放置：封装坐标先减去封装原点；底层元件再把 y 取反（绕 X 轴镜像）；然后按角度旋转（逆时针为正）、平移到元件位置 */
export interface Placement {
	x: number;
	y: number;
	angle: number;
	bottom: boolean;
	/** 封装画布原点 */
	ox?: number;
	oy?: number;
}

export function placePoint(p: Placement, px: number, py: number): [number, number] {
	const lx = px - (p.ox ?? 0);
	const ly = (py - (p.oy ?? 0)) * (p.bottom ? -1 : 1);
	const a = (p.angle * Math.PI) / 180;
	const c = Math.cos(a);
	const s = Math.sin(a);
	return [p.x + lx * c - ly * s, p.y + lx * s + ly * c];
}

/** 封装里的一个点列（mil，扁平数组）放到板上 */
function placeRing(p: Placement, ring: number[]): number[] {
	const out: number[] = [];
	for (let k = 0; k + 1 < ring.length; k += 2) out.push(...placePoint(p, ring[k], ring[k + 1]));
	return out;
}

/** 焊盘外形（mil，焊盘中心为原点、未旋转）：ELLIPSE / RECT / OVAL / POLYGON 等，与插件读到的焊盘外形同一套算法 */
function padRingLocal(def: unknown): number[] {
	const d = (def ?? {}) as Body;
	const t = str(d.padType).toUpperCase();
	if (t === 'POLYGON' || t === 'POLY') return padShapeRing(['POLYGON', d.path], 0, 0, 0, SEG);
	if (t === 'RECT') return padShapeRing(['RECT', num(d.width), num(d.height), num(d.radius)], 0, 0, 0, SEG);
	if (t === 'OVAL' || t === 'OBLONG') return padShapeRing(['OVAL', num(d.width), num(d.height)], 0, 0, 0, SEG);
	if (t === 'NGON' || t === 'REGULAR_POLYGON') return padShapeRing(['NGON', num(d.diameter ?? d.width), num(d.sides ?? d.number ?? 6)], 0, 0, 0, SEG);
	return padShapeRing(['ELLIPSE', num(d.width), num(d.height ?? d.width)], 0, 0, 0, SEG);
}

function rotate(ring: number[], deg: number): number[] {
	if (!deg) return ring;
	const a = (deg * Math.PI) / 180;
	const c = Math.cos(a);
	const s = Math.sin(a);
	const out: number[] = [];
	for (let k = 0; k + 1 < ring.length; k += 2) out.push(ring[k] * c - ring[k + 1] * s, ring[k] * s + ring[k + 1] * c);
	return out;
}

/** 多边形源数组的粗略包围盒（只看数字坐标），用于判定铺铜填充结果的单位 */
function sourceBBox(src: unknown): number[] | null {
	const bb = [Infinity, Infinity, -Infinity, -Infinity];
	const walk = (v: unknown): void => {
		if (!Array.isArray(v)) return;
		if (v.length && Array.isArray(v[0])) {
			for (const r of v) walk(r);
			return;
		}
		const nums = v.filter((x) => typeof x === 'number') as number[];
		for (let k = 0; k + 1 < nums.length; k += 2) {
			bb[0] = Math.min(bb[0], nums[k]);
			bb[1] = Math.min(bb[1], nums[k + 1]);
			bb[2] = Math.max(bb[2], nums[k]);
			bb[3] = Math.max(bb[3], nums[k + 1]);
		}
	};
	walk(src);
	return Number.isFinite(bb[0]) ? bb : null;
}

export interface ProjectBoard {
	board: BoardModel;
	warnings: string[];
	/** 工程里的全部 PCB（uuid、名称） */
	pcbs: Array<{ uuid: string; name: string }>;
	/** 画布原点（mil）：编辑器里显示的坐标 = 数据坐标 − 原点 */
	origin: { x: number; y: number };
}

/** 从解析好的工程日志里取一块 PCB 转成板模型；pcb 为 uuid 或名称，缺省取第一块 */
export function boardFromProject(docs: LogDoc[], pcb?: string): ProjectBoard {
	const warnings: string[] = [];
	const meta = (d: LogDoc): Body => d.records.find((r) => r.type === 'META')?.body ?? {};
	const pcbDocs = docs.filter((d) => d.docType === 'PCB');
	const pcbs = pcbDocs.map((d) => ({ uuid: d.uuid, name: str(meta(d).title) || d.uuid }));
	if (!pcbDocs.length) throw new Error('工程里没有 PCB 文档');
	const doc = pcb ? pcbDocs.find((d) => d.uuid === pcb || str(meta(d).title) === pcb) : pcbDocs[0];
	if (!doc) throw new Error(`工程里没有名为 ${pcb} 的 PCB（有：${pcbs.map((p) => p.name).join('、')}）`);
	const recs = (type: string): LogRecord[] => doc.records.filter((r) => r.type === type);
	const footprints = new Map(docs.filter((d) => d.docType === 'FOOTPRINT').map((d) => [d.uuid, d]));

	// ---- 叠层 ----
	const layerInfo = new Map<number, Body>();
	for (const r of recs('LAYER')) layerInfo.set(num(JSON.parse(r.id)[1]), r.body);
	const isCopper = (id: number): boolean => {
		const t = str(layerInfo.get(id)?.layerType).toUpperCase();
		return (id === 1 || id === 2 || (id >= 15 && id <= 46)) && (t === 'TOP' || t === 'BOTTOM' || t === 'SIGNAL' || t === 'PLANE') && layerInfo.get(id)?.use !== false;
	};
	const phys = recs('LAYER_PHYS').map((r) => ({ id: num(JSON.parse(r.id)[1]), b: r.body })).sort((a, b) => num(a.b.zIndex) - num(b.b.zIndex));
	const items: StackItem[] = [];
	for (const { id, b } of phys) {
		const t = num(b.thickness) * MIL;
		const type = str(layerInfo.get(id)?.layerType).toUpperCase();
		if (isCopper(id)) items.push({ kind: 'copper', layerId: id, name: layerLabel(str(layerInfo.get(id)?.layerName) || `L${id}`), thickness: t > 0.003 && t < 0.3 ? t : 0.035, copperKind: type === 'PLANE' ? 'plane' : 'signal' });
		else if (type === 'SUBSTRATE' && t > 0) items.push({ kind: 'dielectric', name: str(b.material) || str(layerInfo.get(id)?.layerName) || '介质', thickness: t, dk: num(b.permittivity) > 1 ? num(b.permittivity) : 4.4, df: num(b.lossTangent) || undefined, material: str(b.material) || undefined });
	}
	const copperIds = [...layerInfo.keys()].filter(isCopper);
	let stackup = buildStackup(items, 'file');
	if (stackup.copper.length < 2 || stackup.copper.length !== copperIds.length) {
		stackup = presetStackup(copperIds.length >= 4 ? 'JLC04161H-7628' : '2层 1.6mm FR4');
		const sorted = copperIds.sort((a, b) => (a === 1 ? -1 : b === 1 ? 1 : a === 2 ? 1 : b === 2 ? -1 : a - b));
		if (sorted.length === stackup.copper.length) {
			stackup.copper.forEach((c, i) => {
				c.id = sorted[i];
				c.name = layerLabel(str(layerInfo.get(sorted[i])?.layerName) || c.name);
			});
		}
		warnings.push(`工程里的物理叠层不完整，使用预设层叠 ${stackup.name}（近似值）`);
	}
	const cu = new Set(stackup.copper.map((c) => c.id));

	// ---- 走线、板框 ----
	const tracks: Track[] = [];
	const outlinePolys: number[][] = [];
	const outlineRings: number[][] = [];
	const pushTrack = (id: string, net: string, layer: number, pts: number[], width: number): void => {
		for (let k = 0; k + 3 < pts.length; k += 2) tracks.push({ id, net, layer, x1: pts[k] * MIL, y1: pts[k + 1] * MIL, x2: pts[k + 2] * MIL, y2: pts[k + 3] * MIL, width: width * MIL });
	};
	for (const r of recs('LINE')) {
		const b = r.body;
		const layer = num(b.layerId);
		const seg = [num(b.startX), num(b.startY), num(b.endX), num(b.endY)];
		if (layer === LAYER_OUTLINE) outlinePolys.push(seg);
		else if (cu.has(layer)) pushTrack(r.id, str(b.netName), layer, seg, num(b.width));
	}
	for (const r of [...recs('ARC'), ...recs('CARC')]) {
		const b = r.body;
		const layer = num(b.layerId);
		if (layer !== LAYER_OUTLINE && !cu.has(layer)) continue;
		const pts = [num(b.startX), num(b.startY)];
		appendArc(pts, pts[0], pts[1], num(b.endX), num(b.endY), num(b.angle), SEG);
		if (layer === LAYER_OUTLINE) outlinePolys.push(pts);
		else pushTrack(r.id, str(b.netName), layer, pts, num(b.width));
	}
	for (const r of recs('POLY')) {
		const b = r.body;
		const layer = num(b.layerId);
		if (layer !== LAYER_OUTLINE && !cu.has(layer)) continue;
		const src = (Array.isArray(b.path) ? b.path : []) as Array<string | number>;
		const head = str(src[0]).toUpperCase();
		if (layer === LAYER_OUTLINE) {
			if (head === 'R' || head === 'CIRCLE') outlineRings.push(parsePolygonSource(src, SEG));
			else outlinePolys.push(parsePolygonSource(src, SEG, true));
			continue;
		}
		const pts = parsePolygonSource(src, SEG, true);
		if (head === 'R' || head === 'CIRCLE') pts.push(pts[0], pts[1]);
		pushTrack(r.id, str(b.netName), layer, pts, num(b.width));
	}

	// ---- 过孔 ----
	const vias: Via[] = recs('VIA').map((r) => ({ id: r.id, net: str(r.body.netName), x: num(r.body.centerX) * MIL, y: num(r.body.centerY) * MIL, diameter: num(r.body.viaDiameter) * MIL, drill: num(r.body.holeDiameter) * MIL }));

	// ---- 元件与焊盘 ----
	const attrs = new Map<string, Map<string, string>>();
	for (const r of recs('ATTR')) {
		const pid = str(r.body.parentId);
		if (!pid) continue;
		if (!attrs.has(pid)) attrs.set(pid, new Map());
		attrs.get(pid)!.set(str(r.body.key), str(r.body.value));
	}
	const padNet = new Map<string, string>();
	for (const r of recs('PAD_NET')) {
		try {
			const [, comp, padNum] = JSON.parse(r.id) as [string, string, string, string?];
			padNet.set(`${comp}\u0000${padNum}`, str(r.body.padNet));
		}
		catch { /* 不认识的格式 */ }
	}
	const pads: Pad[] = [];
	const components: Component[] = [];
	let missingFp = 0;
	const padOf = (id: string, net: string, layer: number, x: number, y: number, ring: number[], hole: unknown, comp?: Component, number?: string): Pad => {
		const h = (hole ?? null) as Body | null;
		const drill = h ? Math.min(num(h.width), num(h.height, num(h.width))) * MIL || undefined : undefined;
		return { id, net, layer, x: x * MIL, y: y * MIL, shape: toMm(ring), drill, componentId: comp?.id, designator: comp?.designator, number };
	};
	for (const r of recs('COMPONENT')) {
		const b = r.body;
		const a = attrs.get(r.id);
		const fp = footprints.get(a?.get('Footprint') ?? '');
		const comp: Component = { id: r.id, designator: a?.get('Designator') ?? '', layer: num(b.layerId, 1), x: num(b.x ?? b.positionX) * MIL, y: num(b.y ?? b.positionY) * MIL, padIds: [] };
		components.push(comp);
		if (!fp) {
			missingFp++;
			continue;
		}
		const origin = fp.records.find((x) => x.type === 'CANVAS')?.body ?? {};
		const pl: Placement = { x: num(b.x ?? b.positionX), y: num(b.y ?? b.positionY), angle: num(b.angle), bottom: comp.layer === 2, ox: num(origin.originX), oy: num(origin.originY) };
		const flipLayer = (l: number): number => (pl.bottom && l === 1 ? 2 : pl.bottom && l === 2 ? 1 : l);
		const fpPads: Pad[] = [];
		for (const pr of fp.records) {
			if (pr.type !== 'PAD') continue;
			const pb = pr.body;
			const padNum = str(pb.num);
			// 焊盘外形先在封装坐标里摆好（绕焊盘中心转 padAngle、平移到焊盘中心），再整体做一次元件放置变换
			const fx = num(pb.centerX);
			const fy = num(pb.centerY);
			const fpRing = rotate(padRingLocal(pb.defaultPad), num(pb.padAngle)).map((v, k) => v + (k % 2 === 0 ? fx : fy));
			const [cx, cy] = placePoint(pl, fx, fy);
			const pad = padOf(`${r.id}${pr.id}`, padNet.get(`${r.id}\u0000${padNum}`) ?? str(pb.netName), flipLayer(num(pb.layerId, 1)), cx, cy, placeRing(pl, fpRing), pb.hole, comp, padNum);
			fpPads.push(pad);
			pads.push(pad);
			comp.padIds.push(pad.id);
		}
		// 封装里的过孔（散热过孔等）：网络取它所在焊盘的网络
		for (const vr of fp.records) {
			if (vr.type !== 'VIA') continue;
			const [vx, vy] = placePoint(pl, num(vr.body.centerX), num(vr.body.centerY));
			const host = fpPads.find((p) => Math.hypot(p.x - vx * MIL, p.y - vy * MIL) < 1e-6 || ringContains(p.shape, vx * MIL, vy * MIL));
			vias.push({ id: `${r.id}${vr.id}`, net: str(vr.body.netName) || host?.net || '', x: vx * MIL, y: vy * MIL, diameter: num(vr.body.viaDiameter) * MIL, drill: num(vr.body.holeDiameter) * MIL });
		}
	}
	if (missingFp) warnings.push(`${missingFp} 个元件在工程里找不到封装，忽略其焊盘`);
	for (const r of recs('PAD')) {
		const b = r.body;
		const x = num(b.centerX);
		const y = num(b.centerY);
		const ring = rotate(padRingLocal(b.defaultPad), num(b.padAngle)).map((v, k) => v + (k % 2 === 0 ? x : y));
		pads.push(padOf(r.id, str(b.netName), num(b.layerId, 1), x, y, ring, b.hole, undefined, str(b.num)));
	}

	// ---- 铺铜与填充 ----
	const areas: CopperArea[] = [];
	const fillsOf = new Map<string, Body[]>();
	for (const r of recs('POURED')) {
		let target = str(r.body.targetId);
		try {
			const id = JSON.parse(r.id) as unknown[];
			if (Array.isArray(id) && id[0] === 'POURED') target = str(id[1]);
		}
		catch { /* 普通 id */ }
		const list = Array.isArray(r.body.pourFill) ? (r.body.pourFill as Body[]) : [r.body];
		fillsOf.set(target, [...(fillsOf.get(target) ?? []), ...list]);
	}
	for (const r of recs('POUR')) {
		const b = r.body;
		const layer = num(b.layerId);
		if (!cu.has(layer)) continue;
		const fills = fillsOf.get(r.id) ?? [];
		if (!fills.length) {
			warnings.push(`铺铜"${str(b.name) || r.id}"没有填充结果（请先在编辑器里重建铺铜再保存）`);
			continue;
		}
		// 填充结果的单位：先试 10 mil，落不进铺铜边框再试 mil
		const border = sourceBBox(b.path);
		const all = fills.map((f) => sourceBBox(f.path)).filter(Boolean) as number[][];
		const fb = all.reduce((u, x) => [Math.min(u[0], x[0]), Math.min(u[1], x[1]), Math.max(u[2], x[2]), Math.max(u[3], x[3])], [Infinity, Infinity, -Infinity, -Infinity]);
		const fits = (k: number): boolean => !border || (fb[0] * k >= border[0] - 25 && fb[2] * k <= border[2] + 25 && fb[1] * k >= Math.min(border[1], border[3]) - 25 - Math.abs(border[3] - border[1]) && fb[3] * k <= Math.max(border[1], border[3]) + 25 + Math.abs(border[3] - border[1]));
		const k = fits(10) && !fits(1) ? 10 : fits(1) && !fits(10) ? 1 : 10;
		const regions: Region[] = [];
		let stroke = 0;
		for (const f of fills) {
			if (f.fill === false) continue;
			const rings = parseComplexPolygon(f.path, { maxSeg: SEG.maxSeg / k });
			if (!rings.length) continue;
			regions.push({ outer: rings[0].map((v) => v * k * MIL), holes: rings.slice(1).map((h) => h.map((v) => v * k * MIL)) });
			stroke = Math.max(stroke, num(f.strokeWidth) * k);
		}
		if (regions.length) areas.push({ id: r.id, net: str(b.netName), layer, regions, kind: 'pour', strokeWidth: stroke * MIL });
	}
	for (const r of recs('FILL')) {
		const b = r.body;
		const layer = num(b.layerId);
		if (!cu.has(layer)) continue;
		const rings = parseComplexPolygon(b.path, SEG);
		if (!rings.length) continue;
		const plane = /PLANE|INNER/i.test(str(b.fillStyle)) || num(b.fillStyle) === 2;
		areas.push({ id: r.id, net: str(b.netName), layer, regions: [{ outer: toMm(rings[0]), holes: rings.slice(1).map(toMm) }], kind: plane ? 'plane' : 'fill', strokeWidth: num(b.width) * MIL });
	}

	// ---- 板框 ----
	const outline: Region[] = ringsToRegions([...outlineRings, ...chainToRings(outlinePolys, 1)].map(toMm));
	if (!outline.length) {
		let bb: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
		for (const t of tracks) bb = ringBBox([t.x1, t.y1, t.x2, t.y2], bb);
		for (const a of areas) for (const rg of a.regions) bb = ringBBox(rg.outer, bb);
		if (Number.isFinite(bb[0])) {
			outline.push({ outer: [bb[0] - 1, bb[1] - 1, bb[2] + 1, bb[1] - 1, bb[2] + 1, bb[3] + 1, bb[0] - 1, bb[3] + 1], holes: [] });
			warnings.push('未识别到闭合板框，用图元包围盒代替');
		}
	}
	const canvas = recs('CANVAS')[0]?.body ?? {};
	const board: BoardModel = {
		name: str(meta(doc).title) || 'PCB',
		source: 'epcb2',
		outline,
		stackup,
		tracks,
		vias,
		pads: pads.filter((p) => p.layer === LAYER_MULTI || cu.has(p.layer)),
		areas,
		components,
		planeClearance: 0.25,
	};
	return { board, warnings, pcbs, origin: { x: num(canvas.originX), y: num(canvas.originY) } };
}

function ringContains(ring: Ring, x: number, y: number): boolean {
	let inside = false;
	for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
		const yi = ring[i + 1];
		const yj = ring[j + 1];
		if (yi > y !== yj > y && x < ((ring[j] - ring[i]) * (y - yi)) / (yj - yi) + ring[i]) inside = !inside;
	}
	return inside;
}

/**
 * 板模型 → 工程日志（.epru 文本）：示例工程、往返测试用。焊盘按多边形写进每个元件自己的封装文档，
 * 铺铜填充结果按 10 mil 写（与编辑器一致），其余坐标 mil。
 */
export function boardToProjectLog(board: BoardModel): string {
	const lines: string[] = [];
	let ticket = 0;
	const rec = (type: string, id: unknown, body: Record<string, unknown>): void => {
		lines.push(`${JSON.stringify({ type, ticket: ++ticket, id: typeof id === 'string' ? id : JSON.stringify(id) })}||${JSON.stringify(body)}|`);
	};
	const head = (docType: string, uuid: string): void => {
		lines.push(`${JSON.stringify({ type: 'DOCHEAD', ticket: ++ticket })}||${JSON.stringify({ docType, uuid, client: 'returnscope' })}|`);
	};
	const m = (v: number): number => Math.round((v / MIL) * 1e4) / 1e4;
	const path = (ring: number[], k = 1): Array<number | string> => {
		const p = ring.map((v) => Math.round((v / MIL / k) * 1e4) / 1e4);
		return [p[0], p[1], 'L', ...p.slice(2), p[0], p[1]];
	};
	head('PCB', 'pcb-1');
	rec('META', 'META', { title: board.name ?? 'PCB' });
	rec('CANVAS', 'CANVAS', { originX: 0, originY: 0, unit: 'mm' });
	const cu = board.stackup.copper;
	cu.forEach((c) => rec('LAYER', ['LAYER', c.id], { layerType: c.id === 1 ? 'TOP' : c.id === 2 ? 'BOTTOM' : c.kind === 'plane' ? 'PLANE' : 'SIGNAL', layerName: c.name, use: true }));
	rec('LAYER', ['LAYER', 11], { layerType: 'OUTLINE', layerName: 'Board Outline Layer', use: true });
	rec('LAYER', ['LAYER', 12], { layerType: 'MULTI', layerName: 'Multi-Layer', use: true });
	let z = 0;
	cu.forEach((c, i) => {
		rec('LAYER_PHYS', ['LAYER_PHYS', c.id], { material: 'COPPER', thickness: m(c.thickness), permittivity: 0, lossTangent: 0, zIndex: ++z });
		const d = board.stackup.dielectrics[i];
		if (d && i < cu.length - 1) {
			rec('LAYER', ['LAYER', 101 + i], { layerType: 'SUBSTRATE', layerName: d.name, use: true });
			rec('LAYER_PHYS', ['LAYER_PHYS', 101 + i], { material: d.material ?? d.name, thickness: m(d.thickness), permittivity: d.dk, lossTangent: d.df ?? 0, zIndex: ++z });
		}
	});
	for (const t of board.tracks) rec('LINE', t.id, { netName: t.net, layerId: t.layer, startX: m(t.x1), startY: m(t.y1), endX: m(t.x2), endY: m(t.y2), width: m(t.width) });
	for (const v of board.vias) rec('VIA', v.id, { netName: v.net, centerX: m(v.x), centerY: m(v.y), holeDiameter: m(v.drill), viaDiameter: m(v.diameter) });
	board.outline.forEach((r, i) => {
		rec('POLY', `outline${i}`, { netName: '', layerId: LAYER_OUTLINE, width: 10, path: path(r.outer) });
		r.holes.forEach((h, k) => rec('POLY', `outline${i}h${k}`, { netName: '', layerId: LAYER_OUTLINE, width: 10, path: path(h) }));
	});
	const padsById = new Map(board.pads.map((p) => [p.id, p]));
	const fps: Array<{ uuid: string; comp: Component }> = [];
	for (const c of board.components) {
		const uuid = `fp-${c.id}`;
		fps.push({ uuid, comp: c });
		rec('COMPONENT', c.id, { layerId: c.layer, x: m(c.x), y: m(c.y), angle: 0, attrs: {} });
		rec('ATTR', `${c.id}-fp`, { parentId: c.id, key: 'Footprint', value: uuid });
		rec('ATTR', `${c.id}-des`, { parentId: c.id, key: 'Designator', value: c.designator });
		for (const id of c.padIds) {
			const p = padsById.get(id);
			if (p) rec('PAD_NET', ['PAD_NET', c.id, p.number ?? id, id], { padNet: p.net });
		}
	}
	const padBody = (p: Pad, ox: number, oy: number, bottom: boolean): Record<string, unknown> => {
		const ys = bottom ? -1 : 1;
		const rel: number[] = [];
		for (let k = 0; k + 1 < p.shape.length; k += 2) rel.push(m(p.shape[k] - p.x), m(p.shape[k + 1] - p.y) * ys);
		const layer = bottom && p.layer === 1 ? 2 : bottom && p.layer === 2 ? 1 : p.layer;
		return { netName: '', layerId: layer, num: p.number ?? p.id, centerX: m(p.x - ox), centerY: m(p.y - oy) * ys, padAngle: 0, hole: p.drill ? { holeType: 'ROUND', width: m(p.drill), height: m(p.drill) } : null, defaultPad: { padType: 'POLYGON', path: [rel[0], rel[1], 'L', ...rel.slice(2), rel[0], rel[1]] } };
	};
	for (const p of board.pads) if (!p.componentId) rec('PAD', p.id, { ...padBody(p, 0, 0, false), netName: p.net });
	board.areas.forEach((a) => {
		if (a.kind === 'pour') {
			let bb: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
			for (const r of a.regions) bb = ringBBox(r.outer, bb);
			rec('POUR', a.id, { netName: a.net, layerId: a.layer, width: m(a.strokeWidth ?? 0), name: a.id, order: 0, path: path([bb[0], bb[1], bb[2], bb[1], bb[2], bb[3], bb[0], bb[3]]), pourType: { pourType: 'SOLID' }, keepIsland: true });
			rec('POURED', ['POURED', a.id], { pourFill: a.regions.map((r, k) => ({ id: `${a.id}f${k}`, strokeWidth: m(a.strokeWidth ?? 0) / 10, fill: true, path: [path(r.outer, 10), ...r.holes.map((h) => path(h, 10))] })) });
		}
		else for (const [k, r] of a.regions.entries()) rec('FILL', `${a.id}r${k}`, { netName: a.net, layerId: a.layer, width: m(a.strokeWidth ?? 0), fillStyle: a.kind === 'plane' ? 'INNER_PLANE' : 'SOLID', path: [path(r.outer), ...r.holes.map((h) => path(h))] });
	});
	for (const { uuid, comp } of fps) {
		head('FOOTPRINT', uuid);
		rec('META', 'META', { title: comp.designator });
		rec('CANVAS', 'CANVAS', { originX: 0, originY: 0 });
		for (const id of comp.padIds) {
			const p = padsById.get(id);
			if (p) rec('PAD', id, padBody(p, comp.x, comp.y, comp.layer === 2));
		}
	}
	return `${lines.join('\n')}\n`;
}
