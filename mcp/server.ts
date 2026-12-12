#!/usr/bin/env node
/**
 * 回流透视 MCP 服务（stdio）：让 AI 客户端（Claude、Cursor 等）直接调用回流分析。
 * 工具：list_nets、analyze_return_path、scan_board、optimize_stitching；读嘉立创EDA 专业版工程（.epro2 / .epru）或板模型 JSON。
 * 协议：每行一条 JSON-RPC 2.0 消息（MCP stdio 传输）；不依赖第三方库。需要 Node.js ≥ 22.18。
 *
 * 客户端配置示例：{ "mcpServers": { "returnscope": { "command": "node", "args": ["<仓库路径>/mcp/server.ts"] } } }
 */
import fs from 'node:fs';
import readline from 'node:readline';
import { analyzeNet, listSignalNets } from '../core/src/analyze.ts';
import { CLASS_TAG, signalClass } from '../core/src/explain.ts';
import { optimizeNet } from '../core/src/optimize.ts';
import { loadBoard, type Loaded } from '../cli/load.ts';
import { TOOL, htmlReport, rowOf, scanBoard } from '../cli/report.ts';
import { DEFAULT_WAVE, emissionSpectrum, spectrumVerdict, type Waveform } from '../core/src/spectrum.ts';

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const project = { type: 'string', description: '嘉立创EDA 专业版工程文件的绝对路径（.epro2，或解压出的 .epru），也可以是板模型 .json' };
const pcb = { type: 'string', description: '工程里有多块 PCB 时指定 PCB 名称或 uuid（可省略，缺省第一块）' };
const waveProps = {
	clock_mhz: { type: 'number', description: '辐射估算：信号基频 MHz（缺省 50）' },
	rise_ns: { type: 'number', description: '辐射估算：上升时间 ns（缺省 1）' },
	current_ma: { type: 'number', description: '辐射估算：电流峰值 mA（缺省 1）' },
};
const waveOf = (args: Record<string, unknown>): Waveform => {
	const pos = (k: string, scale: number, d: number): number => {
		const v = Number(args[k]);
		return args[k] !== undefined && v > 0 ? v * scale : d;
	};
	return { f0: pos('clock_mhz', 1e6, DEFAULT_WAVE.f0), tr: pos('rise_ns', 1e-9, DEFAULT_WAVE.tr), ipk: pos('current_ma', 1e-3, DEFAULT_WAVE.ipk) };
};
const TOOLS = [
	{
		name: 'list_nets',
		title: '列出信号网络',
		description: '列出工程里可分析的信号网络，以及按网络名猜的类型（高速 / 低速 / 电源 / 信号）。',
		inputSchema: { type: 'object', properties: { project, pcb }, required: ['project'] },
	},
	{
		name: 'analyze_return_path',
		title: '分析一条网络的回流路径',
		description: '在参考平面上求解这条网络的高频回流电流分布，给出结论（优秀 / 良好 / 一般 / 较差）、附加环路电感 ΔL、环路面积，以及每个问题的位置、原因和带具体数字的改法（跨分割、换层缺回流通道、贴边、下方没铜等）；再按给定的信号（缺省 50 MHz 方波、上升 1 ns、峰值 1 mA）估算各次谐波的辐射，对照 CISPR 32 B 类 3 m 限值。坐标单位 mm，相对编辑器画布原点。',
		inputSchema: { type: 'object', properties: { project, pcb, net: { type: 'string', description: '网络名，例如 USB_DP、CLK' }, ...waveProps }, required: ['project', 'net'] },
	},
	{
		name: 'scan_board',
		title: '全板回流体检',
		description: '把整块板的每条信号网络都算一遍（高频极限），按严重程度排序，返回各结论的数量和最需要先看的网络；可选写出自包含的 HTML 报告。4 层小板几秒，8 层 370 条网络约 10 分钟（会发进度通知）；只关心几条网络时用 nets 缩小范围。',
		inputSchema: { type: 'object', properties: { project, pcb, nets: { type: 'array', items: { type: 'string' }, description: '可选：只查这些网络' }, top: { type: 'number', description: '返回最差的前几条（缺省 15）' }, html: { type: 'string', description: '可选：HTML 报告的输出路径' } }, required: ['project'] },
	},
	{
		name: 'optimize_stitching',
		title: '自动找换层处的修复位置',
		description: '针对这条网络的回流问题自动找修复位置：换层处在过孔附近补缝合过孔（同网络平面）或 0402 去耦电容（不同网络平面）；走线跨过电源岛之间的缝时在跨缝处补 0402 跨接电容。逐个用求解器复算，返回建议放置的元件、位置（mm，相对画布原点）与 ΔL 改善。只给建议，不修改工程。',
		inputSchema: { type: 'object', properties: { project, pcb, net: { type: 'string', description: '网络名' } }, required: ['project', 'net'] },
	},
];

