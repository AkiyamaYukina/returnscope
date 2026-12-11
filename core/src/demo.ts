/**
 * 内置示例板（40×30 mm，4 层 JLC04161H-7628：L1 信号 / L2 GND / L3 3V3 / L4 信号）。
 * 同时用作测试夹具和插件里的"回流实验室"教学示例。
 *  - CLK ：L1 走线横跨 L2 GND 上的封闭开槽（跨分割）
 *  - DATA：L1→L4→L1 换层，参考平面 GND↔3V3，第一个换层过孔附近没有去耦电容
 *  - MOSI：L1 走线贴着 L2 铺铜边缘
 *  - GOOD：参考平面完整、端点就近接地的对照走线
 */
import type { BoardModel, Pad, Via, Component, Region, Ring, Track } from './board.ts';
import { LAYER_TOP, LAYER_BOTTOM, LAYER_MULTI } from './board.ts';
import { presetStackup } from './stackup.ts';
import { circleRing, roundRectRing } from './geom.ts';

const L1 = LAYER_TOP;
const L2 = 15;
const L3 = 16;
const L4 = LAYER_BOTTOM;
const seg = { maxSeg: 0.1 };

function rect(x0: number, y0: number, x1: number, y1: number): Ring {
	return [x0, y0, x1, y0, x1, y1, x0, y1];
}

export interface DemoOptions {
	/** 在 DATA 第一个换层过孔旁补一颗 GND–3V3 去耦电容 */
	fixDataDecap?: boolean;
	/** 在 CLK 跨槽处补一颗跨接电容（GND–GND 无意义，这里改为把开槽缩短到走线下方之外） */
	shortenSlot?: boolean;
}

export function demoBoard(opts: DemoOptions = {}): BoardModel {
	const stackup = presetStackup('JLC04161H-7628');
	stackup.copper.find((c) => c.id === L2)!.name = 'L2 GND';
	stackup.copper.find((c) => c.id === L3)!.name = 'L3 3V3';
	const pads: Pad[] = [];
	const vias: Via[] = [];
	const tracks: Track[] = [];
	const components: Component[] = [];
	let id = 0;
	const nid = (p: string): string => `${p}${++id}`;
	const smd = (comp: Component, num: string, net: string, x: number, y: number, w = 1.0, h = 0.6): Pad => {
		const p: Pad = { id: nid('pad'), net, layer: L1, x, y, shape: roundRectRing(x, y, w, h, 0.1, 0, seg), componentId: comp.id, designator: comp.designator, number: num };
		pads.push(p);
		comp.padIds.push(p.id);
		return p;
	};
	const via = (net: string, x: number, y: number): Via => {
		const v: Via = { id: nid('via'), net, x, y, diameter: 0.6, drill: 0.3 };
		vias.push(v);
		return v;
	};
	const trk = (net: string, layer: number, pts: number[], w = 0.25): void => {
		for (let k = 0; k + 3 < pts.length; k += 2) tracks.push({ id: nid('trk'), net, layer, x1: pts[k], y1: pts[k + 1], x2: pts[k + 2], y2: pts[k + 3], width: w });
	};
	const comp = (des: string, x: number, y: number): Component => {
		const c: Component = { id: nid('cmp'), designator: des, layer: L1, x, y, padIds: [] };
		components.push(c);
		return c;
	};

	// 两颗 IC
	const u1 = comp('U1', 5, 15);
	const u2 = comp('U2', 35, 15);
	// 引脚排布与真实 IC 相同：每个信号脚旁都有地脚，地脚就近打孔到 L2
	for (const [u, x, gx] of [[u1, 7, 8.4], [u2, 33, 31.6]] as Array<[Component, number, number]>) {
		const pins: Array<[string, number]> = [['GOOD', 24], ['GND', 22.5], ['CLK', 18], ['GND', 16.5], ['GND', 13.5], ['DATA', 12], ['3V3', 9], ['GND', 5.5], ['MOSI', 4]];
		pins.forEach(([net, y], k) => {
			smd(u, String(k + 1), net, x, y);
			if (net === 'GND' || net === '3V3') {
				via(net, gx, y);
				trk(net, L1, [x, y, gx, y], 0.4);
			}
		});
	}
	// 去耦电容：C1 距 DATA 第二个换层过孔 1.6 mm；C2 距第一个过孔 >5 mm
	const decap = (des: string, x: number, y: number): void => {
		const c = comp(des, x, y);
		smd(c, '1', 'GND', x - 0.5, y, 0.5, 0.5);
		smd(c, '2', '3V3', x + 0.5, y, 0.5, 0.5);
		via('GND', x - 0.5, y - 0.8);
		via('3V3', x + 0.5, y - 0.8);
	};
	decap('C1', 29.3, 11.0);
	decap('C2', 9.6, 7.2);
	if (opts.fixDataDecap) decap('C3', 13.2, 10.9);

	// 信号走线
	trk('CLK', L1, [7, 18, 33, 18]);
	trk('GOOD', L1, [7, 24, 33, 24]);
	trk('MOSI', L1, [7, 4, 10, 1.0, 30, 1.0, 33, 4]);
	trk('DATA', L1, [7, 12, 12, 12]);
	via('DATA', 12, 12);
	trk('DATA', L4, [12, 12, 28, 12]);
	via('DATA', 28, 12);
	trk('DATA', L1, [28, 12, 33, 12]);

	// 铺铜（铺铜结果：外框内缩 0.5 mm，非本网络过孔挖反焊盘 0.25 mm）
	const antipads = (net: string): Ring[] => vias.filter((v) => v.net !== net).map((v) => circleRing(v.x, v.y, v.diameter / 2 + 0.25, seg));
	const slot: Ring = opts.shortenSlot ? rect(19.75, 6, 20.25, 16) : rect(19.75, 6, 20.25, 21);
	const gnd: Region = { outer: rect(0.5, 0.5, 39.5, 29.5), holes: [slot, ...antipads('GND')] };
	const pwr: Region = { outer: rect(0.5, 0.5, 39.5, 29.5), holes: antipads('3V3') };

	return {
		name: '回流实验室示例板',
		source: 'synthetic',
		outline: [{ outer: rect(0, 0, 40, 30), holes: [] }],
		stackup,
		tracks,
		vias,
		pads,
		areas: [
			{ id: 'pour-gnd', net: 'GND', layer: L2, regions: [gnd], kind: 'pour' },
			{ id: 'pour-3v3', net: '3V3', layer: L3, regions: [pwr], kind: 'pour' },
		],
		components,
		planeClearance: 0.25,
	};
}

export { L1, L2, L3, L4, LAYER_MULTI };
