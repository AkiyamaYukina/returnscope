/**
 * 宿主视图适配：定位 PCB 画布，并实时跟踪"屏幕像素 ↔ 板坐标"的换算关系。
 *
 * 嘉立创EDA 目前没有公开"当前视口"查询接口（zoomTo() 无参调用在 v4.1.128 会报错），这里的做法是：
 * 向 PCB 画布派发一个合成的 mousemove，再用官方接口 pcb_SelectControl.getCurrentMousePosition()
 * 读出该屏幕点对应的板坐标；几个点做最小二乘即得视图变换。实测（v4.1.128）：
 *   - 映射严格线性、X/Y 等比、Y 轴向上，100% 缩放 = 每设备像素 10 mil
 *   - 读数会吸附到栅格，所以取多个点拟合
 *   - 派发与读取在同一任务内完成，中间不渲染，不会闪烁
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

export class HostView {
	frame: HTMLIFrameElement | null = null;
	canvas: HTMLCanvasElement | null = null;
	win: (Window & typeof globalThis) | null = null;
	view: ViewTransform | null = null;
	/** 最近一次真实鼠标位置（相对画布的 CSS 像素） */
	lastMouse: { x: number; y: number } | null = null;
	buttons = 0;
	onChange?: () => void;
	private cleanup: Array<() => void> = [];
	private measuring = false;
	private pending = 0;
	private lastRealEvent = 0;
	private residual = 0;
	private rafMove = 0;
	private lastPassive = 0;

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
		const on = <K extends keyof WindowEventMap>(type: K, fn: (ev: WindowEventMap[K]) => void): void => {
			win!.addEventListener(type, fn, { capture: true, passive: true });
			this.cleanup.push(() => win!.removeEventListener(type, fn, { capture: true }));
		};
		on('mousemove', (ev) => {
			if (!ev.isTrusted) return;
			const r = canvas!.getBoundingClientRect();
			this.lastMouse = { x: ev.clientX - r.left, y: ev.clientY - r.top };
			this.buttons = ev.buttons;
			this.lastRealEvent = performance.now();
			if (!this.view || this.rafMove) return;
			if (ev.buttons) {
				this.rafMove = requestAnimationFrame(() => {
					this.rafMove = 0;
					void this.trackDrag();
				});
			}
			else if (this.lastRealEvent - this.lastPassive > 250) {
				// 无按键移动：用真实鼠标位置核对当前变换（不派发任何合成事件），不一致说明视图被键盘/菜单改过
				this.lastPassive = this.lastRealEvent;
				this.rafMove = requestAnimationFrame(() => {
					this.rafMove = 0;
					void this.passiveCheck();
				});
			}
		});
		on('mousedown', (ev) => {
			if (!ev.isTrusted) return;
			this.buttons = ev.buttons;
			this.lastRealEvent = performance.now();
		});
		on('mouseup', (ev) => {
			if (!ev.isTrusted) return;
			this.buttons = ev.buttons;
			this.lastRealEvent = performance.now();
			this.schedule(40);
		});
		on('wheel', (ev) => {
			if (!ev.isTrusted) return;
			this.lastRealEvent = performance.now();
			this.schedule(0);
		});
		on('keyup', () => this.schedule(60));
		const ro = new ResizeObserver(() => this.schedule(30));
		ro.observe(frame);
		this.cleanup.push(() => ro.disconnect());
		// 空闲巡检：键盘/菜单触发的视图变化没有鼠标事件
		const timer = window.setInterval(() => void this.idleCheck(), 400);
		this.cleanup.push(() => clearInterval(timer));
		return true;
	}

	detach(): void {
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

	/** 画布在顶层页面中的位置（CSS 像素） */
	rect(): DOMRect | null {
		return this.frame ? this.frame.getBoundingClientRect() : null;
	}

	private schedule(delay: number): void {
		clearTimeout(this.pending);
		this.pending = window.setTimeout(() => {
			requestAnimationFrame(() => void this.measure());
		}, delay);
	}

	/** 在画布 (cx, cy) 处派发合成 mousemove 并读取板坐标 */
	private async probe(cx: number, cy: number): Promise<[number, number] | null> {
		const { canvas, win } = this;
		if (!canvas || !win) return null;
		const r = canvas.getBoundingClientRect();
		const init: MouseEventInit = { clientX: r.left + cx, clientY: r.top + cy, screenX: r.left + cx, screenY: r.top + cy, bubbles: true, cancelable: true, view: win, buttons: 0 };
		canvas.dispatchEvent(new win.MouseEvent('mousemove', init));
		const p = await eda.pcb_SelectControl.getCurrentMousePosition();
		return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? [p.x, p.y] : null;
	}

	/** 把编辑器的鼠标位置恢复到真实鼠标处（合成探测会改变悬停状态） */
	private async restore(): Promise<void> {
		const { canvas, lastMouse } = this;
		if (!canvas || !lastMouse) return;
		if (lastMouse.x < 0 || lastMouse.y < 0 || lastMouse.x > canvas.clientWidth || lastMouse.y > canvas.clientHeight) return;
		await this.probe(lastMouse.x, lastMouse.y);
	}

	/** 多点探测 + 最小二乘，得到完整视图变换。鼠标按键按下时不探测（避免干扰拖动/布线）。 */
	async measure(): Promise<ViewTransform | null> {
		const { canvas } = this;
		if (!canvas || this.measuring || !this.visible) return this.view;
		if (this.buttons) {
			this.schedule(120);
			return this.view;
		}
		this.measuring = true;
		try {
			const W = canvas.clientWidth;
			const H = canvas.clientHeight;
			const s: Array<[number, number, number, number]> = [];
			for (const [fx, fy] of MEASURE_POINTS) {
				const cx = Math.round(W * fx);
				const cy = Math.round(H * fy);
				const p = await this.probe(cx, cy);
				if (p) s.push([cx, cy, p[0], p[1]]);
			}
			await this.restore();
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
			const prev = this.view;
			this.view = next;
			if (!prev || Math.abs(prev.m - next.m) > 1e-6 * next.m || Math.abs(prev.ax - next.ax) > 0.05 * next.m || Math.abs(prev.ay - next.ay) > 0.05 * next.m) this.onChange?.();
			return next;
		}
		catch {
			return this.view;
		}
		finally {
			this.measuring = false;
		}
	}

	/** 拖动（含右键平移）过程中：缩放不变，用真实鼠标位置的单点读数更新平移量 */
	private async trackDrag(): Promise<void> {
		const { view, lastMouse } = this;
		if (!view || !lastMouse || this.measuring) return;
		try {
			const p = await eda.pcb_SelectControl.getCurrentMousePosition();
			if (!p) return;
			const tol = Math.max(2.5 * view.m, 1.5 * this.residual);
			const ax = p.x - view.m * lastMouse.x;
			const ay = p.y + view.m * lastMouse.y;
			// 视图静止（例如在拖动器件）时读数与当前变换一致，不更新，避免栅格吸附造成的抖动
			if (Math.abs(ax - view.ax) > tol || Math.abs(ay - view.ay) > tol) {
				this.view = { m: view.m, ax, ay };
				this.onChange?.();
			}
		}
		catch { /* ignore */ }
	}

	private async passiveCheck(): Promise<void> {
		const { view, lastMouse } = this;
		if (!view || !lastMouse || this.measuring || this.buttons) return;
		try {
			const p = await eda.pcb_SelectControl.getCurrentMousePosition();
			if (!p) return;
			const tol = Math.max(2.5 * view.m, 1.5 * this.residual);
			if (Math.abs(view.ax + view.m * lastMouse.x - p.x) > tol || Math.abs(view.ay - view.m * lastMouse.y - p.y) > tol) void this.measure();
		}
		catch { /* ignore */ }
	}

	/** 空闲时在原位重发一次鼠标位置，检查视图是否被键盘/菜单改变 */
	private async idleCheck(): Promise<void> {
		const { canvas, view } = this;
		if (!canvas || !this.visible || this.measuring || this.buttons) return;
		if (!view) {
			void this.measure();
			return;
		}
		if (performance.now() - this.lastRealEvent < 300) return;
		// 只在真实鼠标停在画布内时原位重发；鼠标不在画布上时不探测，等它回来后由 passiveCheck 核对
		const pt = this.lastMouse;
		if (!pt || pt.x < 0 || pt.y < 0 || pt.x > canvas.clientWidth || pt.y > canvas.clientHeight) return;
		this.measuring = true;
		let moved = false;
		try {
			const p = await this.probe(pt.x, pt.y);
			if (p) {
				const tol = Math.max(2.5 * view.m, 1.5 * this.residual);
				moved = Math.abs(view.ax + view.m * pt.x - p[0]) > tol || Math.abs(view.ay - view.m * pt.y - p[1]) > tol;
			}
		}
		catch { /* ignore */ }
		finally {
			this.measuring = false;
		}
		if (moved) void this.measure();
	}

	/** 板坐标（mm）→ 画布 CSS 像素 */
	toScreen(xMm: number, yMm: number): [number, number] {
		const v = this.view!;
		return [(xMm / 0.0254 - v.ax) / v.m, (v.ay - yMm / 0.0254) / v.m];
	}

	/** 每 mm 多少 CSS 像素 */
	get pxPerMm(): number {
		return this.view ? 1 / (0.0254 * this.view.m) : 0;
	}
}
