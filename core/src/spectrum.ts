/**
 * 辐射估算的谐波谱，对照 CISPR 32 B 类 3 m 限值（30 MHz – 1 GHz，准峰值）。
 *
 * 信号电流按梯形波展开成各次谐波；每次谐波的辐射取两种机制里较大的：回流路径附加电感 ΔL 上的压降驱动 1 m 线缆的
 * 共模辐射，与板上回流环路的差模辐射（见 metrics.ts）。两者都随频率平方增长，所以上升沿越快、高次谐波越强。
 * 只给量级与改前改后的变化，不能替代暗室实测。
 */
import { cableCmEField, cispr32ClassB3m, dBuV, loopEField, trapezoidHarmonic } from './metrics.ts';

export interface Waveform {
	/** 基频（Hz） */
	f0: number;
	/** 上升 / 下降时间（s） */
	tr: number;
	/** 电流峰值（A） */
	ipk: number;
	/** 占空比，缺省 0.5 */
	duty?: number;
}

/** 缺省信号：50 MHz 方波、上升 1 ns、电流峰值 1 mA（与面板"100 MHz、每 mA"的口径一致，可按实际改） */
export const DEFAULT_WAVE: Waveform = { f0: 50e6, tr: 1e-9, ipk: 1e-3 };

export const SPECTRUM_BAND: [number, number] = [30e6, 1e9];

export interface SpectrumLine {
	n: number;
	f: number;
	/** 该次谐波电流幅度（A） */
	current: number;
	/** 线缆共模、板上差模估算（dBμV/m，3 m） */
	cm?: number;
	dm?: number;
	/** 两者较大的 */
	e: number;
	limit: number;
	/** e − limit（dB），正数为超限 */
	margin: number;
}

export interface Spectrum {
	wave: Waveform;
	lines: SpectrumLine[];
	/** 余量最小（最接近或超出限值最多）的一次谐波 */
	worst?: SpectrumLine;
	/** 所有谐波都不超限所允许的电流峰值（A） */
	maxIpk?: number;
}

/** 回流指标（nH、mm²）→ 谐波辐射谱 */
export function emissionSpectrum(m: { deltaLnH?: number; loopAreaMm2?: number }, wave: Waveform = DEFAULT_WAVE, band: [number, number] = SPECTRUM_BAND): Spectrum {
	const duty = wave.duty ?? 0.5;
	const lines: SpectrumLine[] = [];
	const dl = m.deltaLnH !== undefined && m.deltaLnH > 0 ? m.deltaLnH * 1e-9 : undefined;
	const area = m.loopAreaMm2 !== undefined && m.loopAreaMm2 > 0 ? m.loopAreaMm2 * 1e-6 : undefined;
	if ((dl !== undefined || area !== undefined) && wave.f0 > 0 && wave.ipk > 0) {
		for (let n = Math.max(1, Math.ceil(band[0] / wave.f0 - 1e-9)); n * wave.f0 <= band[1] * (1 + 1e-9); n++) {
			const f = n * wave.f0;
			const current = trapezoidHarmonic(n, wave.f0, wave.ipk, wave.tr, duty);
			if (current < wave.ipk * 1e-9) continue; // 方波的偶次谐波、sinc 零点
			const cm = dl !== undefined ? dBuV(cableCmEField(f, dl, current)) : undefined;
			const dm = area !== undefined ? dBuV(loopEField(f, current * area)) : undefined;
			const e = Math.max(cm ?? -Infinity, dm ?? -Infinity);
			const limit = cispr32ClassB3m(f)!;
			lines.push({ n, f, current, cm, dm, e, limit, margin: e - limit });
		}
	}
	const worst = lines.reduce<SpectrumLine | undefined>((w, l) => (!w || l.margin > w.margin ? l : w), undefined);
	return { wave, lines, worst, maxIpk: worst ? wave.ipk * 10 ** (-worst.margin / 20) : undefined };
}

