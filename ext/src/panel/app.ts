/**
 * 回流透视面板主控。运行在嘉立创EDA 的扩展 IFrame 中（可直接访问 eda），
 * 也可在普通浏览器打开（无 eda 时进入"回流实验室"示例板模式）。
 */
import { Engine } from './engine.ts';
import { Viewer, DECADES, type HoverInfo } from './render.ts';
import { extractBoard, readSelection, locate, highlightNet } from './extract.ts';
import type { ScanRow } from './engine-core.ts';
import { demoBoard } from '../../../core/src/demo.ts';
import type { BoardModel } from '../../../core/src/board.ts';
import type { NetAnalysis, Issue } from '../../../core/src/analyze.ts';

import { FREQS, FREQ_LABEL, logoMark, osdColor } from '../shared/viz.ts';
import { ISSUE_TEXT, METRIC_HELP, SEV_WORD, VERDICT_COLOR, VERDICT_LABEL, dlClass, esc, fixFor, levelFrom, verdict, type VerdictLevel } from '../shared/explain.ts';
import { DEFAULT_WAVE, emissionSpectrum, installSpectrumTips, spectrumSvg, spectrumTableHtml, spectrumVerdict, type Waveform } from '../../../core/src/spectrum.ts';

const PRECISION: Record<string, number> = { fast: 96, std: 128, fine: 192, ultra: 256 };
const params = new URLSearchParams(location.search);
const hasEda = typeof eda !== 'undefined' && !!eda?.pcb_PrimitiveLine;

const S = {
	board: null as BoardModel | null,
	version: 0,
	nets: [] as string[],
	net: '',
	freqIdx: params.has('freq') ? Math.max(0, Math.min(FREQS.length - 1, Number(params.get('freq')))) : FREQS.length - 1,
	precision: 'std',
	analysis: null as NetAnalysis | null,
	plane: 0,
	cache: new Map<string, NetAnalysis>(),
	follow: true,
	demo: !hasEda || params.has('demo'),
	sweeping: false,
	busy: false,
	queued: false,
};

const engine = new Engine(!params.has('sync'));
const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => document.querySelector(sel) as T;

function fmtFreq(f: number): string {
	return FREQ_LABEL[FREQS.indexOf(f)] ?? `${f} Hz`;
}

function buildDom(): void {
	document.body.innerHTML = `
<div class="app">
	<header>
		<div class="brand">${logoMark('mark')}<b>回流透视</b><span>ReturnScope</span></div>
		<label class="ctl">网络 <select id="net"></select></label>
		<label class="ctl chk"><input type="checkbox" id="follow" checked> 跟随选中</label>
		<label class="ctl freq">频率 <input type="range" id="freq" min="0" max="${FREQS.length - 1}" step="1" value="${FREQS.length - 1}"><b id="freqLabel">高频极限</b></label>
		<button id="sweep" title="从 DC 扫到高频，观察回流从最小电阻路径收拢到最小电感路径">▶ 扫频</button>
		<label class="ctl">精度 <select id="prec"><option value="fast">快速</option><option value="std" selected>标准</option><option value="fine">精细</option><option value="ultra">极细</option></select></label>
		<span class="grow"></span>
		<button id="scan">全板扫描</button>
		<button id="refresh" title="重新读取 PCB">⟳</button>
		<button id="demo">示例板</button>
	</header>
	<main>
		<section class="view">
			<div id="tabs" class="tabs"></div>
			<div id="figcap" class="figcap"></div>
			<canvas id="cv"></canvas>
			<div id="hover" class="hover"></div>
			<div class="legend"><div class="ltitle">回流电流强度</div><div class="bar" id="bar"></div><div class="lab"><span id="lmax">最强</span><span>1/10</span><span>1/100</span><span>1/1000</span></div></div>
			<div id="busy" class="busy hidden"><div class="spin"></div><span id="busyText">求解中…</span></div>
		</section>
		<aside>
			<div class="card" id="metrics"></div>
			<div class="card" id="spCard"><h3>辐射估算对照 CISPR 32 B 类<small>3 m</small></h3>
				<div class="sp-in"><label>基频 <input id="spF" type="number" min="0.01" step="any"> MHz</label><label>上升 <input id="spT" type="number" min="0.01" step="any"> ns</label><label>峰值 <input id="spI" type="number" min="0.001" step="any"> mA</label></div>
				<p id="spText" class="sp-text"></p><div id="spChart"></div><div id="spTable"></div>
				<p class="note">按梯形波电流估算各次谐波，取"ΔL 压降驱动 1 m 线缆"的共模与板上环路的差模里较大的。只给量级和改前改后的变化，不能替代实测；实际电流取决于驱动与负载，可按自己的信号改上面三个数。</p></div>
			<div class="card"><h3>层叠与参考平面</h3><div id="stack"></div><p class="cap">图：层叠截面，上面是顶层。红框是信号所在层，蓝框是回流参考层，百分比是回流分到这一层的比例。</p></div>
			<div class="card issues"><h3>问题 <span id="icount"></span></h3><ol id="issues"></ol></div>
		</aside>
	</main>
	<footer id="status">准备中…</footer>
	<div id="scanPanel" class="modal hidden"><div class="modal-box"><div class="modal-head"><b>全板回流扫描</b><span id="scanProg"></span><button id="scanClose">关闭</button></div><p class="cap">逐条网络计算回流，问题最严重的排在前面；点一行查看那条网络。</p><table><thead><tr><th>结论</th><th>网络</th><th title="${esc(METRIC_HELP.deltaL)}">附加电感 ΔL (nH)</th><th title="${esc(METRIC_HELP.loop)}">环路面积 (mm²)</th><th title="${esc(METRIC_HELP.detour)}">多绕 (mm)</th><th>严重</th><th>注意</th><th>提示</th><th>首要问题</th></tr></thead><tbody id="scanBody"></tbody></table></div></div>
</div>`;
	const bar = $('#bar');
	const stops: string[] = [];
	for (let k = 0; k <= 10; k++) {
		const [r, g, b] = osdColor(1 - k / 10);
		stops.push(`rgb(${r},${g},${b}) ${k * 10}%`);
	}
	bar.style.background = `linear-gradient(to right, ${stops.join(',')})`;
}

