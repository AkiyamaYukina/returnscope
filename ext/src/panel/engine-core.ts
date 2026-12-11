/**
 * 计算协议（Worker 内与主线程回退共用）。
 *  setBoard → 缓存板模型并返回网络列表；analyze → 单网络分析；scan → 全板扫描（带进度）；
 *  optimize → 修复建议（补电容/缝合过孔并复算 ΔL），附带修复后的分析结果供预览
 */
import { analyzeNet, listSignalNets, type AnalyzeOptions, type IssueKind, type NetAnalysis } from '../../../core/src/analyze.ts';
import type { BoardModel } from '../../../core/src/board.ts';
import { optimizeNet, type Fix, type OptimizeOptions, type OptimizeResult } from '../../../core/src/optimize.ts';

export interface FixReport {
	net: string;
	before?: number;
	after?: number;
	fixes: Fix[];
	skipped: OptimizeResult['skipped'];
	/** 修复后的分析结果（按请求的频率） */
	analysis: NetAnalysis;
	ms: number;
}

export interface ScanRow {
	net: string;
	ok: boolean;
	deltaLnH?: number;
	loopAreaMm2?: number;
	detourMm: number;
	high: number;
	medium: number;
	low: number;
	top?: string;
	/** 问题位置（全板体检时标在画布上） */
	spots?: Array<{ kind: IssueKind; severity: 'high' | 'medium' | 'low'; x: number; y: number }>;
	ms: number;
}

export type Request =
	| { type: 'setBoard'; id: number; board: BoardModel }
	| { type: 'analyze'; id: number; net: string; opts: AnalyzeOptions }
	| { type: 'scan'; id: number; nets?: string[]; opts: AnalyzeOptions }
	| { type: 'optimize'; id: number; net: string; opts: OptimizeOptions };

export type Reply =
	| { type: 'ok'; id: number; nets: string[] }
	| { type: 'result'; id: number; result: NetAnalysis }
	| { type: 'progress'; id: number; done: number; total: number; net: string; row?: ScanRow }
	| { type: 'scanResult'; id: number; rows: ScanRow[] }
	| { type: 'fixResult'; id: number; report: FixReport }
	| { type: 'error'; id: number; message: string };

let board: BoardModel | null = null;
/** 同一板子内的分析缓存：换频率时直流解、高频解、ΔL 都可复用 */
let cache = new Map<string, unknown>();

export function transferablesOf(r: NetAnalysis): ArrayBuffer[] {
	const out: ArrayBuffer[] = [];
	for (const p of r.planes) {
		out.push(p.copper.buffer as ArrayBuffer, p.field.kxr.buffer as ArrayBuffer, p.field.kyr.buffer as ArrayBuffer, p.field.kxi.buffer as ArrayBuffer, p.field.kyi.buffer as ArrayBuffer, p.field.mag.buffer as ArrayBuffer);
	}
	return [...new Set(out)];
}

export async function handle(m: Request, post: (r: Reply, transfer?: ArrayBuffer[]) => void, yieldFn?: () => Promise<void>): Promise<void> {
	try {
		if (m.type === 'setBoard') {
			board = m.board;
			cache = new Map();
			post({ type: 'ok', id: m.id, nets: listSignalNets(board) });
		}
		else if (m.type === 'analyze') {
			if (!board) throw new Error('尚未载入板子');
			const result = analyzeNet(board, m.net, { ...m.opts, cache });
			post({ type: 'result', id: m.id, result }, transferablesOf(result));
		}
		else if (m.type === 'optimize') {
			if (!board) throw new Error('尚未载入板子');
			const r = optimizeNet(board, m.net, m.opts);
			// 修复本身按高频极限评估；预览用请求的频率重算一次
			const freq = m.opts.freq ?? Infinity;
			const analysis = Number.isFinite(freq) ? analyzeNet(r.board, m.net, { ...m.opts, freq }) : r.analysis;
			const report: FixReport = { net: m.net, before: r.before, after: r.after, fixes: r.fixes, skipped: r.skipped, analysis, ms: r.ms };
			post({ type: 'fixResult', id: m.id, report }, transferablesOf(analysis));
		}
		else if (m.type === 'scan') {
			if (!board) throw new Error('尚未载入板子');
			const nets = m.nets ?? listSignalNets(board);
			const rows: ScanRow[] = [];
			for (let k = 0; k < nets.length; k++) {
				const t0 = Date.now();
				let row: ScanRow;
				try {
					const r = analyzeNet(board, nets[k], m.opts);
					row = {
						net: nets[k],
						ok: r.ok,
						deltaLnH: r.metrics.deltaLnH,
						loopAreaMm2: r.metrics.loopAreaMm2,
						detourMm: r.metrics.detourMm,
						high: r.issues.filter((i) => i.severity === 'high').length,
						medium: r.issues.filter((i) => i.severity === 'medium').length,
						low: r.issues.filter((i) => i.severity === 'low').length,
						top: r.issues[0]?.message ?? r.warnings[0],
						spots: r.issues.map((i) => ({ kind: i.kind, severity: i.severity, x: i.x, y: i.y })),
						ms: Date.now() - t0,
					};
				}
				catch (e) {
					row = { net: nets[k], ok: false, detourMm: 0, high: 0, medium: 0, low: 0, top: `分析失败：${(e as Error).message}`, ms: Date.now() - t0 };
				}
				rows.push(row);
				post({ type: 'progress', id: m.id, done: k + 1, total: nets.length, net: nets[k], row });
				if (yieldFn) await yieldFn();
			}
			post({ type: 'scanResult', id: m.id, rows });
		}
	}
	catch (e) {
		post({ type: 'error', id: m.id, message: (e as Error)?.message ?? String(e) });
	}
}
