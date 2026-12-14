/**
 * 模拟宿主：把板模型包装成与嘉立创EDA 扩展 API 同形的 `eda` 对象（单位 mil、getState_* 访问器、多边形源数组）。
 * 只用于自动化测试与开发调试（构建时以 --mock 开启），不进入发布包。
 */
import type { BoardModel, Pad, Region } from '../../../core/src/board.ts';

const MIL = 0.0254;
const mil = (v: number): number => v / MIL;

type Obj = Record<string, unknown>;

function prim(type: string, id: string, state: Obj): Obj {
	const o: Obj = { getState_PrimitiveType: () => type, getState_PrimitiveId: () => id };
	for (const [k, v] of Object.entries(state)) o[`getState_${k}`] = () => v;
	return o;
}

/** 闭合 L 模式多边形源数组；unit 为每单位多少 mil（真机上铺铜填充结果是 10 mil 单位） */
function ringSource(ring: number[], ox = 0, oy = 0, unit = 1): Array<string | number> {
	const pts = ring.map((v, k) => mil(v - (k % 2 ? oy : ox)) / unit);
	return [pts[0], pts[1], 'L', ...pts.slice(2), pts[0], pts[1]];
}

const complex = (r: Region, unit = 1): Obj => ({ getSource: () => [ringSource(r.outer, 0, 0, unit), ...r.holes.map((h) => ringSource(h, 0, 0, unit))] });

function pourBorder(regions: Region[]): Array<string | number> {
	let bb = [Infinity, Infinity, -Infinity, -Infinity];
	for (const r of regions) for (let k = 0; k < r.outer.length; k += 2) bb = [Math.min(bb[0], r.outer[k]), Math.min(bb[1], r.outer[k + 1]), Math.max(bb[2], r.outer[k]), Math.max(bb[3], r.outer[k + 1])];
	return ['R', mil(bb[0] - 0.5), mil(bb[3] + 0.5), mil(bb[2] - bb[0] + 1), mil(bb[3] - bb[1] + 1), 0, 0];
}

export interface MockHost {
	eda: Obj;
	/** 模拟用户在画布上选中某个网络的走线 */
	select: (net: string) => void;
	/** 记录到的画布定位调用 */
	navigations: Array<[number, number, number, number]>;
	created: Obj[];
	/** 写回接口的调用记录（命令组的开、提交、回滚） */
	groups: string[];
	/** 让下一次放置元件失败（测回滚） */
	failNextPlace: () => void;
}

