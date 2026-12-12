/**
 * 全板体检与报告：逐网络分析 → 结论（与插件同一套判定规则）→ JSON / HTML / Markdown。
 * 命令行工具、GitHub Action、MCP 服务共用。
 */
import { analyzeNet, listSignalNets, type NetAnalysis } from '../core/src/analyze.ts';
import type { BoardModel } from '../core/src/board.ts';
import { CLASS_TAG, DL_LEVEL, ISSUE_TEXT, SEV_WORD, VERDICT_COLOR, VERDICT_LABEL, esc, fixFor, levelFrom, signalClass, verdict, type SignalClass, type VerdictLevel } from '../core/src/explain.ts';
import { heatBitmap, logoMark } from '../core/src/viz.ts';
import { DEFAULT_WAVE, SPECTRUM_TIP_JS, emissionSpectrum, fmtCurrent, spectrumSvg, spectrumTableHtml, spectrumVerdict, type Waveform } from '../core/src/spectrum.ts';
import { encodePng } from './png.ts';

export const TOOL = { name: 'returnscope', version: '0.4.0' };

export interface IssueRow {
	kind: string;
	title: string;
	severity: 'high' | 'medium' | 'low';
	/** 数据坐标（mm） */
	x: number;
	y: number;
	message: string;
	fix: string;
}

export interface NetRow {
	net: string;
	level: VerdictLevel;
	/** 优秀 / 良好 / 一般 / 较差 / 无法评估 */
	verdict: string;
	summary: string;
	class: SignalClass;
	ok: boolean;
	deltaLnH?: number;
	loopAreaMm2?: number;
	/** 线缆共模辐射估算（100 MHz、每 mA，dBμV/m） */
	emiCm100MHzPerMa?: number;
	/** 按报告的信号假设（wave）估算的谐波辐射：最接近或超出 CISPR 32 B 类限值最多的一处 */
	emission?: { worstMHz: number; harmonic: number; marginDb: number; maxIpkMa: number };
	high: number;
	medium: number;
	low: number;
	issues: IssueRow[];
	/** 网格节点数（体检 80，精算 128） */
	maxNodes: number;
	ms: number;
}

export interface ScanReport {
	tool: typeof TOOL;
	board: { name: string; file?: string; layers: Array<{ id: number; name: string }>; thicknessMm: number; signalNets: number };
	freq: 'hf';
	rows: NetRow[];
	counts: Record<VerdictLevel, number>;
	thresholdsNh: typeof DL_LEVEL;
	/** 辐射估算假设的信号：基频 Hz、上升时间 s、电流峰值 A */
	wave: Waveform;
	warnings: string[];
	ms: number;
}

const RANK: Record<VerdictLevel, number> = { bad: 0, warn: 1, ok: 2, good: 3, na: 4 };
const CRANK: Record<SignalClass, number> = { fast: 0, other: 1, slow: 2, power: 3 };

export function rowOf(a: NetAnalysis, maxNodes: number, ms: number, wave: Waveform = DEFAULT_WAVE): NetRow {
	const v = verdict(a);
	const sp = emissionSpectrum(a.metrics, wave);
	const high = a.issues.filter((i) => i.severity === 'high').length;
	const medium = a.issues.filter((i) => i.severity === 'medium').length;
	return {
		net: a.net,
		level: v.level,
		verdict: v.level === 'na' ? '无法评估' : v.label,
		summary: v.summary,
		class: signalClass(a.net),
		ok: a.ok,
		deltaLnH: a.metrics.deltaLnH,
		loopAreaMm2: a.metrics.loopAreaMm2,
		emiCm100MHzPerMa: a.metrics.emiCm100MHzPerMa,
		emission: sp.worst ? { worstMHz: sp.worst.f / 1e6, harmonic: sp.worst.n, marginDb: +sp.worst.margin.toFixed(2), maxIpkMa: +(sp.maxIpk! * 1e3).toPrecision(3) } : undefined,
		high,
		medium,
		low: a.issues.length - high - medium,
		issues: a.issues.map((i) => ({ kind: i.kind, title: ISSUE_TEXT[i.kind]?.title ?? i.kind, severity: i.severity, x: i.x, y: i.y, message: i.message, fix: fixFor(i).replace(/"自动找修复位置"可以帮你找位置。/, '') })),
		maxNodes,
		ms,
	};
}

