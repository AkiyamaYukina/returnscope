/**
 * 原生图层渲染：把回流密度画成 PCB 里的真实填充图元，由编辑器自己的引擎渲染，
 * 缩放、平移时没有任何额外开销，对齐也没有误差。只用官方扩展接口。
 *
 * 真机实测（嘉立创EDA 专业版 V4.1.128）的依据：
 *   - 文档层、机械层、自定义层的图形画在铜皮下面，会被铺铜盖住；顶层/底层装配层画在同侧铜皮上面
 *   - 非当前层的图形按"图层颜色的一半亮度"显示，单个填充的不透明度 = 0.71 × (1 − 透明度/100)
 *   - 同一图层上相互重叠的填充，不透明度会累加 —— 所以用一组嵌套的等值区域就能在单一颜色下做出强弱层次
 *   - 每个填充图元创建约 10 ms
 * 装配层不是 PCB 制造层，残留的图形不会被做到板子上；即便如此，关闭时仍会全部删除并恢复图层原来的颜色。
 *
 * 代价：这些图形是写进文档的（工程会显示已修改、占用撤销记录）。创建的图元 ID 记在扩展存储里，
 * 异常退出后下次开启时会先清理上次的残留。
 */
import type { NetAnalysis } from '../../../core/src/analyze.ts';
import { superlevelPolygons, type ContourPolygon } from '../../../core/src/contour.ts';
import { DECADES } from '../shared/viz.ts';

const MIL = 0.0254;
/** EPCB_LayerId.TOP_ASSEMBLY / BOTTOM_ASSEMBLY */
const LAYER_TOP_ASM = 9;
const LAYER_BOT_ASM = 10;
const STORE_KEY = 'returnscope.native';

/** 嵌套等值区域的阈值（对数归一化强度 0..1）：约为峰值的 1.6% / 3.6% / 8.3% / 19% / 44% */
export const LEVELS = [0.4, 0.52, 0.64, 0.76, 0.88];

export interface NativeStats {
	polygons: number;
	vertices: number;
	ms: number;
}

interface Saved {
	layer: number;
	color: string;
	ids: string[];
}

function ringSource(ring: number[], x0: number, y0: number, d: number, reverse: boolean): Array<string | number> {
	const n = ring.length / 2;
	const pts: number[] = [];
	for (let k = 0; k < n; k++) {
		const i = reverse ? n - 1 - k : k;
		pts.push((x0 + ring[2 * i] * d) / MIL, (y0 + ring[2 * i + 1] * d) / MIL);
	}
	return [pts[0], pts[1], 'L', ...pts.slice(2), pts[0], pts[1]];
}

/** 对数归一化强度场（空隙处为 0），做一次 3×3 平滑让等值线更圆润 */
export function levelField(a: NetAnalysis, plane: number): Float32Array | null {
	const p = a.planes[plane];
	if (!p || !p.field.max || !a.grid.nx) return null;
	const C = a.grid.nx - 1;
	const R = a.grid.ny - 1;
	const t = new Float32Array(C * R);
	for (let c = 0; c < C * R; c++) {
		const v = p.field.mag[c];
		t[c] = p.copper[c] && v > 0 ? Math.max(0, Math.min(1, 1 + Math.log10(v / p.field.max) / DECADES)) : 0;
	}
	const s = new Float32Array(C * R);
	for (let j = 0; j < R; j++) {
		for (let i = 0; i < C; i++) {
			let sum = 0;
			let w = 0;
			for (let dj = -1; dj <= 1; dj++) {
				const jj = j + dj;
				if (jj < 0 || jj >= R) continue;
				for (let di = -1; di <= 1; di++) {
					const ii = i + di;
					if (ii < 0 || ii >= C) continue;
					const k = (di === 0 ? 2 : 1) * (dj === 0 ? 2 : 1);
					sum += k * t[jj * C + ii];
					w += k;
				}
			}
			// 空隙保持为 0：不让平滑把颜色抹进分割/反焊盘里
			s[j * C + i] = p.copper[j * C + i] ? sum / w : 0;
		}
	}
	return s;
}

export class NativeLayer {
	layer = LAYER_TOP_ASM;
	/** 图层显示颜色（非当前层会按一半亮度显示） */
	color = '#00e5ff';
	/** 图层透明度百分比 0..95 */
	transparency = 45;
	/** 自己创建的图元 ID（控制器据此忽略由自己引起的"图元变化"事件） */
	readonly own = new Set<string>();
	/** 最近一次自己改动文档的时间戳 */
	lastChange = 0;
	stats: NativeStats = { polygons: 0, vertices: 0, ms: 0 };
	private ids: string[] = [];
	private originalColor: string | null = null;
	private active = false;
	private generation = 0;

	/** 开启：清理上次异常退出的残留，记下图层原来的颜色，设置显示颜色与透明度 */
	async begin(): Promise<void> {
		await this.recover();
		const layers = await eda.pcb_Layer.getAllLayers();
		const l = layers.find((x) => Number(x.id) === this.layer);
		this.originalColor = l?.color ?? '#33cc99';
		this.active = true;
		this.lastChange = Date.now();
		await eda.pcb_Layer.modifyLayer(this.layer as Parameters<typeof eda.pcb_Layer.modifyLayer>[0], { color: this.color, transparency: this.transparency });
		await this.persist();
	}