const fmtF = (f: number): string => (f >= 1e9 ? `${+(f / 1e9).toFixed(2)} GHz` : `${+(f / 1e6).toFixed(f < 100e6 ? 1 : 0)} MHz`);
export const fmtCurrent = (a: number): string => (a >= 1e-3 ? `${+(a * 1e3).toPrecision(2)} mA` : `${+(a * 1e6).toPrecision(2)} μA`);
const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** 一句话结论：超没超、超多少、电流要压到多少 */
export function spectrumVerdict(s: Spectrum): string {
	const w = s.worst;
	if (!w) return '没有可用的回流指标，无法估算辐射。';
	const wave = `${fmtF(s.wave.f0)}、上升 ${+(s.wave.tr * 1e9).toPrecision(2)} ns、峰值 ${fmtCurrent(s.wave.ipk)}`;
	if (w.margin > 0) return `按 ${wave} 估算，${fmtF(w.f)}（${w.n} 次谐波）超出 B 类限值 ${w.margin.toFixed(1)} dB；电流峰值要压到 ${fmtCurrent(s.maxIpk!)} 以下才不超。`;
	return `按 ${wave} 估算，最接近限值的是 ${fmtF(w.f)}（${w.n} 次谐波），还差 ${(-w.margin).toFixed(1)} dB；电流峰值在 ${fmtCurrent(s.maxIpk!)} 以内都不超。`;
}

/**
 * 频谱对照图（SVG 字符串）：对数频率轴，谐波为点（超限的用警示红并标注最严重的一处），限值为虚线阶梯。
 * 颜色取 CSS 变量，宿主页面可按自己的主题覆盖；缺省值配深色底。每个点可悬停 / 键盘聚焦，带 data-tip。
 */
