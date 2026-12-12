/**
 * PCB 画布的视图变换：板子坐标（mm，Y 向上）→ 画布内 CSS 像素（左上角为原点，Y 向下）。
 *
 * 编辑器的 PCB 页面（同源 iframe）在 window.MSG_BUS_PCB.messageBus 上注册了内部服务 getMousePosition：
 * 输入场景坐标（1 单位 = 10 mil），按当前相机矩阵返回画布内的 CSS 像素坐标，编辑器自己用它把场景点换算到屏幕。
 * 取两个点就能解出完整的仿射变换（比例、平移、翻转），每帧调用一次约 0.3 ms。
 * 这是纯函数调用：不发合成鼠标事件，不改编辑器状态，所以不会和用户的鼠标操作互相干扰
 * （初版靠合成鼠标事件反推视图，和真实鼠标事件抢同一份状态，结果卡顿、错位）。
 *
 * 这不是公开的扩展接口：编辑器改版后找不到这个服务时 find() 返回 null，调用方退回原生显示方式。
 * 实测版本：嘉立创EDA 专业版 V4.1.128（pro-pcb 4.1.103）。
 */

/** 1 个场景单位 = 10 mil */
export const SCENE_MM = 0.254;
/** 用来解变换的第二个点（场景单位） */
const PROBE = 1000;

/** css_x = ax·x_mm + bx，css_y = ay·y_mm + by（相对画布左上角） */
export interface ViewXf {
	ax: number;
	bx: number;
	ay: number;
	by: number;
}

interface Point {
	x: number;
	y: number;
}

/** 由场景原点与 (PROBE, PROBE) 两点的屏幕位置解出变换 */
export function xfFromPoints(p0: Point, p1: Point): ViewXf | null {
	const mm = PROBE * SCENE_MM;
	const ax = (p1.x - p0.x) / mm;
	const ay = (p1.y - p0.y) / mm;
	if (![ax, ay, p0.x, p0.y].every(Number.isFinite) || Math.abs(ax) < 1e-9 || Math.abs(ay) < 1e-9) return null;
	return { ax, bx: p0.x, ay, by: p0.y };
}

export function sameXf(a: ViewXf | null, b: ViewXf | null): boolean {
	if (!a || !b) return a === b;
	return Math.abs(a.ax - b.ax) < 1e-9 && Math.abs(a.ay - b.ay) < 1e-9 && Math.abs(a.bx - b.bx) < 1e-6 && Math.abs(a.by - b.by) < 1e-6;
}

interface Bus {
	rpcCall: (topic: string, arg?: unknown) => Promise<{ message?: unknown } | undefined>;
}

export class PcbView {
	readonly frame: HTMLIFrameElement;
	readonly win: Window;
	readonly doc: Document;
	readonly canvas: HTMLCanvasElement;
	private bus: Bus;

	private constructor(frame: HTMLIFrameElement, canvas: HTMLCanvasElement, bus: Bus) {
		this.frame = frame;
		this.win = frame.contentWindow!;
		this.doc = frame.contentDocument!;
		this.canvas = canvas;
		this.bus = bus;
	}

	/** 找到当前可见的 PCB 画布及其内部消息总线；找不到返回 null */
	static find(): PcbView | null {
		if (typeof document === 'undefined') return null;
		const frames = Array.from(document.querySelectorAll('iframe')).filter((f) => /entry=pcb/.test(f.src));
		const frame = frames.find((f) => f.getBoundingClientRect().width > 50) ?? frames[0];
		try {
			const w = frame?.contentWindow as (Window & { MSG_BUS_PCB?: { messageBus?: Bus } }) | null;
			const canvas = frame?.contentDocument?.getElementById('canvas') as HTMLCanvasElement | null | undefined;
			const bus = w?.MSG_BUS_PCB?.messageBus;
			// iframe 里的元素属于另一个全局环境，不能用本页的 instanceof 判断
			if (!frame || !w || !canvas || canvas.tagName !== 'CANVAS' || !bus || typeof bus.rpcCall !== 'function') return null;
			return new PcbView(frame, canvas, bus);
		}
		catch {
			return null;
		}
	}

	/** 画布仍在页面上（文档没关、标签页没被销毁） */
	get alive(): boolean {
		return this.frame.isConnected && this.canvas.isConnected;
	}

	/** 画布当前可见（所在标签页在前台、窗口没在后台） */
	get visible(): boolean {
		if (!this.alive || document.hidden) return false;
		const r = this.frame.getBoundingClientRect();
		return r.width > 1 && r.height > 1;
	}

	private async project(x: number, y: number): Promise<Point | null> {
		// 服务正常时按微任务返回（同一帧内）；页面卡死或服务改版不回应时 300 ms 后放弃，免得叠加层一直等
		let timer = 0;
		const timeout = new Promise<undefined>((res) => {
			timer = setTimeout(() => res(undefined), 300) as unknown as number;
		});
		try {
			const r = await Promise.race([this.bus.rpcCall('getMousePosition', { x, y }), timeout]);
			const m = r?.message as Point | undefined;
			return m && Number.isFinite(m.x) && Number.isFinite(m.y) ? { x: m.x, y: m.y } : null;
		}
		finally {
			clearTimeout(timer);
		}
	}

	/** 当前视图变换；服务不可用时返回 null */
	async transform(): Promise<ViewXf | null> {
		try {
			const p0 = await this.project(0, 0);
			const p1 = p0 && (await this.project(PROBE, PROBE));
			return p0 && p1 ? xfFromPoints(p0, p1) : null;
		}
		catch {
			return null;
		}
	}
}