let viewer: Viewer;

function setStatus(s: string): void {
	$('#status').textContent = s;
}

function setBusy(on: boolean, text = '求解中…'): void {
	$('#busy').classList.toggle('hidden', !on);
	$('#busyText').textContent = text;
}

function key(net: string, fi: number): string {
	return `${S.version}|${net}|${fi}|${S.precision}`;
}

async function analyze(keepView = false): Promise<void> {
	if (!S.net || !S.board) return;
	if (S.busy) {
		S.queued = true;
		return;
	}
	const k = key(S.net, S.freqIdx);
	let a = S.cache.get(k);
	if (!a) {
		S.busy = true;
		setBusy(true, `求解 ${S.net} @ ${FREQ_LABEL[S.freqIdx]}…`);
		try {
			a = await engine.analyze(S.net, { freq: FREQS[S.freqIdx], maxNodes: PRECISION[S.precision] });
			S.cache.set(k, a);
		}
		catch (e) {
			setStatus(`分析失败：${(e as Error).message}`);
		}
		finally {
			S.busy = false;
			setBusy(false);
		}
		if (S.queued) {
			S.queued = false;
			void analyze(keepView);
			return;
		}
	}
	if (!a) return;
	const sameNet = S.analysis?.net === a.net;
	S.analysis = a;
	if (!sameNet) S.plane = bestPlane(a);
	viewer.set(a, S.plane, keepView && sameNet);
	render(a);
}

function bestPlane(a: NetAnalysis): number {
	let best = 0;
	a.planes.forEach((p, i) => {
		if (p.returnPathMm > a.planes[best].returnPathMm) best = i;
	});
	return best;
}

