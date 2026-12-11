/**
 * 彩色查看模式：把回流热力图渲染成一张带透明通道的 PNG，作为图片对象放在文档层上，由编辑器原生渲染。
 *
 * 真机实测（嘉立创EDA 专业版 V4.1.128）的依据：
 *   - 图片对象（pcb_PrimitiveObject）支持 PNG 透明通道，按真彩色显示，方向不翻转（左上角对齐）
 *   - 文档层平时画在铜皮下面；把它设为当前层时会被提到最上面，同时铜层自动变暗
 *   - 图片对象只能放在丝印层或文档层。请求其他图层时接口会把它改放到顶层丝印层（制造层！），
 *     所以这里创建后会核对图层，不是文档层就立刻删除
 *   - 读取当前层的接口在该版本不可用，退出时切回顶层
 *
 * 代价：查看期间当前层是文档层，不能布线；图片写进文档（工程显示已修改）。
 * 图片对象的 ID 记在扩展存储里，异常退出后下次开启会先清理。
 */
import type { NetAnalysis } from '../../../core/src/analyze.ts';
import { paintOsdImage } from './paint.ts';

const MIL = 0.0254;
/** EPCB_LayerId.DOCUMENT / TOP */
const LAYER_DOCUMENT = 13;
const LAYER_TOP = 1;
const STORE_KEY = 'returnscope.image';
const FILE_NAME = 'returnscope-osd.png';

export interface ImageStats {
	width: number;
	height: number;
	kb: number;
	ms: number;
}

type LayerArg = Parameters<typeof eda.pcb_Layer.modifyLayer>[0];

export class ImageLayer {
	/** 文档层透明度百分比 0..95 */
	transparency = 0;
	/** 自己创建的图元 ID */
	readonly own = new Set<string>();
	lastChange = 0;
	stats: ImageStats = { width: 0, height: 0, kb: 0, ms: 0 };
	/** 退出时切回的图层 */
	restoreLayer = LAYER_TOP;
	/** 调试：保留最近一次生成的图片数据（默认不保留，避免占内存） */
	debugKeep = false;
	lastUri = '';
	private id: string | null = null;
	private active = false;
	private generation = 0;

	async begin(): Promise<void> {
		await this.recover();
		this.active = true;
		this.lastChange = Date.now();
		await eda.pcb_Layer.selectLayer(LAYER_DOCUMENT as Parameters<typeof eda.pcb_Layer.selectLayer>[0]);
		await eda.pcb_Layer.modifyLayer(LAYER_DOCUMENT as LayerArg, { transparency: this.transparency });
	}

	async end(): Promise<void> {
		this.generation++;
		await this.clear();
		if (this.active) {
			this.active = false;
			this.lastChange = Date.now();
			try {
				await eda.pcb_Layer.modifyLayer(LAYER_DOCUMENT as LayerArg, { transparency: 0 });
				await eda.pcb_Layer.selectLayer(this.restoreLayer as Parameters<typeof eda.pcb_Layer.selectLayer>[0]);
			}
			catch { /* ignore */ }
		}
		await this.persist();
	}

	async setTransparency(t: number): Promise<void> {
		this.transparency = Math.max(0, Math.min(95, Math.round(t)));
		if (!this.active) return;
		this.lastChange = Date.now();
		await eda.pcb_Layer.modifyLayer(LAYER_DOCUMENT as LayerArg, { transparency: this.transparency });
	}

	/** 渲染并替换图片（先放新的再删旧的）；被更新的调用打断时放弃 */
	async show(a: NetAnalysis | null, plane: number): Promise<ImageStats> {
		const gen = ++this.generation;
		const t0 = performance.now();
		const old = this.id;
		let fresh: string | null = null;
		let stats: ImageStats = { width: 0, height: 0, kb: 0, ms: 0 };
		if (a && this.active) {
			const img = paintOsdImage(a, plane);
			if (img) {
				const uri = img.canvas.toDataURL('image/png');
				if (this.debugKeep) this.lastUri = uri;
				this.lastChange = Date.now();
				try {
					const obj = await eda.pcb_PrimitiveObject.create(LAYER_DOCUMENT as Parameters<typeof eda.pcb_PrimitiveObject.create>[0], img.x / MIL, img.yTop / MIL, uri, img.widthMm / MIL, img.heightMm / MIL, 0, false, FILE_NAME, true);
					if (obj) {
						const id = obj.getState_PrimitiveId();
						// 安全核对：图片绝不能落在文档层以外（接口会把不支持的图层改成顶层丝印层）
						const placed = (await eda.pcb_PrimitiveObject.get(id))?.getState_Layer();
						if (Number(placed) !== LAYER_DOCUMENT) await eda.pcb_PrimitiveObject.delete(id);
						else {
							fresh = id;
							this.own.add(id);
							stats = { width: img.canvas.width, height: img.canvas.height, kb: Math.round((uri.length * 3) / 4 / 1024), ms: 0 };
						}
					}
				}
				catch { /* 创建失败：保留旧图 */ }
			}
		}
		this.lastChange = Date.now();
		if (gen !== this.generation) {
			if (fresh) await this.remove(fresh);
			return this.stats;
		}
		if (fresh || !a) {
			this.id = fresh;
			if (old) await this.remove(old);
		}
		await this.persist();
		stats.ms = performance.now() - t0;
		this.stats = stats;
		return stats;
	}

	async clear(): Promise<void> {
		const old = this.id;
		this.id = null;
		if (old) await this.remove(old);
		await this.persist();
	}

	private async remove(id: string): Promise<void> {
		this.lastChange = Date.now();
		try {
			await eda.pcb_PrimitiveObject.delete(id);
		}
		catch { /* ignore */ }
		this.own.delete(id);
		this.lastChange = Date.now();
	}

	private async persist(): Promise<void> {
		try {
			await eda.sys_Storage.setExtensionUserConfig(STORE_KEY, this.active && this.id ? JSON.stringify({ id: this.id }) : '');
		}
		catch { /* ignore */ }
	}

	/** 上次没有正常关闭：删除残留的图片对象 */
	private async recover(): Promise<void> {
		try {
			const raw = await eda.sys_Storage.getExtensionUserConfig(STORE_KEY);
			if (!raw) return;
			const s = JSON.parse(String(raw)) as { id?: string };
			if (s.id) {
				const existing = await eda.pcb_PrimitiveObject.getAllPrimitiveId();
				if (existing.includes(s.id)) await eda.pcb_PrimitiveObject.delete(s.id);
			}
			await eda.sys_Storage.setExtensionUserConfig(STORE_KEY, '');
		}
		catch { /* ignore */ }
	}
}
