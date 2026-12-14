/**
 * 把修复建议写进工程（写回）：
 *   - 缝合过孔：按网络直接创建；
 *   - 电容：从系统库按立创编号取 0402 100 nF，放到建议的位置和方向，给两个焊盘挂上网络，各打一个过孔到对应平面，
 *     焊盘到过孔连一小段线。
 * 全部写操作放在一个命令组里：中途出错整组回滚，写成功后用户一次撤销就能全部撤掉。
 * 坐标：板模型单位 mm，扩展 API 单位 mil，两者只差 0.0254 倍（无平移、无翻转，与读板一致）。
 */
import type { Fix, FixCap } from '../../../core/src/optimize.ts';

const MIL = 0.0254;
const mil = (mm: number): number => mm / MIL;
/** EPCB_LayerId.TOP / BOTTOM */
const LAYER_TOP = 1;
const LAYER_BOTTOM = 2;
/** 嘉立创基础库里的 0402 100 nF 电容，按顺序找第一个能取到的 */
export const CAP_PARTS = ['C1525', 'C307331'];
/** 焊盘到过孔的连线宽度（mm） */
const TRACK_W = 0.25;

export interface WriteReport {
	vias: number;
	caps: number;
	tracks: number;
	/** 新放的电容位号 */
	designators: string[];
	/** 出错时的说明（整组已回滚，板子没有改动） */
	error?: string;
}

type Pin = { getState_X(): number; getState_Y(): number; toAsync(): { setState_Net(net?: string): unknown; done(): Promise<unknown> } };

/** 系统库里取 0402 100 nF 电容 */
async function findCap(): Promise<{ libraryUuid: string; uuid: string }> {
	const lib = await eda.lib_LibrariesList.getSystemLibraryUuid();
	if (!lib) throw new Error('取不到系统库');
	for (const part of CAP_PARTS) {
		const found = await eda.lib_Device.searchByProperties({ supplierId: part }, undefined, undefined, undefined, 5, 1);
		if (found?.[0]?.uuid) return { libraryUuid: lib, uuid: found[0].uuid };
	}
	throw new Error(`系统库里找不到 0402 100 nF 电容（${CAP_PARTS.join(' / ')}）`);
}

async function placeCap(f: FixCap, device: { libraryUuid: string; uuid: string }, rep: WriteReport): Promise<void> {
	const layer = f.layer === LAYER_BOTTOM ? LAYER_BOTTOM : LAYER_TOP;
	const comp = await eda.pcb_PrimitiveComponent.create(device, layer, mil(f.x), mil(f.y), f.rotation, false);
	if (!comp) throw new Error('放置电容失败');
	rep.caps++;
	rep.designators.push(String(comp.getState_Designator() ?? ''));
	// 封装焊盘的实际位置以库里为准：每个焊盘挂上离它最近的那个建议焊盘的网络
	const pins = ((await comp.getAllPins()) ?? []) as unknown as Pin[];
	const placed: Array<{ net: string; x: number; y: number }> = [];
	for (const pin of pins) {
		const x = pin.getState_X() * MIL;
		const y = pin.getState_Y() * MIL;
		const want = [...f.pads].sort((p, q) => Math.hypot(p.x - x, p.y - y) - Math.hypot(q.x - x, q.y - y))[0];
		if (!want) continue;
		const a = pin.toAsync();
		a.setState_Net(want.net);
		await a.done();
		placed.push({ net: want.net, x, y });
	}
	if (placed.length < 2) throw new Error('电容焊盘不足两个');
	// 每个焊盘打一个过孔到对应平面，并用一小段线连过去
	for (const v of f.vias) {
		const via = await eda.pcb_PrimitiveVia.create(v.net, mil(v.x), mil(v.y), mil(v.drill), mil(v.diameter));
		if (!via) throw new Error(`打过孔失败（${v.net}）`);
		rep.vias++;
		const pad = placed.filter((p) => p.net === v.net).sort((p, q) => Math.hypot(p.x - v.x, p.y - v.y) - Math.hypot(q.x - v.x, q.y - v.y))[0];
		if (!pad) continue;
		const line = await eda.pcb_PrimitiveLine.create(v.net, layer, mil(pad.x), mil(pad.y), mil(v.x), mil(v.y), mil(TRACK_W), false);
		if (!line) throw new Error(`连线失败（${v.net}）`);
		rep.tracks++;
	}
}

/** 写回修复建议；失败时整组回滚并在 error 里说明 */
export async function writeFixes(fixes: Fix[]): Promise<WriteReport> {
	const rep: WriteReport = { vias: 0, caps: 0, tracks: 0, designators: [] };
	if (!fixes.length) return rep;
	let group: string | undefined;
	try {
		group = (await eda.pcb_Document.beginCommandGroup('回流透视：补回流通道'))?.groupId;
	}
	catch {
		// 旧版编辑器没有命令组：照常写，只是撤销要一步步来
	}
	try {
		const device = fixes.some((f) => f.kind === 'cap') ? await findCap() : null;
		for (const f of fixes) {
			if (f.kind === 'via') {
				const via = await eda.pcb_PrimitiveVia.create(f.net, mil(f.x), mil(f.y), mil(f.drill), mil(f.diameter));
				if (!via) throw new Error(`打过孔失败（${f.net}）`);
				rep.vias++;
			}
			else await placeCap(f, device!, rep);
		}
		if (group) await eda.pcb_Document.commitCommandGroup(group);
	}
	catch (e) {
		rep.error = (e as Error).message;
		if (group) {
			try {
				await eda.pcb_Document.rollbackCommandGroup(group);
			}
			catch {
				// 回滚失败：保留已写部分，提示用户自己撤销
				rep.error += '；自动回滚失败，请用撤销（Ctrl+Z）撤掉已放的元件';
			}
		}
		else rep.error += '；已放的元件请用撤销（Ctrl+Z）撤掉';
		rep.vias = rep.caps = rep.tracks = 0;
		rep.designators = [];
	}
	return rep;
}