export function spectrumSvg(s: Spectrum, o: { width?: number; height?: number } = {}): string {
	const W = o.width ?? 640;
	const H = o.height ?? 250;
	// 窄图（面板侧栏）：限值的名称交给外面的标题，虚线末端只写数值
	const compact = W < 420;
	const L = 44;
	const R = W - (compact ? 26 : 92);
	const T = 26;
	const B = H - 38;
	const [f0, f1] = SPECTRUM_BAND;
	const lf0 = Math.log10(f0);
	const lf1 = Math.log10(f1);
	const x = (f: number): number => L + ((Math.log10(f) - lf0) / (lf1 - lf0)) * (R - L);
	const maxE = s.lines.reduce((m, l) => Math.max(m, l.e), -Infinity);
	// 顶部留出标注行：最强谐波离顶边至少 8 dB
	const top = Math.ceil(Math.max(60, maxE + 8) / 10) * 10;
	const bot = top - 50;
	const y = (db: number): number => T + ((top - db) / (top - bot)) * (B - T);
	const c = { series: 'var(--sp-series,#338ced)', crit: 'var(--sp-crit,#dc3c3d)', ref: 'var(--sp-ref,#8b98a5)', grid: 'var(--sp-grid,#232c37)', axis: 'var(--sp-axis,#3a4656)', text: 'var(--sp-text,#d7dee7)', text2: 'var(--sp-text2,#8b98a5)', surface: 'var(--sp-surface,#121a24)' };
	const out: string[] = [];
	// 网格与坐标轴
	for (let db = bot; db <= top; db += 10) {
		out.push(`<line x1="${L}" x2="${R}" y1="${y(db)}" y2="${y(db)}" stroke="${db === bot ? c.axis : c.grid}" stroke-width="1"/>`);
		out.push(`<text x="${L - 6}" y="${y(db) + 4}" text-anchor="end" fill="${c.text2}" font-size="11">${db}</text>`);
	}
	for (const mhz of [30, 50, 100, 200, 300, 500, 1000]) {
		const xx = x(mhz * 1e6);
		out.push(`<line x1="${xx}" x2="${xx}" y1="${B}" y2="${B + 4}" stroke="${c.axis}" stroke-width="1"/><text x="${xx}" y="${B + 16}" text-anchor="middle" fill="${c.text2}" font-size="11">${mhz}</text>`);
	}
	out.push(`<text x="${(L + R) / 2}" y="${H - 4}" text-anchor="middle" fill="${c.text2}" font-size="11">频率（MHz，对数刻度）</text>`);
	out.push(`<text x="2" y="11" fill="${c.text2}" font-size="11">dBμV/m</text>`);
	// 限值：虚线阶梯，末端写名称与数值
	const xs = x(230e6);
	out.push(`<path d="M${L} ${y(40)} H${xs} V${y(47)} H${R}" fill="none" stroke="${c.ref}" stroke-width="1.5" stroke-dasharray="6 4"/>`);
	out.push(`<text x="${L + 4}" y="${y(40) - 5}" fill="${c.text2}" font-size="11">40</text>`);
	if (compact) out.push(`<text x="${R + 4}" y="${y(47) + 4}" fill="${c.text}" font-size="11">47</text>`);
	else out.push(`<text x="${R + 6}" y="${y(47) - 2}" fill="${c.text}" font-size="11">B 类限值</text><text x="${R + 6}" y="${y(47) + 12}" fill="${c.text2}" font-size="11">47 dBμV/m</text>`);
	// 谐波：太密时画包络线，只标超限点
	const visible = s.lines.filter((l) => l.e >= bot);
	const dense = s.lines.length > 60;
	if (dense && visible.length) {
		const pts = s.lines.filter((l) => l.e >= bot - 20).map((l) => `${x(l.f).toFixed(1)},${y(Math.max(l.e, bot)).toFixed(1)}`);
		out.push(`<polyline points="${pts.join(' ')}" fill="none" stroke="${c.series}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" opacity="0.85"/>`);
	}
	const tip = (l: SpectrumLine): string => `${fmtF(l.f)}（${l.n} 次）：${l.e.toFixed(1)} dBμV/m，限值 ${l.limit}，${l.margin > 0 ? `超 ${l.margin.toFixed(1)} dB` : `余量 ${(-l.margin).toFixed(1)} dB`}；谐波电流 ${fmtCurrent(l.current)}`;
	for (const l of visible) {
		if (dense && l.margin <= 0 && l !== s.worst) continue;
		const cx = x(l.f).toFixed(1);
		const cy = y(l.e).toFixed(1);
		out.push(`<g class="sp-pt" tabindex="0" role="img" aria-label="${esc(tip(l))}" data-tip="${esc(tip(l))}"><circle cx="${cx}" cy="${cy}" r="12" fill="transparent"/><circle cx="${cx}" cy="${cy}" r="4.5" fill="${l.margin > 0 ? c.crit : c.series}" stroke="${c.surface}" stroke-width="2"/></g>`);
	}
	// 标注最严重的一处：放在图顶的标注行，细引线连到那个点，不压别的点（文字用文字色，红色只用在图标上）
	const w = s.worst;
	if (w && w.e >= bot) {
		const wx = x(w.f);
		const wy = y(w.e);
		const label = `${w.margin > 0 ? '▲ ' : ''}${w.margin > 0 ? `超限 ${w.margin.toFixed(1)} dB` : `余量 ${(-w.margin).toFixed(1)} dB`} · ${fmtF(w.f)}`;
		const tw = [...label].reduce((a, ch) => a + (ch.charCodeAt(0) > 0x2e80 ? 12 : 6.8), 0);
		const lx = Math.min(Math.max(wx - tw / 2, L + 10), W - tw - 4);
		const ly = T - 8;
		if (wy - 7 > ly + 4) out.push(`<line x1="${wx}" x2="${wx}" y1="${ly + 4}" y2="${wy - 7}" stroke="${c.text2}" stroke-width="1"/>`);
		const body = esc(label).replace(/^▲ /, `<tspan fill="${c.crit}">▲ </tspan>`);
		out.push(`<text x="${lx.toFixed(1)}" y="${ly}" font-size="12" fill="${c.text}">${body}</text>`);
	}
	else if (s.lines.length) out.push(`<text x="${(L + R) / 2}" y="${(T + B) / 2}" text-anchor="middle" font-size="12" fill="${c.text2}">所有谐波都在 ${bot} dBμV/m 以下，远低于限值</text>`);
	const aria = s.worst ? spectrumVerdict(s) : '无法估算辐射';
	return `<svg class="sp-chart" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(aria)}" font-family="system-ui,-apple-system,'Segoe UI','Microsoft YaHei',sans-serif">${out.join('')}</svg>`;
}