export function sortRows(rows: NetRow[]): NetRow[] {
	return [...rows].sort((p, q) => RANK[p.level] - RANK[q.level] || CRANK[p.class] - CRANK[q.class] || q.high - p.high || (q.deltaLnH ?? -1) - (p.deltaLnH ?? -1));
}

export interface ScanOptions {
	nets?: string[];
	/** 体检网格节点数，默认 80（与插件一致） */
	maxNodes?: number;
	/** 最差的前几条用 128 节点精算并保留完整分析（HTML 报告画图用），默认 10 */
	detail?: number;
	onProgress?: (done: number, total: number, net: string) => void;
	/** 辐射估算假设的信号，默认 50 MHz 方波、上升 1 ns、峰值 1 mA */
	wave?: Waveform;
}

/** 全板体检（高频极限）：返回报告与精算过的若干条完整分析 */
export function scanBoard(board: BoardModel, o: ScanOptions = {}): { report: ScanReport; details: NetAnalysis[] } {
	const t0 = Date.now();
	const nets = o.nets?.length ? o.nets : listSignalNets(board);
	const rows: NetRow[] = [];
	nets.forEach((net, k) => {
		const t = Date.now();
		try {
			rows.push(rowOf(analyzeNet(board, net, { maxNodes: o.maxNodes ?? 80 }), o.maxNodes ?? 80, Date.now() - t, o.wave));
		}
		catch (e) {
			rows.push({ net, level: 'na', verdict: '无法评估', summary: `分析失败：${(e as Error).message}`, class: signalClass(net), ok: false, high: 0, medium: 0, low: 0, issues: [], maxNodes: o.maxNodes ?? 80, ms: Date.now() - t });
		}
		o.onProgress?.(k + 1, nets.length, net);
	});
	// 复核：判为"较差"的全部、加上最差的前几条，按 128 节点（与控制条缺省精度相同）重算并写回。
	// 80 节点在介质很薄的多层板上格子比介质还粗，ΔL 会算大（8 层板上见过 3.4 → 1.8 nH），较差的结论要用细网格确认
	const fine = new Map<string, NetAnalysis>();
	const nDetail = o.detail ?? 10;
	const top = (): NetRow[] => sortRows(rows).filter((r) => r.level === 'bad' || r.level === 'warn').slice(0, nDetail);
	if ((o.maxNodes ?? 80) < 128) {
		const todo = new Set([...rows.filter((r) => r.level === 'bad').slice(0, 60), ...top()].map((r) => r.net));
		let k = 0;
		const recheck = (net: string): void => {
			const t = Date.now();
			const a = analyzeNet(board, net, { maxNodes: 128 });
			fine.set(net, a);
			rows[rows.findIndex((x) => x.net === net)] = rowOf(a, 128, Date.now() - t, o.wave);
			o.onProgress?.(nets.length + ++k, nets.length + todo.size, `${net}（复核）`);
		};
		for (const net of todo) recheck(net);
		// 复核后排名会变：新进前几条的也按细网格算
		for (const r of top()) {
			if (fine.has(r.net)) continue;
			todo.add(r.net);
			recheck(r.net);
		}
	}
	const details: NetAnalysis[] = top().map((r) => fine.get(r.net) ?? analyzeNet(board, r.net, { maxNodes: 128 }));
	const counts: Record<VerdictLevel, number> = { bad: 0, warn: 0, ok: 0, good: 0, na: 0 };
	for (const r of rows) counts[r.level]++;
	const report: ScanReport = {
		tool: TOOL,
		board: { name: board.name ?? 'PCB', layers: board.stackup.copper.map((c) => ({ id: c.id, name: c.name })), thicknessMm: board.stackup.totalThickness, signalNets: nets.length },
		freq: 'hf',
		rows: sortRows(rows),
		counts,
		thresholdsNh: DL_LEVEL,
		wave: o.wave ?? DEFAULT_WAVE,
		warnings: [],
		ms: Date.now() - t0,
	};
	return { report, details };
}

const f = (v: number | undefined, d = 2): string => (v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(d));