/** 读过的板子按文件与修改时间缓存 */
const boards = new Map<string, Loaded>();
function board(args: Record<string, unknown>): Loaded {
	const file = String(args.project ?? '');
	if (!file) throw new Error('缺少 project（工程文件路径）');
	const key = `${file}|${fs.statSync(file).mtimeMs}|${String(args.pcb ?? '')}`;
	let b = boards.get(key);
	if (!b) {
		b = loadBoard(file, args.pcb ? String(args.pcb) : undefined);
		boards.set(key, b);
	}
	return b;
}

const f = (v: number | undefined, d = 2): string => (v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(d));

function callTool(name: string, args: Record<string, unknown>, progress?: (done: number, total: number, net: string) => void): { text: string; data: unknown } {
	const L = board(args);
	const at = (x: number, y: number): { x: number; y: number } => ({ x: +(x - L.origin.x).toFixed(3), y: +(y - L.origin.y).toFixed(3) });
	if (name === 'list_nets') {
		const nets = listSignalNets(L.board).map((n) => ({ net: n, class: signalClass(n), classLabel: CLASS_TAG[signalClass(n)]?.text ?? '' }));
		return { text: `${L.board.name}：${nets.length} 条信号网络\n${nets.map((n) => `${n.net}（${n.classLabel}）`).join('、')}`, data: { board: L.board.name, nets } };
	}
	if (name === 'analyze_return_path') {
		const net = String(args.net ?? '');
		const t = Date.now();
		const a = analyzeNet(L.board, net, { maxNodes: 128 });
		const wave = waveOf(args);
		const r = rowOf(a, 128, Date.now() - t, wave);
		const sp = emissionSpectrum(a.metrics, wave);
		const issues = r.issues.map((i) => ({ ...i, ...at(i.x, i.y) }));
		const text = [
			`${r.net}：${r.verdict}（${CLASS_TAG[r.class]?.text ?? ''}）—— ${r.summary}`,
			`附加环路电感 ΔL ${f(r.deltaLnH)} nH，环路面积 ${f(r.loopAreaMm2, 1)} mm²`,
			sp.worst ? `辐射估算：${spectrumVerdict(sp)}` : '',
			`参考平面：${a.refs.map((x) => `${x.layerName} → ${x.refs.map((y) => `${y.name}${y.net ? `（${y.net}）` : ''} ${Math.round(y.fraction * 100)}%`).join(' + ')}`).join('；') || '无'}`,
			...issues.filter((i) => i.severity !== 'low').map((i, k) => `${k + 1}. ${i.title}（${i.severity === 'high' ? '严重' : '注意'}）@ (${i.x}, ${i.y}) mm：${i.message}。怎么改：${i.fix}`),
			...a.warnings.filter((w) => !w.startsWith('网格')).map((w) => `提示：${w}`),
		].filter(Boolean).join('\n');
		const harmonics = sp.lines.map((l) => ({ mhz: +(l.f / 1e6).toFixed(3), n: l.n, currentMa: +(l.current * 1e3).toPrecision(3), dBuVm: +l.e.toFixed(1), limit: l.limit, marginDb: +l.margin.toFixed(1) }));
		return { text, data: { ...r, issues, refs: a.refs, warnings: a.warnings, wave: { clockMHz: wave.f0 / 1e6, riseNs: wave.tr * 1e9, currentMa: wave.ipk * 1e3 }, harmonics } };
	}
	if (name === 'scan_board') {
		const nets = Array.isArray(args.nets) ? args.nets.map(String) : undefined;
		const { report, details } = scanBoard(L.board, { nets, onProgress: progress });
		report.board.file = L.file;
		report.warnings = L.warnings;
		if (args.html) fs.writeFileSync(String(args.html), htmlReport(report, details, L.origin));
		const top = Number(args.top ?? 15);
		const worst = report.rows.filter((r) => r.level === 'bad' || r.level === 'warn').slice(0, top);
		const c = report.counts;
		const text = [
			`${report.board.name}：${report.board.layers.length} 层，${report.board.signalNets} 条信号网络，用时 ${(report.ms / 1000).toFixed(1)} s`,
			`较差 ${c.bad}、一般 ${c.warn}、良好 ${c.ok}、优秀 ${c.good}${c.na ? `、无法评估 ${c.na}` : ''}`,
			...worst.map((r) => `${r.verdict} ${r.net}（ΔL ${f(r.deltaLnH)} nH）：${r.issues[0] ? `${r.issues[0].title}：${r.issues[0].message}` : r.summary}`),
			args.html ? `HTML 报告已写到 ${String(args.html)}` : '',
		].filter(Boolean).join('\n');
		return { text, data: { counts: c, worst: worst.map((r) => ({ ...r, issues: r.issues.map((i) => ({ ...i, ...at(i.x, i.y) })) })), ms: report.ms } };
	}
	if (name === 'optimize_stitching') {
		const net = String(args.net ?? '');
		const r = optimizeNet(L.board, net, { maxNodes: 128 });
		const fixes: Record<string, unknown>[] = [];
		const lines: string[] = [];
		r.fixes.forEach((x, k) => {
			const common = { distanceMm: x.distanceMm, deltaLBefore: x.deltaLBefore, deltaLAfter: x.deltaLAfter };
			if (x.kind === 'cap') {
				const pads = x.pads.map((p) => ({ net: p.net, ...at(p.x, p.y) }));
				const center = at(x.x, x.y);
				const side = x.layer === 2 ? '底层' : '顶层';
				fixes.push({ kind: 'cap', role: x.at.kind === 'split-crossing' ? 'bridge' : 'decoupling', part: '0402 100nF', layer: side, center, rotation: x.rotation, pads, vias: x.vias.map((v) => ({ net: v.net, ...at(v.x, v.y), diameter: v.diameter, drill: v.drill })), ...common });
				lines.push(`${k + 1}. 0402 100nF ${x.at.kind === 'split-crossing' ? '跨接' : ''}电容，${side}，中心 (${center.x}, ${center.y}) mm，焊盘 ${pads.map((p) => `${p.net} (${p.x}, ${p.y})`).join('，')}，${x.at.kind === 'split-crossing' ? '跨在缝上，离跨缝处' : '离换层过孔'} ${f(x.distanceMm)} mm`);
			}
			else {
				const p = at(x.x, x.y);
				fixes.push({ kind: 'via', net: x.net, ...p, diameter: x.diameter, drill: x.drill, ...common });
				lines.push(`${k + 1}. ${x.net} 过孔 (${p.x}, ${p.y}) mm，孔径 ${x.drill} / 外径 ${x.diameter} mm，离换层过孔 ${f(x.distanceMm)} mm`);
			}
		});
		const text = !r.fixes.length
			? `${net}：附近没找到能改善的位置${r.skipped[0] ? `（${r.skipped[0].reason}）` : ''}`
			: [`${net}：补 ${r.fixes.length} 处后 ΔL ${f(r.before)} → ${f(r.after)} nH（只是建议，工程没有改）`, ...lines].join('\n');
		return { text, data: { net, before: r.before, after: r.after, fixes, skipped: r.skipped } };
	}
	throw new Error(`没有这个工具：${name}`);
}

