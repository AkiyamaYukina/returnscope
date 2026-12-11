/** 计算引擎：优先用内联 Blob Worker；被 CSP 等拦截时回退到主线程（逐网络让出事件循环） */
import type { AnalyzeOptions, NetAnalysis } from '../../../core/src/analyze.ts';
import type { BoardModel } from '../../../core/src/board.ts';
import { handle, type FixReport, type Reply, type Request, type ScanRow } from './engine-core.ts';
import type { OptimizeOptions } from '../../../core/src/optimize.ts';
import { WORKER_SRC } from '../generated/worker-src.ts';

type DistOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type Pending = { resolve: (r: Reply) => void; reject: (e: Error) => void; onProgress?: (r: Extract<Reply, { type: 'progress' }>) => void };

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
				// Worker 无法运行（例如宿主 CSP 禁止 blob: 脚本）：回退主线程并让调用方重试
				this.worker = null;
				this.mode = 'main';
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
		if (r.type === 'progress') {
			p.onProgress?.(r);
			return;
		}
		this.pending.delete(r.id);
		if (r.type === 'error') p.reject(new Error(r.message));
		else p.resolve(r);
	}

	private call(m: DistOmit<Request, 'id'>, onProgress?: Pending['onProgress']): Promise<Reply> {
		const id = ++this.seq;
		const req = { ...m, id } as Request;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject, onProgress });
			if (this.worker) this.worker.postMessage(req);
			else {
				setTimeout(() => {
					void handle(req, (r) => this.dispatch(r), () => new Promise((res) => setTimeout(res, 0)));
				}, 0);
			}
		});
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

	async setBoard(board: BoardModel): Promise<string[]> {
		this.lastBoard = board;
		const r = await this.retry(() => this.call({ type: 'setBoard', board }));
		return r.type === 'ok' ? r.nets : [];
	}

	async analyze(net: string, opts: AnalyzeOptions): Promise<NetAnalysis> {
		const r = await this.retry(async () => {
			if (!this.worker && this.lastBoard && this.mode === 'main') await this.call({ type: 'setBoard', board: this.lastBoard });
			return this.call({ type: 'analyze', net, opts });
		});
		if (r.type !== 'result') throw new Error('分析失败');
		return r.result;
	}

	/** 修复建议：在后台搜索补电容/缝合过孔的位置并复算 ΔL（一个网络约 1–4 s） */
	async optimize(net: string, opts: OptimizeOptions): Promise<FixReport> {
		const r = await this.retry(async () => {
			if (!this.worker && this.lastBoard && this.mode === 'main') await this.call({ type: 'setBoard', board: this.lastBoard });
			return this.call({ type: 'optimize', net, opts });
		});
		if (r.type !== 'fixResult') throw new Error('修复建议失败');
		return r.report;
	}

	async scan(opts: AnalyzeOptions, onProgress: (done: number, total: number, net: string, row?: ScanRow) => void, nets?: string[]): Promise<ScanRow[]> {
		const r = await this.retry(() => this.call({ type: 'scan', nets, opts }, (p) => onProgress(p.done, p.total, p.net, p.row)));
		return r.type === 'scanResult' ? r.rows : [];
	}
}
