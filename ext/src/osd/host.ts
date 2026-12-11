/**
 * 宿主视图适配：定位 PCB 画布，并实时跟踪"屏幕像素 ↔ 板坐标"的换算关系。
 *
 * 嘉立创EDA 目前没有公开"当前视口"查询接口（zoomTo() 无参调用在 v4.1.128 会报错），这里的做法是：
 * 向 PCB 画布派发一个合成的 mousemove，再用官方接口 pcb_SelectControl.getCurrentMousePosition()
 * 读出该屏幕点对应的板坐标。实测（v4.1.128）：映射严格线性、X/Y 等比、Y 轴向上，
 * 100% 缩放 = 每设备像素 10 mil；读数会吸附到栅格。
 *
 * 为了不拖慢编辑器，合成事件用得尽量少：
 *   - 开启 / 画布尺寸变化 / 交互结束后的校验：多点最小二乘（6 个点，约 14 ms，低频）
 *   - 滚轮缩放：只探测 1 个远点 + 光标处 1 个点（约 2 ms），在编辑器处理完滚轮后立即完成
 *   - 拖动 / 右键平移：缩放不变，只读一次真实鼠标处的板坐标（不派发合成事件）
 *   - 平时：真实鼠标移动时顺带核对（不派发合成事件）
 * 所有对宿主页面结构的依赖（非公开部分）都集中在本文件，找不到时 attach() 返回 false，由调用方回退到面板模式。
 */

/** X_mil = ax + m·cx；Y_mil = ay − m·cy（cx、cy 为相对画布左上角的 CSS 像素） */
export interface ViewTransform {
	m: number;
	ax: number;
	ay: number;
}

const MEASURE_POINTS: Array<[number, number]> = [
	[0.22, 0.27],
	[0.78, 0.73],
	[0.31, 0.69],
	[0.71, 0.33],
	[0.5, 0.52],
	[0.41, 0.44],
];

const MIL_PER_MM = 1 / 0.0254;

export class HostView {
	frame: HTMLIFrameElement | null = null;
	canvas: HTMLCanvasElement | null = null;
	win: (Window & typeof globalThis) | null = null;
	view: ViewTransform | null = null;
	/** 最近一次真实鼠标位置（相对画布的 CSS 像素） */
	lastMouse: { x: number; y: number } | null = null;
	buttons = 0;
	/** 视图变化回调（同步调用，便于叠加层在同一帧内跟上） */
	onChange?: () => void;
	/** 统计：合成事件次数、完整测量次数（调试与性能评估用） */
	stats = { probes: 0, measures: 0, fastZooms: 0, dragUpdates: 0 };
	private cleanup: Array<() => void> = [];
	private busy = false;
	private verifyTimer = 0;
	private lastInteraction = 0;
	private lastPassive = 0;
	private residual = 0;
	private wheelPending = false;
	private dragPending = false;

	/** 找到当前可见的 PCB 编辑器画布并挂监听；失败返回 false */
	attach(): boolean {
		this.detach();
		const frames = Array.from(document.querySelectorAll('iframe')).filter((f) => {
			if (!/entry=pcb/.test(f.src)) return false;
			const r = f.getBoundingClientRect();
			return r.width > 50 && r.height > 50;
		});
		const frame = frames[0];
		if (!frame) return false;
		let win: (Window & typeof globalThis) | null = null;
		let canvas: HTMLCanvasElement | null = null;
		try {
			win = frame.contentWindow as (Window & typeof globalThis) | null;
			const doc = frame.contentDocument;
			canvas = (doc?.getElementById('canvas') as HTMLCanvasElement | null) ?? null;
			if (doc && !canvas) {
				// 回退：取面积最大的画布
				let best = 0;
				for (const c of Array.from(doc.querySelectorAll('canvas'))) {
					const a = c.clientWidth * c.clientHeight;
					if (a > best) {
						best = a;
						canvas = c;
					}
				}
			}
		}
		catch {
			return false;
		}
		if (!win || !canvas) return false;
		this.frame = frame;
		this.win = win;
		this.canvas = canvas;
		// 冒泡阶段监听 window：此时编辑器自己的处理函数已经跑完，读到的是变化后的视图
		const on = <K extends keyof WindowEventMap>(type: K, fn: (ev: WindowEventMap[K]) => void): void => {
			win!.addEventListener(type, fn, { passive: true });
			this.cleanup.push(() => win!.removeEventListener(type, fn));
		};
		on('mousemove', (ev) => {
			if (!ev.isTrusted) return;
			const r = canvas!.getBoundingClientRect();
			this.lastMouse = { x: ev.clientX - r.left, y: ev.clientY - r.top };
			this.buttons = ev.buttons;
			if (!this.view) return;
			const now = performance.now();
			if (ev.buttons) {
				this.lastInteraction = now;
				if (!this.dragPending) {
					this.dragPending = true;
					void this.trackDrag();
				}
			}
			else if (now - this.lastPassive > 250) {
				this.lastPassive = now;
				void this.passiveCheck();
			}
		});
		on('mousedown', (ev) => {
			if (!ev.isTrusted) return;
			this.buttons = ev.buttons;
			this.lastInteraction = performance.now();
		});
		on('mouseup', (ev) => {
			if (!ev.isTrusted) return;
			this.buttons = ev.buttons;
			this.lastInteraction = performance.now();
			this.scheduleVerify(120);
		});
		on('wheel', (ev) => {
			if (!ev.isTrusted) return;
			const r = canvas!.getBoundingClientRect();
			this.lastMouse = { x: ev.clientX - r.left, y: ev.clientY - r.top };
			this.lastInteraction = performance.now();
			if (!this.wheelPending) {
				this.wheelPending = true;
				void this.fastZoom();
			}
			this.scheduleVerify(220);
		});
		on('keyup', () => this.scheduleVerify(150));
		const ro = new ResizeObserver(() => this.scheduleVerify(60));
		ro.observe(frame);
		this.cleanup.push(() => ro.disconnect());
		return true;
	}

