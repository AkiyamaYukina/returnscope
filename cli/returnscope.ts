#!/usr/bin/env node
/**
 * 回流透视命令行：不开编辑器，直接读嘉立创EDA 专业版工程做全板回流体检，输出 JSON / HTML / Markdown 报告。
 * 需要 Node.js ≥ 22.18（直接运行 TypeScript 源码）。用法见 --help。
 */
import fs from 'node:fs';
import { analyzeNet } from '../core/src/analyze.ts';
import { loadBoard } from './load.ts';
import { TOOL, htmlReport, markdownSummary, rowOf, scanBoard, textSummary } from './report.ts';
import { DEFAULT_WAVE, emissionSpectrum, spectrumVerdict, type Waveform } from '../core/src/spectrum.ts';

const HELP = `回流透视 ReturnScope ${TOOL.version} —— PCB 回流体检（命令行）

用法：node cli/returnscope.ts <工程> [选项]

  <工程>                 嘉立创EDA 专业版工程 .epro2（或解压出的 .epru），也可以是板模型 .json

选项：
  --pcb <名称|uuid>      工程里有多块 PCB 时指定哪一块（缺省第一块）
  --net <网络>           只分析这条网络（可重复），打印问题与改法；缺省做全板体检
  --nodes <n>            网格节点数（缺省：全板体检 80，单条网络 128）
  --detail <n>           报告里按 128 节点精算并展开的最差网络条数（缺省 10）
  --json <文件>          写 JSON 报告
  --html <文件>          写 HTML 报告（自包含，可直接发给别人看）
  --summary <文件>       追加 Markdown 摘要（GitHub Actions 里传 $GITHUB_STEP_SUMMARY）
  --fail-on <bad|warn>   有"较差"（或"一般"及更差）的网络时以退出码 1 结束，给 CI 用
  --clock <MHz>          辐射估算假设的信号基频（缺省 50）
  --rise <ns>            上升时间（缺省 1）
  --current <mA>         电流峰值（缺省 1）
  --quiet                不打印进度
  -h, --help             显示本帮助

示例：
  node cli/returnscope.ts 我的板.epro2 --html 报告.html
  node cli/returnscope.ts 我的板.epro2 --net USB_DP --net USB_DM
  node cli/returnscope.ts 我的板.epro2 --json out.json --fail-on bad
`;

function parseArgs(argv: string[]): { file?: string; opts: Record<string, string[]> } {
	const opts: Record<string, string[]> = {};
	let file: string | undefined;
	for (let k = 0; k < argv.length; k++) {
		const a = argv[k];
		if (a === '-h' || a === '--help' || a === '--quiet') opts[a.replace(/^-+/, '')] = ['1'];
		else if (a.startsWith('--')) {
			const key = a.slice(2);
			const v = argv[++k];
			if (v === undefined) throw new Error(`选项 ${a} 缺少值`);
			(opts[key] ??= []).push(v);
		}
		else if (!file) file = a;
		else throw new Error(`多余的参数：${a}`);
	}
	return { file, opts };
}

function main(): number {
	let args: ReturnType<typeof parseArgs>;
	try {
		args = parseArgs(process.argv.slice(2));
	}
	catch (e) {
		console.error(`${(e as Error).message}\n\n${HELP}`);
		return 2;
	}
	const { file, opts } = args;
	if (opts.h || opts.help || !file) {
		console.log(HELP);
		return file || opts.h || opts.help ? 0 : 2;
	}
	const one = (k: string): string | undefined => opts[k]?.[opts[k].length - 1];
	const quiet = !!opts.quiet;
	const num = (k: string, scale: number, dflt: number): number => {
		const v = one(k);
		if (v === undefined) return dflt;
		const n = Number(v);
		if (!(n > 0)) throw new Error(`--${k} 要一个正数`);
		return n * scale;
	};
	let wave: Waveform;
	try {
		wave = { f0: num('clock', 1e6, DEFAULT_WAVE.f0), tr: num('rise', 1e-9, DEFAULT_WAVE.tr), ipk: num('current', 1e-3, DEFAULT_WAVE.ipk) };
	}
	catch (e) {
		console.error((e as Error).message);
		return 2;
	}
	let loaded: ReturnType<typeof loadBoard>;
	try {
		loaded = loadBoard(file, one('pcb'));
	}
	catch (e) {
		console.error(`读不了 ${file}：${(e as Error).message}`);
		return 2;
	}
	const { board, warnings, pcbs, origin } = loaded;
	if (!quiet) {
		console.error(`读取 ${board.name}：${board.stackup.copper.length} 层，走线 ${board.tracks.length}，过孔 ${board.vias.length}，焊盘 ${board.pads.length}，铜皮 ${board.areas.length}${pcbs.length > 1 ? `（工程里共 ${pcbs.length} 块 PCB：${pcbs.map((p) => p.name).join('、')}）` : ''}`);
		for (const w of warnings) console.error(`  提示：${w}`);
	}

	// 单条网络：打印结论、问题与改法
	if (opts.net?.length) {
		const nodes = Number(one('nodes') ?? 128);
		const rows = opts.net.map((net) => {
			const t = Date.now();
			const a = analyzeNet(board, net, { maxNodes: nodes });
			const r = rowOf(a, nodes, Date.now() - t, wave);
			const sp = emissionSpectrum(a.metrics, wave);
			console.log(`\n${r.verdict}  ${r.net}  ${r.summary}`);
			console.log(`  附加电感 ΔL ${r.deltaLnH?.toFixed(2) ?? '—'} nH，环路面积 ${r.loopAreaMm2?.toFixed(1) ?? '—'} mm²，用时 ${(r.ms / 1000).toFixed(1)} s`);
			if (sp.worst) console.log(`  辐射：${spectrumVerdict(sp)}`);
			r.issues.filter((i) => i.severity !== 'low').forEach((i, k) => console.log(`  ${k + 1}. ${i.title}（${i.severity === 'high' ? '严重' : '注意'}）@ (${(i.x - origin.x).toFixed(2)}, ${(i.y - origin.y).toFixed(2)}) mm：${i.message}\n     怎么改：${i.fix}`));
			return r;
		});
		if (one('json')) fs.writeFileSync(one('json')!, JSON.stringify({ tool: TOOL, board: board.name, rows }, null, 1));
		const fail = one('fail-on');
		return rows.some((r) => r.level === 'bad' || (fail === 'warn' && r.level === 'warn')) && fail ? 1 : 0;
	}

	// 全板体检
	let last = 0;
	const { report, details } = scanBoard(board, {
		maxNodes: Number(one('nodes') ?? 80),
		detail: Number(one('detail') ?? 10),
		wave,
		onProgress: (done, total, net) => {
			if (quiet || Date.now() - last < 1000) return;
			last = Date.now();
			console.error(`  体检 ${done}/${total} · ${net}`);
		},
	});
	report.board.file = file;
	report.warnings = warnings;
	console.log(textSummary(report));
	if (one('json')) fs.writeFileSync(one('json')!, JSON.stringify(report, null, 1));
	if (one('html')) fs.writeFileSync(one('html')!, htmlReport(report, details, origin));
	if (one('summary')) fs.appendFileSync(one('summary')!, `${markdownSummary(report)}\n`);
	const fail = one('fail-on');
	if (fail === 'bad' && report.counts.bad) return 1;
	if (fail === 'warn' && (report.counts.bad || report.counts.warn)) return 1;
	return 0;
}

process.exitCode = main();