/** 终端里的摘要 */
export function textSummary(rep: ScanReport, top = 15): string {
	const c = rep.counts;
	const lines = [
		`${rep.board.name}：${rep.board.layers.length} 层，${rep.board.signalNets} 条信号网络，用时 ${(rep.ms / 1000).toFixed(1)} s`,
		`较差 ${c.bad}  一般 ${c.warn}  良好 ${c.ok}  优秀 ${c.good}${c.na ? `  无法评估 ${c.na}` : ''}`,
	];
	const worst = rep.rows.filter((r) => r.level === 'bad' || r.level === 'warn').slice(0, top);
	if (worst.length) {
		lines.push('', '最需要先看的网络：');
		for (const r of worst) lines.push(`  ${r.verdict}  ${r.net.padEnd(24)} ΔL ${f(r.deltaLnH).padStart(6)} nH  ${r.issues[0] ? `${r.issues[0].title}：${r.issues[0].message}` : r.summary}`);
	}
	return lines.join('\n');
}

/** GitHub 作业摘要（Markdown） */
export function markdownSummary(rep: ScanReport, top = 15): string {
	const c = rep.counts;
	const rows = rep.rows.filter((r) => r.level === 'bad' || r.level === 'warn').slice(0, top);
	return [
		`## 回流透视：${esc(rep.board.name)}`,
		'',
		`${rep.board.layers.length} 层 · ${rep.board.signalNets} 条信号网络 · 高频极限 · 用时 ${(rep.ms / 1000).toFixed(1)} s`,
		'',
		`| 较差 | 一般 | 良好 | 优秀 | 无法评估 |`,
		`|---|---|---|---|---|`,
		`| ${c.bad} | ${c.warn} | ${c.ok} | ${c.good} | ${c.na} |`,
		'',
		...(rows.length
			? ['### 最需要先看的网络', '', '| 结论 | 网络 | 类型 | ΔL (nH) | 首要问题 |', '|---|---|---|---|---|', ...rows.map((r) => `| ${r.verdict} | \`${r.net}\` | ${CLASS_TAG[r.class]?.text ?? ''} | ${f(r.deltaLnH)} | ${r.issues[0] ? `${r.issues[0].title}：${r.issues[0].message}` : r.summary} |`)]
			: ['没有"较差"或"一般"的网络。']),
		'',
		`ΔL 分档：< ${DL_LEVEL.ok} nH 优秀，< ${DL_LEVEL.warn} 良好，< ${DL_LEVEL.bad} 一般，≥ ${DL_LEVEL.bad} 较差；有严重问题直接判较差，低速与电源走线最高判一般。`,
	].join('\n');
}

/** 一条网络的回流图：热力图（PNG）+ 走线与问题编号（SVG），单位 mm */
function netFigure(a: NetAnalysis): string {
	if (!a.grid.nx || !a.planes.length) return '';
	let plane = 0;
	a.planes.forEach((p, i) => {
		if (p.returnPathMm > a.planes[plane].returnPathMm) plane = i;
	});
	const bm = heatBitmap(a, plane, 'panel');
	if (!bm) return '';
	const png = encodePng(bm.w, bm.h, bm.data).toString('base64');
	const g = a.grid;
	const W = (g.nx - 1) * g.d;
	const H = (g.ny - 1) * g.d;
	const Y = (y: number): number => g.y0 + H - y;
	const s = Math.max(W, H) / 120;
	const traces = a.traces.filter((t) => t.current).map((t) => `<line x1="${(t.x1 - g.x0).toFixed(3)}" y1="${Y(t.y1).toFixed(3)}" x2="${(t.x2 - g.x0).toFixed(3)}" y2="${Y(t.y2).toFixed(3)}"/>`).join('');
	const marks = a.issues.map((iss, i) => (iss.severity === 'low' ? '' : `<g transform="translate(${(iss.x - g.x0).toFixed(3)} ${Y(iss.y).toFixed(3)})"><circle r="${(2.2 * s).toFixed(3)}" fill="${iss.severity === 'high' ? '#ff4757' : '#ffa502'}" stroke="#000" stroke-width="${(0.3 * s).toFixed(3)}"/><text font-size="${(2.6 * s).toFixed(3)}" text-anchor="middle" dy="${(0.95 * s).toFixed(3)}" fill="#111" font-weight="700">${i + 1}</text></g>`)).join('');
	const p = a.planes[plane];
	return `<figure class="fig"><div class="img"><img src="data:image/png;base64,${png}" alt=""><svg viewBox="0 0 ${W.toFixed(3)} ${H.toFixed(3)}" preserveAspectRatio="none"><g stroke="#fff" stroke-width="${(0.5 * s).toFixed(3)}" stroke-linecap="round" opacity=".9">${traces}</g>${marks}</svg></div><figcaption>${esc(p.name)}${p.net ? `（${esc(p.net)}）` : ''} 上的高频回流：越亮越集中，白线是信号走线，圆点是问题位置（编号同下表）</figcaption></figure>`;
}

