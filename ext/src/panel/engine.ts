/** 计算引擎：优先用内联 Blob Worker；被 CSP 等拦截时回退到主线程（每个请求单独排进事件循环） */
import type { AnalyzeOptions, NetAnalysis } from '../../../core/src/analyze.ts';
import type { BoardModel } from '../../../core/src/board.ts';
import { handle, type FixReport, type Reply, type Request, type ScanRow } from './engine-core.ts';
import type { OptimizeOptions } from '../../../core/src/optimize.ts';
import { WORKER_SRC } from '../generated/worker-src.ts';

type DistOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type Pending = { resolve: (r: Reply) => void; reject: (e: Error) => void };

export class Engine {
	private worker: Worker | null = null;
	private seq = 0;
	private pending = new Map<number, Pending>();
	mode: 'worker' | 'main' = 'main';

	constructor(useWorker = true) {
		if (!useWorker || typeof Worker === 'undefined' || !WORKER_SRC) return;
		try {
			const url = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }));
			this.worker = new Worker(url);
			this.worker.onmessage = (ev: MessageEvent<Reply>) => this.dispatch(ev.data);
			this.worker.onerror = () => {
				// Worker 无法运行（例如宿主 CSP 禁止 blob: 脚本）：回退主线程并让调用方重试（先把板子补发给主线程）
				this.worker = null;
				this.mode = 'main';
				this.lostWorker = true;
				for (const [, p] of this.pending) p.reject(new Error('worker-failed'));
				this.pending.clear();
			};
			this.mode = 'worker';
		}
		catch {
			this.worker = null;
		}
	}

	private dispatch(r: Reply): void {
		const p = this.pending.get(r.id);
		if (!p) return;
		this.pending.delete(r.id);
		if (r.type === 'error') p.reject(new Error(r.message));
		else p.resolve(r);
	}

	private call(m: DistOmit<Request, 'id'>): Promise<Reply> {
		if (this.disposed) return Promise.reject(new Error('engine-disposed'));
		const id = ++this.seq;
		const req = { ...m, id } as Request;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			if (this.worker) this.worker.postMessage(req);
			else {
				// 主线程回退：每个请求单独排进事件循环，界面在请求之间能响应
				setTimeout(() => {
					if (!this.disposed) void handle(req, (r) => this.dispatch(r));
				}, 0);
			}
		});
	}

	private disposed = false;

	/** 关掉回流透视时释放后台线程；未完成的请求以 engine-disposed 结束 */
	dispose(): void {
		this.disposed = true;
		this.worker?.terminate();
		this.worker = null;
		for (const [, p] of this.pending) p.reject(new Error('engine-disposed'));
		this.pending.clear();
	}

	private async retry<T>(fn: () => Promise<T>): Promise<T> {
		try {
			return await fn();
		}
		catch (e) {
			if ((e as Error).message === 'worker-failed') return fn();
			throw e;
		}
	}

	private lastBoard: BoardModel | null = null;
	private nets: string[] = [];
	/** Worker 中途失效：板子只发给了它，主线程那份还没有 */
	private lostWorker = false;

	private async ensureBoard(): Promise<void> {
		if (!this.lostWorker || !this.lastBoard) return;
		this.lostWorker = false;
		await this.call({ type: 'setBoard', board: this.lastBoard });
	}

	async setBoard(board: BoardModel): Promise<string[]> {
		this.lastBoard = board;
		const r = await this.retry(() => this.call({ type: 'setBoard', board }));
		this.nets = r.type === 'ok' ? r.nets : [];
		return this.nets;
	}

	async analyze(net: string, opts: AnalyzeOptions): Promise<NetAnalysis> {
		const r = await this.retry(async () => {
			await this.ensureBoard();
			return this.call({ type: 'analyze', net, opts });
		});
		if (r.type !== 'result') throw new Error('分析失败');
		return r.result;
	}

	/** 修复建议：在后台搜索补电容/缝合过孔的位置并复算 ΔL（一个网络约 1–4 s） */
	async optimize(net: string, opts: OptimizeOptions): Promise<FixReport> {
		const r = await this.retry(async () => {
			await this.ensureBoard();
			return this.call({ type: 'optimize', net, opts });
		});
		if (r.type !== 'fixResult') throw new Error('修复建议失败');
		return r.report;
	}

	/**
	 * 全板体检：逐网络请求（见 engine-core.ts），其他请求可以插在两个网络之间；
	 * stop() 返回 true 时在下一个网络前停下，返回已完成的行。
	 */
	async scan(opts: AnalyzeOptions, onProgress: (done: number, total: number, net: string, row: ScanRow) => void, nets?: string[], stop?: () => boolean): Promise<ScanRow[]> {
		const list = nets ?? this.nets;
		const rows: ScanRow[] = [];
		for (let k = 0; k < list.length; k++) {
			if (stop?.()) break;
			const r = await this.retry(async () => {
				await this.ensureBoard();
				return this.call({ type: 'scanOne', net: list[k], opts });
			});
			if (r.type !== 'scanRow') continue;
			rows.push(r.row);
			onProgress(k + 1, list.length, list[k], r.row);
		}
		return rows;
	}
}
