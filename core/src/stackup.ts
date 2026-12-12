/**
 * 叠层：由 EDA/文件给出的层序与厚度计算各铜层中心高度；内置少量嘉立创常用层叠作兜底。
 * 优先使用 pcb_Layer.getStackup() 或 .epcb2 的 LAYER_PHYS 记录；预设仅在读取失败时使用。
 */
import type { CopperKind, Dielectric, Stackup } from './board.ts';

export interface StackItem {
	kind: 'copper' | 'dielectric';
	/** 铜层的图层 ID */
	layerId?: number;
	name: string;
	/** mm */
	thickness: number;
	dk?: number;
	df?: number;
	material?: string;
	copperKind?: CopperKind;
}

/** 由从顶到底的叠层条目构建 Stackup（铜层 z 取层中心，顶层上表面为 0） */
export function buildStackup(items: StackItem[], source: Stackup['source'], name?: string): Stackup {
	const copper: Stackup['copper'] = [];
	const dielectrics: Dielectric[] = [];
	let z = 0;
	let pending: Dielectric | null = null;
	for (const it of items) {
		if (it.kind === 'copper') {
			if (copper.length && pending) dielectrics.push(pending);
			else if (copper.length) dielectrics.push({ name: '介质', thickness: 0, dk: 4.4 });
			pending = null;
			copper.push({
				id: it.layerId ?? copper.length + 1,
				name: it.name,
				kind: it.copperKind ?? 'signal',
				z: -(z + it.thickness / 2),
				thickness: it.thickness,
			});
			z += it.thickness;
		}
		else {
			if (copper.length === 0) {
				z += it.thickness; // 阻焊等顶层之上的介质
				continue;
			}
			// 相邻两铜层间可能有多层介质（芯板 + 半固化片），合并为等效介质（按厚度加权 Dk）
			if (pending) {
				const t: number = pending.thickness + it.thickness;
				pending = { name: `${pending.name}+${it.name}`, thickness: t, dk: (pending.dk * pending.thickness + (it.dk ?? 4.4) * it.thickness) / t, material: pending.material };
			}
			else pending = { name: it.name, thickness: it.thickness, dk: it.dk ?? 4.4, df: it.df, material: it.material };
			z += it.thickness;
		}
	}
	return { name, source, copper, dielectrics, totalThickness: z };
}

/** 两铜层中心间距（mm） */
export function layerGap(s: Stackup, idA: number, idB: number): number {
	const a = s.copper.find((c) => c.id === idA);
	const b = s.copper.find((c) => c.id === idB);
	if (!a || !b) return NaN;
	return Math.abs(a.z - b.z);
}

/** 嘉立创常用层叠（近似值，铜厚为成品铜厚；以 EDA 中的叠层为准） */
export const JLC_PRESETS: Record<string, StackItem[]> = {
	'JLC04161H-7628': [
		{ kind: 'copper', layerId: 1, name: 'L1 顶层', thickness: 0.035 },
		{ kind: 'dielectric', name: '7628 半固化片', thickness: 0.2104, dk: 4.4 },
		{ kind: 'copper', layerId: 15, name: 'L2 内层1', thickness: 0.0152 },
		{ kind: 'dielectric', name: '芯板', thickness: 1.065, dk: 4.6 },
		{ kind: 'copper', layerId: 16, name: 'L3 内层2', thickness: 0.0152 },
		{ kind: 'dielectric', name: '7628 半固化片', thickness: 0.2104, dk: 4.4 },
		{ kind: 'copper', layerId: 2, name: 'L4 底层', thickness: 0.035 },
	],
	'JLC04161H-3313': [
		{ kind: 'copper', layerId: 1, name: 'L1 顶层', thickness: 0.035 },
		{ kind: 'dielectric', name: '3313 半固化片', thickness: 0.0994, dk: 4.1 },
		{ kind: 'copper', layerId: 15, name: 'L2 内层1', thickness: 0.0152 },
		{ kind: 'dielectric', name: '芯板', thickness: 1.265, dk: 4.6 },
		{ kind: 'copper', layerId: 16, name: 'L3 内层2', thickness: 0.0152 },
		{ kind: 'dielectric', name: '3313 半固化片', thickness: 0.0994, dk: 4.1 },
		{ kind: 'copper', layerId: 2, name: 'L4 底层', thickness: 0.035 },
	],
	'2层 1.6mm FR4': [
		{ kind: 'copper', layerId: 1, name: 'L1 顶层', thickness: 0.035 },
		{ kind: 'dielectric', name: 'FR4 芯板', thickness: 1.53, dk: 4.5 },
		{ kind: 'copper', layerId: 2, name: 'L2 底层', thickness: 0.035 },
	],
};

export function presetStackup(name: string): Stackup {
	const items = JLC_PRESETS[name];
	if (!items) throw new Error(`未知层叠预设：${name}`);
	return buildStackup(items, 'preset', name);
}

/** 图层名统一成中文（编辑器在英文界面下给的是 Top Layer / Inner1 / Bottom Layer） */
export function layerLabel(name: string): string {
	const n = name.trim();
	if (/^top(\s*layer)?$/i.test(n)) return '顶层';
	if (/^bottom(\s*layer)?$/i.test(n)) return '底层';
	const m = /^inner\s*(?:layer\s*)?(\d+)$/i.exec(n);
	return m ? `内层${m[1]}` : n;
}