	detach(): void {
		clearTimeout(this.verifyTimer);
		for (const fn of this.cleanup) {
			try {
				fn();
			}
			catch { /* ignore */ }
		}
		this.cleanup = [];
		this.frame = null;
		this.canvas = null;
		this.win = null;
		this.view = null;
	}

	/** PCB 画布当前是否可见（切到别的标签页时为 false） */
	get visible(): boolean {
		if (!this.frame || !this.frame.isConnected) return false;
		const r = this.frame.getBoundingClientRect();
		return r.width > 50 && r.height > 50;
	}

	/** 用户是否正在缩放/拖动（最近 180 ms 内有交互） */
	get interacting(): boolean {
		return this.buttons !== 0 || performance.now() - this.lastInteraction < 180;
	}

	/** 画布在顶层页面中的位置（CSS 像素） */
	rect(): DOMRect | null {
		return this.frame ? this.frame.getBoundingClientRect() : null;
	}

	private tolerance(v: ViewTransform): number {
		return Math.max(2.5 * v.m, 1.5 * this.residual);
	}

	private apply(next: ViewTransform): void {
		const prev = this.view;
		this.view = next;
		if (!prev || Math.abs(prev.m - next.m) > 1e-6 * next.m || Math.abs(prev.ax - next.ax) > 0.05 * next.m || Math.abs(prev.ay - next.ay) > 0.05 * next.m) this.onChange?.();
	}

	/** 交互停下来之后做一次完整测量来校验（防抖） */
	private scheduleVerify(delay: number): void {
		clearTimeout(this.verifyTimer);
		this.verifyTimer = window.setTimeout(() => void this.measure(), delay);
	}

	private inCanvas(p: { x: number; y: number } | null): p is { x: number; y: number } {
		const c = this.canvas;
		return !!p && !!c && p.x >= 0 && p.y >= 0 && p.x <= c.clientWidth && p.y <= c.clientHeight;
	}

	/** 在画布 (cx, cy) 处派发合成 mousemove 并读取板坐标 */
	private async probe(cx: number, cy: number): Promise<[number, number] | null> {
		const { canvas, win } = this;
		if (!canvas || !win) return null;
		const r = canvas.getBoundingClientRect();
		const init: MouseEventInit = { clientX: r.left + cx, clientY: r.top + cy, screenX: r.left + cx, screenY: r.top + cy, bubbles: true, cancelable: true, view: win, buttons: 0 };
		this.stats.probes++;
		canvas.dispatchEvent(new win.MouseEvent('mousemove', init));
		const p = await eda.pcb_SelectControl.getCurrentMousePosition();
		return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? [p.x, p.y] : null;
	}