function render(a: NetAnalysis): void {
	// 平面标签
	$('#tabs').innerHTML = a.planes.map((p, i) => `<button class="${i === S.plane ? 'on' : ''}${p.ok ? '' : ' bad'}" data-i="${i}">${esc(p.name)}${p.net ? ` · ${esc(p.net)}` : ''}</button>`).join('');
	$('#tabs').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
		S.plane = Number(b.dataset.i);
		viewer.setPlane(S.plane);
		render(a);
	}));
	const p = a.planes[S.plane];
	$('#lmax').textContent = p ? `最强 ${fmtK(p.field.max)}` : '最强';
	$('#figcap').innerHTML = p
		? `图：<b>${esc(p.name)}${p.net && !p.name.toUpperCase().includes(p.net.toUpperCase()) ? `（${esc(p.net)}）` : ''}</b> 上的回流分布 · ${esc(fmtFreq(a.freq))}。越亮回流越集中，白色流线是回流方向，白线是信号走线，圆点是问题位置（编号同右侧列表）。`
		: '';
	// 指标
	const m = a.metrics;
	const dl = m.deltaLnH;
	const dlCls = dlClass(dl);
	const emi = m.emi100MHzPerMa;
	const cm = m.emiCm100MHzPerMa;
	const v = verdict(a);
	$('#metrics').innerHTML = `
		<h3>${esc(a.net)} <small>${fmtFreq(a.freq)}</small></h3>
		<div class="verdict"><span class="pill" style="background:${v.color}">${esc(v.label)}</span><span>${esc(v.summary)}</span></div>
		<div class="kv"><span title="${esc(METRIC_HELP.deltaL)}">附加电感 ΔL</span><b class="${dlCls}">${dl === undefined ? '—' : `${dl.toFixed(2)} nH`}</b></div>
		<div class="kv"><span title="${esc(METRIC_HELP.loop)}">环路面积</span><b>${m.loopAreaMm2 === undefined ? '—' : `${m.loopAreaMm2.toFixed(2)} mm²`}</b></div>
		<div class="kv"><span>回流路径 / 信号线长度</span><b>${m.returnPathMm.toFixed(1)} / ${m.traceLengthMm.toFixed(1)} mm</b></div>
		<div class="kv"><span title="${esc(METRIC_HELP.detour)}">多绕</span><b class="${m.detourMm > 3 ? 'warn' : ''}">${m.detourMm.toFixed(1)} mm</b></div>
		<div class="kv"><span title="${esc(METRIC_HELP.emiCm)}">线缆辐射估算</span><b class="${cm !== undefined && cm > 40 ? 'warn' : ''}">${cm === undefined ? (dl === undefined ? '—' : '可忽略') : `${cm.toFixed(1)} dBμV/m`}</b></div>
		<div class="kv"><span title="${esc(METRIC_HELP.emiDm)}">板上环路辐射（下限）</span><b>${emi === undefined ? '—' : `${emi.toFixed(1)} dBμV/m`}</b></div>
		<p class="note">附加电感 ΔL：和"同样的端点、下方是完整铜皮、换层处就近回流"的理想情况相比多出来的部分，只反映布局本身的问题。辐射按 100 MHz、每 1 mA 谐波电流、3 m 处估算（线缆按 1 m），B 类限值 40 dBμV/m；接了线缆通常由线缆辐射主导。鼠标停在各项上有解释。</p>`;
	renderStack(a);
	renderSpectrum(a);
	// 问题
	$('#icount').textContent = a.issues.length ? `(${a.issues.length})` : '';
	$('#issues').innerHTML = a.issues.length
		? a.issues.map((i, k) => {
			const t = ISSUE_TEXT[i.kind];
			return `<li class="${i.severity}" data-k="${k}"><span class="sev">${k + 1}</span><div><b>${esc(t?.title ?? i.kind)}</b> <em>${SEV_WORD[i.severity]}</em><div class="why">${esc(i.message)}</div>${t && i.severity !== 'low' ? `<div class="fix">${esc(fixFor(i))}</div>` : ''}</div><button data-k="${k}">定位</button></li>`;
		}).join('')
		: '<li class="none">没有发现回流问题 ✓</li>';
	$('#issues').querySelectorAll('button').forEach((b) => b.addEventListener('click', (e) => {
		e.stopPropagation();
		void goIssue(a.issues[Number(b.dataset.k)]);
	}));
	$('#issues').querySelectorAll('li[data-k]').forEach((li) => li.addEventListener('click', () => {
		const iss = a.issues[Number((li as HTMLElement).dataset.k)];
		viewer.centerOn(iss.x, iss.y);
	}));
	const warn = a.warnings.length ? ` · ⚠ ${a.warnings.join('；')}` : '';
	setStatus(`${a.ok ? '✓' : '✗'} ${a.net} · 网格 ${a.grid.nx}×${a.grid.ny} @ ${a.grid.d.toFixed(3)} mm · ${a.solve.iterations} 次迭代 · ${a.solve.ms.toFixed(0)} ms · 引擎 ${engine.mode === 'worker' ? '后台线程' : '主线程'}${warn}`);
}