export function makeMockEda(board: BoardModel): MockHost {
	const topics = new Map<string, Array<(m: unknown) => void>>();
	const storage = new Map<string, unknown>();
	const navigations: MockHost['navigations'] = [];
	const created: Obj[] = [];
	const groups: string[] = [];
	let failPlace = false;
	let mark = -1;
	let selectedNet = '';

	const baseLines = board.tracks.map((t) => prim('Line', t.id, { Net: t.net, Layer: t.layer, StartX: mil(t.x1), StartY: mil(t.y1), EndX: mil(t.x2), EndY: mil(t.y2), LineWidth: mil(t.width) }));
	const lines = baseLines;
	const allLines = (): Obj[] => [...lines, ...created.filter((c) => (c.getState_PrimitiveType as () => string)() === 'Line')];
	// 板框：外框拆成独立线段（检验"线段成环"），板内开槽用闭合折线
	const outlinePolylines: Obj[] = [];
	board.outline.forEach((r, i) => {
		const n = r.outer.length;
		for (let a = 0, b = n - 2, k = 0; a < n; b = a, a += 2, k++) {
			lines.push(prim('Line', `outline${i}_${k}`, { Net: '', Layer: 11, StartX: mil(r.outer[b]), StartY: mil(r.outer[b + 1]), EndX: mil(r.outer[a]), EndY: mil(r.outer[a + 1]), LineWidth: 10 }));
		}
		r.holes.forEach((h, k) => outlinePolylines.push(prim('Polyline', `cutout${i}_${k}`, { Net: '', Layer: 11, LineWidth: 10, Polygon: { getSource: () => ringSource(h) } })));
	});
	const vias = (): Obj[] => [
		...board.vias.map((v) => prim('Via', v.id, { Net: v.net, X: mil(v.x), Y: mil(v.y), Diameter: mil(v.diameter), HoleDiameter: mil(v.drill) })),
		...created.filter((c) => (c.getState_PrimitiveType as () => string)() === 'Via'),
	];
	const padPrim = (p: Pad): Obj =>
		prim('ComponentPad', p.id, {
			Net: p.net,
			Layer: p.layer,
			X: mil(p.x),
			Y: mil(p.y),
			Rotation: 0,
			Pad: ['POLYGON', ringSource(p.shape, p.x, p.y)],
			Hole: p.drill ? ['ROUND', mil(p.drill)] : null,
			PadNumber: p.number ?? '',
		});
	const padById = new Map(board.pads.map((p) => [p.id, p]));
	const comps = board.components.map((c) => prim('Component', c.id, { Designator: c.designator, Layer: c.layer, X: mil(c.x), Y: mil(c.y) }));
	/** 写回放的元件：0402 封装，两个焊盘沿旋转方向相距 0.96 mm，网络可改 */
	const placedPins = new Map<string, Obj[]>();
	const placeComponent = (layer: number, x: number, y: number, rot: number): Obj => {
		const n = created.filter((c) => (c.getState_PrimitiveType as () => string)() === 'Component').length + 1;
		const id = `newcomp${n}`;
		const comp = prim('Component', id, { Designator: `C${900 + n}`, Layer: layer, X: x, Y: y });
		const th = (rot * Math.PI) / 180;
		const pins = [-1, 1].map((sgn, k) => {
			let net = '';
			const px = x + sgn * mil(0.48) * Math.cos(th);
			const py = y + sgn * mil(0.48) * Math.sin(th);
			const pin: Obj = {
				...prim('ComponentPad', `${id}_p${k + 1}`, { Layer: layer, X: px, Y: py, Rotation: rot, Pad: ['RECT', mil(0.56), mil(0.62), 0], Hole: null, PadNumber: String(k + 1) }),
				getState_Net: () => net,
			};
			pin.toAsync = () => ({ setState_Net: (v?: string) => { net = v ?? ''; }, done: async () => true });
			return pin;
		});
		placedPins.set(id, pins);
		comp.getAllPins = async () => pins;
		created.push(comp);
		return comp;
	};
	const freePads = board.pads.filter((p) => !p.componentId).map(padPrim);
	const pours = board.areas.filter((a) => a.kind === 'pour').map((a) => ({
		// 边框（mil）：比填充结果外扩 0.5 mm 的矩形；填充结果按真机行为用 10 mil 单位
		...prim('Pour', a.id, { Net: a.net, Layer: a.layer, PourName: a.id, LineWidth: 0.2, ComplexPolygon: { getSource: () => pourBorder(a.regions) } }),
		getCopperRegion: async () => ({ getState_PourFills: () => a.regions.map((r, i) => ({ id: `${a.id}_${i}`, fill: true, lineWidth: 0, path: complex(r, 10) })) }),
	}));
	const fills = board.areas.filter((a) => a.kind !== 'pour').flatMap((a) => a.regions.map((r, i) => prim('Fill', `${a.id}_${i}`, { Net: a.net, Layer: a.layer, FillMode: a.kind === 'plane' ? 2 : 0, LineWidth: 0, ComplexPolygon: complex(r) })));

	const stackLayers: Obj[] = [];
	board.stackup.copper.forEach((c, i) => {
		stackLayers.push({ layerId: c.id, layerName: c.name, layerType: c.kind === 'plane' ? 'PLANE' : 'SIGNAL', kind: 'copper', material: 'COPPER', thickness: mil(c.thickness), permittivity: 0, lossTangent: 0, isKeepIsland: false, zIndex: 2 * i });
		const d = board.stackup.dielectrics[i];
		if (d) stackLayers.push({ layerId: 50 + i, layerName: d.name, layerType: 'SUBSTRATE', kind: 'dielectric', material: d.material ?? d.name, thickness: mil(d.thickness), permittivity: d.dk, lossTangent: d.df ?? 0.02, isKeepIsland: false, zIndex: 2 * i + 1 });
	});

	const publish = (topic: string, m: unknown): void => {
		for (const fn of topics.get(topic) ?? []) fn(m);
	};
	const eda: Obj = {
		pcb_Layer: {
			getAllLayers: async () => board.stackup.copper.map((c) => ({ id: c.id, name: c.name, type: c.kind === 'plane' ? 'PLANE' : 'SIGNAL', layerStatus: 1 })),
			getStackup: async () => ({ layers: stackLayers, totalThickness: mil(board.stackup.totalThickness), unit: 'mil' }),
		},
		pcb_PrimitiveLine: {
			getAll: async () => allLines(),
			create: async (net: string, layer: number, x1: number, y1: number, x2: number, y2: number, w = 10) => {
				const l = prim('Line', `newline${created.length + 1}`, { Net: net, Layer: layer, StartX: x1, StartY: y1, EndX: x2, EndY: y2, LineWidth: w });
				created.push(l);
				return l;
			},
		},
		pcb_PrimitiveArc: { getAll: async () => [] },
		pcb_PrimitivePolyline: { getAll: async () => outlinePolylines },
		pcb_PrimitiveVia: {
			getAll: async () => vias(),
			create: async (net: string, x: number, y: number, hole: number, dia: number) => {
				const v = prim('Via', `newvia${created.length + 1}`, { Net: net, X: x, Y: y, Diameter: dia, HoleDiameter: hole });
				created.push(v);
				publish('returnscope/change', { type: 'add' });
				return v;
			},
		},
		pcb_PrimitiveComponent: {
			getAll: async () => [...comps, ...created.filter((c) => (c.getState_PrimitiveType as () => string)() === 'Component')],
			getAllPinsByPrimitiveId: async (id: string) => placedPins.get(id) ?? board.components.find((c) => c.id === id)?.padIds.map((pid) => padPrim(padById.get(pid)!)) ?? [],
			create: async (device: { uuid: string }, layer: number, x: number, y: number, rot = 0) => {
				if (failPlace) {
					failPlace = false;
					return undefined;
				}
				return device?.uuid ? placeComponent(layer, x, y, rot) : undefined;
			},
		},
		lib_LibrariesList: { getSystemLibraryUuid: async () => 'mock-system-lib' },
		lib_Device: { searchByProperties: async (q: { supplierId?: string }) => (q.supplierId === 'C1525' ? [{ uuid: 'mock-c1525', name: '100nF 0402' }] : []) },
		pcb_PrimitivePad: { getAll: async () => freePads },
		pcb_PrimitivePour: { getAll: async () => pours },
		pcb_PrimitiveFill: { getAll: async () => fills },
		pcb_SelectControl: {
			getAllSelectedPrimitives: async () => baseLines.filter((l) => selectedNet && (l.getState_Net as () => string)() === selectedNet),
			doSelectPrimitives: async () => true,
		},
		pcb_Document: {
			navigateToRegion: async (l: number, r: number, t: number, b: number) => {
				navigations.push([l, r, t, b]);
				return true;
			},
			beginCommandGroup: async (name?: string) => {
				groups.push(`begin:${name ?? ''}`);
				mark = created.length;
				return { groupId: `g${groups.length}` };
			},
			commitCommandGroup: async (id: string) => {
				groups.push(`commit:${id}`);
				mark = -1;
				publish('returnscope/change', { type: 'add' });
				return true;
			},
			rollbackCommandGroup: async (id: string) => {
				groups.push(`rollback:${id}`);
				if (mark >= 0) created.splice(mark);
				mark = -1;
				return true;
			},
		},
		pcb_Net: { highlightNet: async () => true, unhighlightAllNets: async () => true },
		dmt_Pcb: { getCurrentPcbInfo: async () => ({ name: board.name ?? 'PCB', uuid: 'mock' }) },
		sys_MessageBus: {
			subscribe: (topic: string, fn: (m: unknown) => void) => {
				topics.set(topic, [...(topics.get(topic) ?? []), fn]);
				return {};
			},
			publish,
		},
		sys_Storage: {
			getExtensionUserConfig: async (k: string) => storage.get(k),
			setExtensionUserConfig: async (k: string, v: unknown) => {
				storage.set(k, v);
				return true;
			},
		},
	};
	return {
		eda,
		select: (net) => {
			selectedNet = net;
			publish('returnscope/select', [{ primitiveId: 'x', primitiveType: 'Line', net }]);
		},
		navigations,
		created,
		groups,
		failNextPlace: () => {
			failPlace = true;
		},
	};
}