	/** 多点探测 + 最小二乘，得到完整视图变换。鼠标按键按下时不探测（避免干扰拖动/布线）。 */
	async measure(): Promise<ViewTransform | null> {
		const { canvas } = this;
		if (!canvas || this.busy || !this.visible) return this.view;
		if (this.buttons) {
			this.scheduleVerify(150);
			return this.view;
		}
		this.busy = true;
		try {
			this.stats.measures++;
			const W = canvas.clientWidth;
			const H = canvas.clientHeight;
			const s: Array<[number, number, number, number]> = [];
			for (const [fx, fy] of MEASURE_POINTS) {
				const cx = Math.round(W * fx);
				const cy = Math.round(H * fy);
				const p = await this.probe(cx, cy);
				if (p) s.push([cx, cy, p[0], p[1]]);
			}
			// 把编辑器的鼠标位置恢复到真实鼠标处（合成探测会改变悬停状态）
			if (this.inCanvas(this.lastMouse)) await this.probe(this.lastMouse.x, this.lastMouse.y);
			if (s.length < 3) return this.view;
			const n = s.length;
			const mcx = s.reduce((a, v) => a + v[0], 0) / n;
			const mcy = s.reduce((a, v) => a + v[1], 0) / n;
			const mX = s.reduce((a, v) => a + v[2], 0) / n;
			const mY = s.reduce((a, v) => a + v[3], 0) / n;
			let num = 0;
			let den = 0;
			for (const [cx, cy, X, Y] of s) {
				const u = cx - mcx;
				const v = -(cy - mcy);
				num += u * (X - mX) + v * (Y - mY);
				den += u * u + v * v;
			}
			const m = num / den;
			if (!(m > 0) || !Number.isFinite(m)) return this.view;
			const next: ViewTransform = { m, ax: mX - m * mcx, ay: mY + m * mcy };
			let res = 0;
			for (const [cx, cy, X, Y] of s) res = Math.max(res, Math.abs(next.ax + m * cx - X), Math.abs(next.ay - m * cy - Y));
			this.residual = res;
			this.apply(next);
			return next;
		}
		catch {
			return this.view;
		}
		finally {
			this.busy = false;
		}
	}

	/**
	 * 滚轮缩放后的快速更新：1 个远点探测求缩放，再在光标处探测 1 次求平移（顺带把悬停状态还原到光标处）。
	 * 在滚轮事件的冒泡阶段触发，编辑器已完成本次缩放，叠加层可在同一帧内跟上。
	 */
	private async fastZoom(): Promise<void> {
		try {
			const { canvas, view } = this;
			const cur = this.lastMouse;
			if (!canvas || !view || this.busy || this.buttons || !this.inCanvas(cur)) return;
			this.busy = true;
			const W = canvas.clientWidth;
			const fx = cur.x < W / 2 ? Math.min(W - 4, cur.x + W * 0.42) : Math.max(4, cur.x - W * 0.42);
			const far = await this.probe(fx, cur.y);
			const here = await this.probe(cur.x, cur.y);
			if (!far || !here) return;
			const m = Math.abs(far[0] - here[0]) / Math.abs(fx - cur.x);
			if (!(m > 0) || !Number.isFinite(m)) return;
			this.stats.fastZooms++;
			this.apply({ m, ax: here[0] - m * cur.x, ay: here[1] + m * cur.y });
		}
		catch { /* ignore */ }
		finally {
			this.busy = false;
			this.wheelPending = false;
		}
	}

	/** 拖动（含右键平移）过程中：缩放不变，用真实鼠标位置的单点读数更新平移量（不派发合成事件） */
	private async trackDrag(): Promise<void> {
		try {
			const { view, lastMouse } = this;
			if (!view || !lastMouse || this.busy) return;
			const p = await eda.pcb_SelectControl.getCurrentMousePosition();
			if (!p) return;
			const tol = this.tolerance(view);
			const ax = p.x - view.m * lastMouse.x;
			const ay = p.y + view.m * lastMouse.y;
			// 视图静止（例如在拖动器件）时读数与当前变换一致，不更新，避免栅格吸附造成的抖动
			if (Math.abs(ax - view.ax) > tol || Math.abs(ay - view.ay) > tol) {
				this.stats.dragUpdates++;
				this.apply({ m: view.m, ax, ay });
			}
		}
		catch { /* ignore */ }
		finally {
			this.dragPending = false;
		}
	}

	/** 无按键移动时，用真实鼠标位置核对当前变换（不派发合成事件）；不一致说明视图被键盘/菜单改过 */
	private async passiveCheck(): Promise<void> {
		const { view, lastMouse } = this;
		if (!view || !lastMouse || this.busy || this.buttons) return;
		try {
			const p = await eda.pcb_SelectControl.getCurrentMousePosition();
			if (!p) return;
			const tol = this.tolerance(view);
			if (Math.abs(view.ax + view.m * lastMouse.x - p.x) > tol || Math.abs(view.ay - view.m * lastMouse.y - p.y) > tol) void this.measure();
		}
		catch { /* ignore */ }
	}

	/** 板坐标（mm）→ 画布 CSS 像素；结果写入 out（避免每点分配数组） */
	project(xMm: number, yMm: number, out: Float64Array | number[]): void {
		const v = this.view!;
		out[0] = (xMm * MIL_PER_MM - v.ax) / v.m;
		out[1] = (v.ay - yMm * MIL_PER_MM) / v.m;
	}

	toScreen(xMm: number, yMm: number): [number, number] {
		const v = this.view!;
		return [(xMm * MIL_PER_MM - v.ax) / v.m, (v.ay - yMm * MIL_PER_MM) / v.m];
	}

	/** 每 mm 多少 CSS 像素 */
	get pxPerMm(): number {
		return this.view ? MIL_PER_MM / this.view.m : 0;
	}
}