function fmtK(v: number): string {
	return v >= 1000 ? `${(v / 1000).toFixed(2)} kA/m` : `${v.toFixed(1)} A/m`;
}

function renderStack(a: NetAnalysis): void {
	const st = S.board?.stackup;
	if (!st) return;
	const sigLayers = new Set(a.refs.map((r) => r.layer));
	const refLayers = new Map<number, string>();
	for (const r of a.refs) for (const x of r.refs) refLayers.set(x.layerId, `${Math.round(x.fraction * 100)}%`);
	const rows: string[] = [];
	st.copper.forEach((c, i) => {
		const cls = sigLayers.has(c.id) ? 'sig' : refLayers.has(c.id) ? 'ref' : '';
		const tag = sigLayers.has(c.id) ? '信号' : refLayers.has(c.id) ? `参考 ${refLayers.get(c.id)}` : '';
		rows.push(`<div class="cu ${cls}"><span>${esc(c.name)}</span><small>${(c.thickness * 1000).toFixed(0)} μm</small><em>${tag}</em></div>`);
		const d = st.dielectrics[i];
		if (d) rows.push(`<div class="di" style="height:${Math.max(10, Math.min(48, Math.sqrt(d.thickness) * 40))}px"><span>${d.thickness.toFixed(3)} mm · Dk ${d.dk.toFixed(2)}</span></div>`);
	});
	$('#stack').innerHTML = `<div class="stk">${rows.join('')}</div><p class="note">${esc(st.name ?? '')}${st.source === 'eda' ? '（读自 EDA）' : st.source === 'preset' ? '（预设近似值）' : ''} · 板厚 ${st.totalThickness.toFixed(2)} mm</p>`;
}

async function goIssue(i: Issue): Promise<void> {
	viewer.centerOn(i.x, i.y);
	if (hasEda && !S.demo) await locate(i.x, i.y, 3, i.trackId);
}

function onHover(h: HoverInfo | null): void {
	const el = $('#hover');
	if (!h) {
		el.style.display = 'none';
		return;
	}
	el.style.display = 'block';
	const issue = h.issue ? `<br><b>${esc(ISSUE_TEXT[h.issue.kind]?.title ?? h.issue.kind)}</b>：${esc(h.issue.message)}` : '';
	el.innerHTML = `(${h.x.toFixed(2)}, ${h.y.toFixed(2)}) mm · ${h.copper ? `|K| ${fmtK(h.k)}（峰值 ${(h.rel * 100).toFixed(1)}%）` : '无铜'}${issue}`;
}

async function loadBoard(): Promise<void> {
	setBusy(true, '读取 PCB…');
	try {
		if (S.demo) {
			S.board = demoBoard();
			setStatus('回流实验室示例板：4 层 JLC04161H-7628（L2 GND / L3 3V3）');
		}
		else {
			const r = await extractBoard((msg) => setBusy(true, msg));
			S.board = r.board;
			if (r.warnings.length) setStatus(`⚠ ${r.warnings.join('；')}`);
		}
		S.version++;
		S.cache.clear();
		S.nets = await engine.setBoard(S.board!);
		const sel = $<HTMLSelectElement>('#net');
		sel.innerHTML = S.nets.map((n) => `<option>${esc(n)}</option>`).join('');
		if (!S.nets.includes(S.net)) S.net = params.get('net') && S.nets.includes(params.get('net')!) ? params.get('net')! : S.nets.includes('CLK') ? 'CLK' : S.nets[0] ?? '';
		if (hasEda && !S.demo) {
			const s = await readSelection();
			if (s.net && S.nets.includes(s.net)) S.net = s.net;
		}
		sel.value = S.net;
	}
	catch (e) {
		setStatus(`读取 PCB 失败：${(e as Error).message}`);
	}
	finally {
		setBusy(false);
	}
}

function selectNet(net: string): void {
	if (!net || net === S.net || !S.nets.includes(net)) return;
	S.net = net;
	$<HTMLSelectElement>('#net').value = net;
	void analyze();
}