/** 数据表（图的无障碍替代）：频率、谐波电流、两种估算、限值、余量 */
export function spectrumTableHtml(s: Spectrum, compact = false): string {
	const m = (l: SpectrumLine): string => (l.margin > 0 ? `超 ${l.margin.toFixed(1)}` : `余 ${(-l.margin).toFixed(1)}`);
	const rows = s.lines.map((l) => (compact
		? `<tr><td class="num">${fmtF(l.f)}</td><td class="num">${fmtCurrent(l.current)}</td><td class="num">${l.e.toFixed(1)}</td><td class="num">${m(l)}</td></tr>`
		: `<tr><td class="num">${fmtF(l.f)}</td><td class="num">${l.n}</td><td class="num">${fmtCurrent(l.current)}</td><td class="num">${l.cm === undefined ? '—' : l.cm.toFixed(1)}</td><td class="num">${l.dm === undefined ? '—' : l.dm.toFixed(1)}</td><td class="num">${l.limit}</td><td class="num">${m(l)}</td></tr>`));
	const head = compact ? '<th>频率</th><th>谐波电流</th><th>dBμV/m</th><th>余量 dB</th>' : '<th>频率</th><th>次数</th><th>谐波电流</th><th>线缆共模 dBμV/m</th><th>板上差模 dBμV/m</th><th>限值</th><th>余量 dB</th>';
	return `<details class="sp-table"><summary>谐波数据（${s.lines.length} 条）</summary><table><thead><tr>${head}</tr></thead><tbody>${rows.join('')}</tbody></table></details>`;
}

/** 悬停 / 聚焦时显示 data-tip 的浮动提示（挂在 document 上，只认 .sp-pt）。面板里直接调用；报告里内联它的源码 */
export function installSpectrumTips(): void {
	const t = document.createElement('div');
	t.className = 'sp-tip';
	t.style.cssText = 'position:fixed;pointer-events:none;z-index:99;padding:4px 8px;border-radius:6px;background:#0b0f14;color:#eef3f8;border:1px solid #2b3747;font:12px/1.4 system-ui,sans-serif;max-width:300px;display:none';
	document.body.appendChild(t);
	const pt = (e: Event): Element | null => (e.target instanceof Element ? e.target.closest('.sp-pt') : null);
	const place = (x: number, y: number): void => {
		t.style.left = `${Math.max(4, Math.min(x + 12, innerWidth - t.offsetWidth - 4))}px`;
		t.style.top = `${y + 14 + t.offsetHeight > innerHeight ? y - t.offsetHeight - 8 : y + 14}px`;
	};
	const show = (g: Element, x: number, y: number): void => {
		t.textContent = g.getAttribute('data-tip');
		t.style.display = 'block';
		place(x, y);
	};
	document.addEventListener('pointerover', (e) => {
		const g = pt(e);
		if (g) show(g, e.clientX, e.clientY);
	});
	document.addEventListener('pointermove', (e) => {
		if (t.style.display === 'block' && pt(e)) place(e.clientX, e.clientY);
	});
	document.addEventListener('pointerout', (e) => {
		if (pt(e)) t.style.display = 'none';
	});
	document.addEventListener('focusin', (e) => {
		const g = pt(e);
		if (g) {
			const r = g.getBoundingClientRect();
			show(g, r.right, r.top);
		}
	});
	document.addEventListener('focusout', (e) => {
		if (pt(e)) t.style.display = 'none';
	});
}

export const SPECTRUM_TIP_JS = `(${installSpectrumTips.toString()})();`;