/** 自包含的 HTML 报告（不依赖网络） */
export function htmlReport(rep: ScanReport, details: NetAnalysis[], origin = { x: 0, y: 0 }): string {
	const c = rep.counts;
	const chip = (l: VerdictLevel, n: number): string => `<span class="chip" style="background:${VERDICT_COLOR[l]}">${l === 'na' ? '无法评估' : VERDICT_LABEL[l]} ${n}</span>`;
	const pos = (x: number, y: number): string => `(${(x - origin.x).toFixed(2)}, ${(y - origin.y).toFixed(2)})`;
	const rowHtml = (r: NetRow): string => `<tr><td>${chip(r.level, 0).replace(/ 0<\/span>$/, '</span>')}</td><td class="net"><a href="#n-${encodeURIComponent(r.net)}">${esc(r.net)}</a></td><td>${CLASS_TAG[r.class]?.text ?? ''}</td><td class="num">${f(r.deltaLnH)}</td><td class="num">${f(r.loopAreaMm2, 1)}</td><td class="msg">${esc(r.issues[0] ? `${r.issues[0].title}：${r.issues[0].message}` : r.summary)}</td></tr>`;
	const detail = details.map((a) => {
		const r = rep.rows.find((x) => x.net === a.net)!;
		const iss = r.issues.filter((i) => i.severity !== 'low');
		return `<section id="n-${encodeURIComponent(a.net)}" class="card"><h3>${chip(r.level, 0).replace(/ 0<\/span>$/, '</span>')} <code>${esc(a.net)}</code> <small>${CLASS_TAG[r.class]?.text ?? ''}</small></h3>
<p class="sum">${esc(r.summary)}</p>
<p class="kv">附加电感 ΔL <b>${f(r.deltaLnH)} nH</b> · 环路面积 <b>${f(r.loopAreaMm2, 1)} mm²</b> · 线缆辐射估算 <b>${f(r.emiCm100MHzPerMa, 1)} dBμV/m</b>（100 MHz、每 mA）</p>
${netFigure(a)}
${spectrumBlock(a, rep.wave)}
${iss.length ? `<table class="iss"><thead><tr><th>#</th><th>问题</th><th>位置（mm，相对画布原点）</th><th>怎么改</th></tr></thead><tbody>${iss.map((i) => `<tr><td>${r.issues.indexOf(i) + 1}</td><td><b>${esc(i.title)}</b> <em class="${i.severity}">${SEV_WORD[i.severity]}</em><br><span class="dim">${esc(i.message)}</span></td><td class="num">${pos(i.x, i.y)}</td><td>${esc(i.fix)}</td></tr>`).join('')}</tbody></table>` : '<p class="dim">没有严重或注意级的问题；ΔL 来自换层等常规做法。</p>'}
</section>`;
	}).join('\n');
	return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>回流透视报告 · ${esc(rep.board.name)}</title><style>
body{margin:0;background:#0d1117;color:#d7dee7;font:14px/1.6 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
main{max-width:1060px;margin:0 auto;padding:24px}
header{display:flex;align-items:center;gap:12px}header svg{width:44px;height:44px}h1{margin:0;font-size:22px;color:#fff}h1 small{font-size:13px;color:#8b98a5;margin-left:8px}
h2{color:#fff;font-size:17px;margin:28px 0 10px}h3{margin:0 0 6px;font-size:15px;color:#fff;display:flex;align-items:center;gap:8px}
.chip{display:inline-block;font-weight:700;font-size:12px;color:#0b0f14;border-radius:999px;padding:0 9px;margin-right:6px}
.dim{color:#8b98a5}.num{font-variant-numeric:tabular-nums;white-space:nowrap}code,.net{font-family:ui-monospace,Consolas,monospace}
table{border-collapse:collapse;width:100%;font-size:13px}th,td{border-bottom:1px solid #232c37;padding:5px 8px;text-align:left;vertical-align:top}th{color:#8b98a5;font-weight:600}
a{color:#8fd3ff;text-decoration:none}.msg{color:#a9b5c2}.card{background:#121a24;border:1px solid #243041;border-radius:12px;padding:14px 16px;margin:14px 0}
.sum{margin:2px 0 4px;color:#eef3f8;font-weight:600}.kv{margin:0 0 8px;color:#a9b5c2}.kv b{color:#fff}
.fig{margin:8px 0 10px}.img{position:relative;max-width:640px}.img img{width:100%;display:block;image-rendering:auto;border-radius:8px}.img svg{position:absolute;inset:0;width:100%;height:100%}
figcaption{font-size:12px;color:#8b98a5;margin-top:4px}em.high{color:#ff6b6b;font-style:normal}em.medium{color:#ffb347;font-style:normal}
.note{font-size:12px;color:#8b98a5;border-top:1px solid #232c37;margin-top:28px;padding-top:10px}
.sp{margin:6px 0 12px}.sp h4{margin:0 0 2px;font-size:13px;color:#eef3f8}.sp .kv{margin:0 0 4px}.sp-chart{width:100%;max-width:640px;height:auto;display:block}
.sp-pt{cursor:default;outline:none}.sp-pt:hover circle+circle,.sp-pt:focus circle+circle{stroke:#eef3f8}
.sp-table summary{cursor:pointer;color:#8b98a5;font-size:12px;margin-top:2px}.sp-table table{max-width:640px;margin-top:4px}.sp-table td,.sp-table th{padding:2px 8px}
</style></head><body><main>
<header>${logoMark('logo')}<div><h1>回流透视报告<small>${esc(rep.board.name)}</small></h1><div class="dim">${rep.board.layers.length} 层（${rep.board.layers.map((l) => esc(l.name)).join(' / ')}）· 板厚 ${rep.board.thicknessMm.toFixed(2)} mm · ${rep.board.signalNets} 条信号网络 · 高频极限 · 用时 ${(rep.ms / 1000).toFixed(1)} s</div></div></header>
<h2>结论</h2><p>${chip('bad', c.bad)}${chip('warn', c.warn)}${chip('ok', c.ok)}${chip('good', c.good)}${c.na ? chip('na', c.na) : ''}</p>
${rep.warnings.length ? `<p class="dim">读板提示：${esc(rep.warnings.join('；'))}</p>` : ''}
<h2>最需要先看的网络</h2>${detail || '<p class="dim">没有"较差"或"一般"的网络。</p>'}
<h2>全部网络</h2><table><thead><tr><th>结论</th><th>网络</th><th>类型</th><th>ΔL (nH)</th><th>环路面积 (mm²)</th><th>首要问题 / 结论</th></tr></thead><tbody>${rep.rows.map(rowHtml).join('')}</tbody></table>
<p class="note">ΔL：与"同样的端点、下方是完整铜皮、换层处紧挨着就有回流过孔"的理想情况相比多出来的环路电感。分档：&lt; ${DL_LEVEL.ok} nH 优秀，&lt; ${DL_LEVEL.warn} 良好，&lt; ${DL_LEVEL.bad} 一般，≥ ${DL_LEVEL.bad} 较差；有严重问题直接判较差，低速与电源走线最高判一般。体检先用 80 节点网格粗筛，判为较差的与最差的几条再按 128 节点复核（表里这些行是复核后的值）。辐射估算按 ${esc(waveText(rep.wave))} 的电流、1 m 线缆、3 m 法估算，只给量级和改前改后的变化，不能替代实测。由 ${TOOL.name} ${TOOL.version} 生成 · <a href="https://github.com/AkiyamaYukina/returnscope">github.com/AkiyamaYukina/returnscope</a></p>
</main><script>${SPECTRUM_TIP_JS}</script></body></html>`;
}

const waveText = (w: Waveform): string => `${+(w.f0 / 1e6).toPrecision(3)} MHz 方波、上升 ${+(w.tr * 1e9).toPrecision(2)} ns、峰值 ${fmtCurrent(w.ipk)}`;

/** 一条网络的谐波辐射估算对照 CISPR 32 B 类：一句话结论 + 图 + 数据表 */
function spectrumBlock(a: NetAnalysis, wave: Waveform): string {
	const sp = emissionSpectrum(a.metrics, wave);
	if (!sp.lines.length) return '';
	return `<div class="sp"><h4>辐射估算对照 CISPR 32 B 类限值（3 m）</h4><p class="kv">${esc(spectrumVerdict(sp))}</p>${spectrumSvg(sp)}${spectrumTableHtml(sp)}</div>`;
}