/** 扫描表里的一列结论（与控制条的判定规则一致） */
function scanVerdict(r: ScanRow): string {
	const level: VerdictLevel = levelFrom(r);  // r 含 net：低速信号/电源最高判一般
	return `<span class="pill" style="background:${VERDICT_COLOR[level]}">${VERDICT_LABEL[level]}</span>`;
}

async function runScan(): Promise<void> {
	$('#scanPanel').classList.remove('hidden');
	const body = $('#scanBody');
	body.innerHTML = '';
	const rows: ScanRow[] = [];
	const draw = (): void => {
		const sorted = [...rows].sort((p, q) => (q.high - p.high) || ((q.deltaLnH ?? -1) - (p.deltaLnH ?? -1)));
		body.innerHTML = sorted.map((r) => `<tr data-net="${esc(r.net)}"><td>${scanVerdict(r)}</td><td>${esc(r.net)}</td><td class="${dlClass(r.deltaLnH)}">${r.deltaLnH === undefined ? '—' : r.deltaLnH.toFixed(2)}</td><td>${r.loopAreaMm2?.toFixed(1) ?? '—'}</td><td>${r.detourMm.toFixed(1)}</td><td>${r.high || ''}</td><td>${r.medium || ''}</td><td>${r.low || ''}</td><td class="msg">${esc(r.top ?? '')}</td></tr>`).join('');
		body.querySelectorAll('tr').forEach((tr) => tr.addEventListener('click', () => {
			$('#scanPanel').classList.add('hidden');
			selectNet((tr as HTMLElement).dataset.net!);
		}));
	};
	const t0 = Date.now();
	await engine.scan({ freq: Infinity, maxNodes: 80 }, (done, total, net, row) => {
		if (row) rows.push(row);
		$('#scanProg').textContent = `${done}/${total} · ${net}`;
		draw();
	});
	$('#scanProg').textContent = `完成 ${rows.length} 个网络 · ${((Date.now() - t0) / 1000).toFixed(1)} s`;
}

async function sweep(): Promise<void> {
	if (S.sweeping) {
		S.sweeping = false;
		return;
	}
	S.sweeping = true;
	$('#sweep').textContent = '■ 停止';
	while (S.sweeping) {
		for (let f = 0; f < FREQS.length && S.sweeping; f++) {
			S.freqIdx = f;
			$<HTMLInputElement>('#freq').value = String(f);
			$('#freqLabel').textContent = FREQ_LABEL[f];
			await analyze(true);
			await new Promise((r) => setTimeout(r, 900));
		}
	}
	$('#sweep').textContent = '▶ 扫频';
}

// ---- 辐射估算（谐波谱对照 CISPR 32 B 类） ----
const WAVE_KEY = 'returnscope.wave';
function loadWave(): Waveform {
	try {
		const w = JSON.parse(localStorage.getItem(WAVE_KEY) ?? '') as Waveform;
		if (w.f0 > 0 && w.tr > 0 && w.ipk > 0) return { f0: w.f0, tr: w.tr, ipk: w.ipk };
	}
	catch {
		// 没存过或读不了：用缺省
	}
	return { ...DEFAULT_WAVE };
}
let wave = DEFAULT_WAVE;

function renderSpectrum(a: NetAnalysis): void {
	const sp = emissionSpectrum(a.metrics, wave);
	if (!sp.lines.length) {
		$('#spText').textContent = a.metrics.deltaLnH === undefined ? '这条网络的回流不完整（不连通或换层处没有回流通道），附加电感不可算，无法估算辐射。' : '这条网络没有可用的回流指标。';
		$('#spChart').innerHTML = '';
		$('#spTable').innerHTML = '';
		return;
	}
	$('#spText').textContent = spectrumVerdict(sp);
	$('#spChart').innerHTML = spectrumSvg(sp, { width: 306, height: 200 });
	$('#spTable').innerHTML = spectrumTableHtml(sp, true);
}

function bindSpectrum(): void {
	wave = loadWave();
	const inputs: Array<[string, keyof Waveform, number]> = [['#spF', 'f0', 1e6], ['#spT', 'tr', 1e-9], ['#spI', 'ipk', 1e-3]];
	for (const [sel, key, scale] of inputs) {
		const el = $<HTMLInputElement>(sel);
		el.value = String(+((wave[key] ?? 0) / scale).toPrecision(4));
		el.addEventListener('change', () => {
			const v = Number(el.value);
			if (!(v > 0)) {
				el.value = String(+((wave[key] ?? 0) / scale).toPrecision(4));
				return;
			}
			wave = { ...wave, [key]: v * scale };
			try {
				localStorage.setItem(WAVE_KEY, JSON.stringify(wave));
			}
			catch {
				// 存不了就只在本次生效
			}
			if (S.analysis) renderSpectrum(S.analysis);
		});
	}
	installSpectrumTips();
}