	/** 关闭：删除全部图形，恢复图层颜色与透明度 */
	async end(): Promise<void> {
		this.generation++;
		await this.clear();
		if (this.active) {
			this.active = false;
			this.lastChange = Date.now();
			try {
				await eda.pcb_Layer.modifyLayer(this.layer as Parameters<typeof eda.pcb_Layer.modifyLayer>[0], { color: this.originalColor ?? '#33cc99', transparency: 0 });
			}
			catch { /* ignore */ }
		}
		try {
			await eda.sys_Storage.setExtensionUserConfig(STORE_KEY, '');
		}
		catch { /* ignore */ }
	}

	async setTransparency(t: number): Promise<void> {
		this.transparency = Math.max(0, Math.min(95, Math.round(t)));
		if (!this.active) return;
		this.lastChange = Date.now();
		await eda.pcb_Layer.modifyLayer(this.layer as Parameters<typeof eda.pcb_Layer.modifyLayer>[0], { transparency: this.transparency });
	}

	/** 把分析结果画到图层上（先画新的再删旧的，避免中间出现空白）；被更新的调用打断时自动放弃 */
	async show(a: NetAnalysis | null, plane: number): Promise<NativeStats> {
		const gen = ++this.generation;
		const t0 = performance.now();
		const old = this.ids;
		const fresh: string[] = [];
		let polygons = 0;
		let vertices = 0;
		if (a && this.active) {
			const f = levelField(a, plane);
			if (f) {
				const C = a.grid.nx - 1;
				const R = a.grid.ny - 1;
				const { x0, y0, d } = a.grid;
				for (const level of LEVELS) {
					const polys: ContourPolygon[] = superlevelPolygons(f, C, R, level, 0.18, 0.8);
					for (const p of polys) {
						if (gen !== this.generation) break;
						const rings = [ringSource(p.outer, x0, y0, d, false), ...p.holes.map((hh) => ringSource(hh, x0, y0, d, false))];
						try {
							const poly = rings.length > 1 ? eda.pcb_MathPolygon.createComplexPolygon(rings as Parameters<typeof eda.pcb_MathPolygon.createComplexPolygon>[0]) : eda.pcb_MathPolygon.createPolygon(rings[0] as Parameters<typeof eda.pcb_MathPolygon.createPolygon>[0]);
							if (!poly) continue;
							this.lastChange = Date.now();
							const fill = await eda.pcb_PrimitiveFill.create(this.layer as Parameters<typeof eda.pcb_PrimitiveFill.create>[0], poly as Parameters<typeof eda.pcb_PrimitiveFill.create>[1], undefined, undefined, 0, true);
							if (fill) {
								const id = fill.getState_PrimitiveId();
								fresh.push(id);
								this.own.add(id);
								polygons++;
								vertices += rings.reduce((s, r) => s + (r.length - 1) / 2, 0);
							}
						}
						catch { /* 单个图形失败不影响其余 */ }
					}
					if (gen !== this.generation) break;
				}
			}
		}
		this.lastChange = Date.now();
		if (gen !== this.generation) {
			// 已被新的调用取代：撤掉本次刚画的
			await this.remove(fresh);
			return this.stats;
		}
		this.ids = fresh;
		await this.remove(old);
		await this.persist();
		this.stats = { polygons, vertices, ms: performance.now() - t0 };
		return this.stats;
	}

	async clear(): Promise<void> {
		const old = this.ids;
		this.ids = [];
		await this.remove(old);
		await this.persist();
	}

	private async remove(ids: string[]): Promise<void> {
		if (!ids.length) return;
		this.lastChange = Date.now();
		try {
			await eda.pcb_PrimitiveFill.delete(ids);
		}
		catch { /* ignore */ }
		for (const id of ids) this.own.delete(id);
		this.lastChange = Date.now();
	}

	private async persist(): Promise<void> {
		try {
			const s: Saved = { layer: this.layer, color: this.originalColor ?? '#33cc99', ids: this.ids };
			await eda.sys_Storage.setExtensionUserConfig(STORE_KEY, JSON.stringify(s));
		}
		catch { /* 存储不可用时只是失去异常退出后的自动清理 */ }
	}

	/** 上次没有正常关闭（例如刷新了页面）：按记录的 ID 删除残留图形并恢复图层颜色 */
	private async recover(): Promise<void> {
		try {
			const raw = await eda.sys_Storage.getExtensionUserConfig(STORE_KEY);
			if (!raw) return;
			const s = JSON.parse(String(raw)) as Saved;
			if (Array.isArray(s.ids) && s.ids.length) {
				const existing = new Set(await eda.pcb_PrimitiveFill.getAllPrimitiveId());
				const left = s.ids.filter((id) => existing.has(id));
				if (left.length) await eda.pcb_PrimitiveFill.delete(left);
			}
			if (s.color) await eda.pcb_Layer.modifyLayer((s.layer ?? LAYER_TOP_ASM) as Parameters<typeof eda.pcb_Layer.modifyLayer>[0], { color: s.color, transparency: 0 });
			await eda.sys_Storage.setExtensionUserConfig(STORE_KEY, '');
		}
		catch { /* ignore */ }
	}
}

export { LAYER_TOP_ASM, LAYER_BOT_ASM };