function send(msg: unknown): void {
	process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function handle(msg: { id?: number | string; method?: string; params?: Record<string, unknown> }): void {
	const { id, method, params } = msg;
	if (id === undefined) return; // 通知（notifications/initialized 等）不用回
	try {
		if (method === 'initialize') {
			const want = String(params?.protocolVersion ?? '');
			send({ jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOLS.includes(want) ? want : PROTOCOLS[0], capabilities: { tools: {} }, serverInfo: { name: TOOL.name, title: '回流透视 ReturnScope', version: TOOL.version }, instructions: '读嘉立创EDA 专业版工程做 PCB 回流分析。先用 list_nets 看有哪些网络，analyze_return_path 看单条网络的结论与改法，scan_board 做全板体检，optimize_stitching 找换层处补电容 / 地过孔的位置。结论与数字都来自求解器，不要自己编。' } });
		}
		else if (method === 'ping') send({ jsonrpc: '2.0', id, result: {} });
		else if (method === 'tools/list') send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
		else if (method === 'tools/call') {
			const name = String(params?.name ?? '');
			try {
				const token = (params?._meta as { progressToken?: string | number } | undefined)?.progressToken;
				const progress = token === undefined ? undefined : (done: number, total: number, net: string): void => send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: done, total, message: `${done}/${total} ${net}` } });
				const r = callTool(name, (params?.arguments ?? {}) as Record<string, unknown>, progress);
				send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: r.text }], structuredContent: r.data as Record<string, unknown>, isError: false } });
			}
			catch (e) {
				send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `出错：${(e as Error).message}` }], isError: true } });
			}
		}
		else send({ jsonrpc: '2.0', id, error: { code: -32601, message: `不支持的方法：${method}` } });
	}
	catch (e) {
		send({ jsonrpc: '2.0', id, error: { code: -32603, message: (e as Error).message } });
	}
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
	if (!line.trim()) return;
	let msg: unknown;
	try {
		msg = JSON.parse(line);
	}
	catch {
		send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析失败' } });
		return;
	}
	for (const m of Array.isArray(msg) ? msg : [msg]) handle(m as Parameters<typeof handle>[0]);
});