function bindControls(): void {
	bindSpectrum();
	$<HTMLSelectElement>('#net').addEventListener('change', (e) => selectNet((e.target as HTMLSelectElement).value));
	$<HTMLInputElement>('#follow').addEventListener('change', (e) => {
		S.follow = (e.target as HTMLInputElement).checked;
	});
	$<HTMLInputElement>('#freq').addEventListener('input', (e) => {
		S.freqIdx = Number((e.target as HTMLInputElement).value);
		$('#freqLabel').textContent = FREQ_LABEL[S.freqIdx];
		void analyze(true);
	});
	$<HTMLSelectElement>('#prec').addEventListener('change', (e) => {
		S.precision = (e.target as HTMLSelectElement).value;
		void analyze(true);
	});
	$('#sweep').addEventListener('click', () => void sweep());
	$('#scan').addEventListener('click', () => void runScan());
	$('#scanClose').addEventListener('click', () => $('#scanPanel').classList.add('hidden'));
	$('#refresh').addEventListener('click', async () => {
		await loadBoard();
		await analyze();
	});
	$('#demo').addEventListener('click', async () => {
		S.demo = !S.demo || !hasEda;
		$('#demo').textContent = S.demo && hasEda ? '当前 PCB' : '示例板';
		S.net = '';
		await loadBoard();
		await analyze();
	});
	if (!hasEda) $('#demo').classList.add('hidden');
}

/** 宿主事件：主进程把选中/图元变化事件经消息总线转发过来；同时轮询选中作为兜底 */
function bindHost(): void {
	if (!hasEda) return;
	let changeTimer = 0;
	let lastEvent = 0;
	try {
		eda.sys_MessageBus.subscribe('returnscope/select', (props: any) => {
			lastEvent = Date.now();
			const net = Array.isArray(props) ? props.find((p: any) => p?.net)?.net : undefined;
			if (S.follow && !S.demo && net) selectNet(net);
		});
		eda.sys_MessageBus.subscribe('returnscope/change', () => {
			if (S.demo) return;
			clearTimeout(changeTimer);
			changeTimer = window.setTimeout(async () => {
				await loadBoard();
				await analyze(true);
			}, 1200);
		});
		eda.sys_MessageBus.subscribe('returnscope/scan', () => void runScan());
	}
	catch {
		/* 旧版本无消息总线 */
	}
	setInterval(async () => {
		if (!S.follow || S.demo || S.busy || Date.now() - lastEvent < 5000) return;
		const s = await readSelection();
		if (s.net) selectNet(s.net);
	}, 1500);
}

async function main(): Promise<void> {
	buildDom();
	viewer = new Viewer($<HTMLCanvasElement>('#cv'));
	viewer.onHover = onHover;
	viewer.onIssueClick = (i) => void goIssue(i);
	bindControls();
	if (hasEda) {
		try {
			const mode = await eda.sys_Storage.getExtensionUserConfig('returnscope.mode');
			if (mode === 'demo') S.demo = true;
			await eda.sys_Storage.setExtensionUserConfig('returnscope.mode', '');
			$('#demo').textContent = S.demo ? '当前 PCB' : '示例板';
		}
		catch {
			/* ignore */
		}
	}
	await loadBoard();
	bindHost();
	$<HTMLInputElement>('#freq').value = String(S.freqIdx);
	$('#freqLabel').textContent = FREQ_LABEL[S.freqIdx];
	await analyze();
	if (params.has('plane') && S.analysis) {
		S.plane = Math.min(Number(params.get('plane')), S.analysis.planes.length - 1);
		viewer.setPlane(S.plane);
		render(S.analysis);
	}
	if (S.net && hasEda && !S.demo) void highlightNet(S.net);
	if (params.has('scan')) void runScan();
	(window as unknown as { __rsReady: boolean }).__rsReady = true;
}

void main();
