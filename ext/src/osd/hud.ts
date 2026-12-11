/** OSD 悬浮控制条：网络、参考平面、显示方式、频率、透明度、动画、指标读数、问题列表。可拖动。回流图形见 overlay.ts / image.ts / native.ts。 */
import type { NetAnalysis, Issue } from '../../../core/src/analyze.ts';
import type { FixReport } from '../panel/engine-core.ts';
import { FREQ_LABEL, KIND_LABEL, SEV_COLOR, SEV_LABEL } from '../shared/viz.ts';

/** overlay：画布正上方的叠加层（默认）；color：文档层彩色热力图图片；bands：装配层单色等值区域 */
export type OsdMode = 'overlay' | 'color' | 'bands';

export interface HudState {
	net: string;
	analysis: NetAnalysis | null;
	plane: number;
	freqIdx: number;
	mode: OsdMode;
	/** 图层透明度百分比 0..95 */
	transparency: number;
	/** 叠加方式下流线是否流动 */
	animate: boolean;
	busy: boolean;
	message: string;
	/** 绘制统计（图形数、耗时） */
	drawInfo: string;
	/** 修复建议：当前网络有换层类问题时可用 */
	fix: { available: boolean; busy: boolean; report: FixReport | null; preview: boolean };
}

export interface HudCallbacks {
	onFreq: (idx: number) => void;
	onTransparency: (v: number) => void;
	onMode: (m: OsdMode) => void;
	onAnimate: (on: boolean) => void;
	onFix: () => void;
	onFixPreview: (on: boolean) => void;
	onPlane: (idx: number) => void;
	onIssue: (issue: Issue) => void;
	onRefresh: () => void;
	onPanel: () => void;
	onClose: () => void;
}

const CSS = `
#returnscope-hud{position:fixed;z-index:6;width:max-content;min-width:440px;max-width:620px;background:rgba(13,17,23,.92);color:#d5dde6;border:1px solid #30363d;border-radius:8px;
 font:12px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.45);user-select:none}
#returnscope-hud *{box-sizing:border-box}
#returnscope-hud .rs-row{display:flex;align-items:center;gap:8px;padding:5px 10px}
#returnscope-hud .rs-head{cursor:move;border-bottom:1px solid #262e38}
#returnscope-hud .rs-brand{font-weight:700;color:#fff;letter-spacing:1px;white-space:nowrap;flex:none}
#returnscope-hud .rs-net{color:#7ee787;font-weight:600;max-width:170px;min-width:60px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:0 1 auto}
#returnscope-hud .rs-head select{max-width:170px;flex:0 1 auto;min-width:0}
#returnscope-hud .rs-head button{flex:none;white-space:nowrap}
#returnscope-hud .rs-info{color:#6e7b88;font-size:11px;white-space:nowrap}
#returnscope-hud .rs-seg{display:flex;flex:none}
#returnscope-hud .rs-seg button{border-radius:0;margin-left:-1px;padding:1px 8px}
#returnscope-hud .rs-seg button:first-child{border-radius:4px 0 0 4px;margin-left:0}
#returnscope-hud .rs-seg button:last-child{border-radius:0 4px 4px 0}
#returnscope-hud .rs-seg button.rs-on{background:#1f6feb;border-color:#1f6feb;color:#fff}
#returnscope-hud .rs-grow{flex:1}
#returnscope-hud select,#returnscope-hud button{font:inherit;background:#21262d;color:#d5dde6;border:1px solid #30363d;border-radius:4px;padding:1px 6px;cursor:pointer}
#returnscope-hud button:hover,#returnscope-hud select:hover{border-color:#58a6ff}
#returnscope-hud input[type=range]{width:96px;accent-color:#58a6ff;cursor:pointer}
#returnscope-hud label{display:flex;align-items:center;gap:5px;color:#9aa7b4;white-space:nowrap}
#returnscope-hud label b{color:#fff;min-width:56px;font-weight:600}
#returnscope-hud .rs-metrics{color:#9aa7b4;flex-wrap:wrap;row-gap:0}
#returnscope-hud .rs-metrics b{color:#fff}
#returnscope-hud .rs-good{color:#3fb950!important}#returnscope-hud .rs-warn{color:#f0b429!important}#returnscope-hud .rs-bad{color:#ff6b6b!important}
#returnscope-hud .rs-issues{max-height:210px;overflow:auto;border-top:1px solid #262e38;padding:2px 0}
#returnscope-hud .rs-issue{display:flex;gap:7px;align-items:flex-start;padding:4px 10px;cursor:pointer}
#returnscope-hud .rs-issue:hover{background:#18202a}
#returnscope-hud .rs-sev{flex:none;width:17px;height:17px;border-radius:50%;display:grid;place-items:center;font-weight:700;color:#111;font-size:10px;margin-top:1px}
#returnscope-hud .rs-msg{color:#8b98a5;padding:0 10px 5px;white-space:normal}
#returnscope-hud .rs-fix{border-top:1px solid #262e38}
#returnscope-hud .rs-fix button{border-color:#2ea043;color:#7ee787}
#returnscope-hud .rs-fix button:disabled{opacity:.6;cursor:default}
#returnscope-hud .rs-fixinfo{color:#9aa7b4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex:0 1 auto}
#returnscope-hud .rs-fixinfo b{color:#39ff88}
#returnscope-hud .rs-spin{width:11px;height:11px;border:2px solid #58a6ff;border-top-color:transparent;border-radius:50%;animation:rs-spin .8s linear infinite;display:inline-block}
@keyframes rs-spin{to{transform:rotate(360deg)}}
`;

function esc(s: string): string {
	return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

export class Hud {
	readonly el: HTMLDivElement;
	private style: HTMLStyleElement;
	private cb: HudCallbacks;
	private issuesOpen = false;
	private lastKey = '';
	private state: HudState | null = null;
	private placed = false;

	constructor(cb: HudCallbacks) {
		this.cb = cb;
		this.style = document.createElement('style');
		this.style.id = 'returnscope-hud-style';
		this.style.textContent = CSS;
		this.el = document.createElement('div');
		this.el.id = 'returnscope-hud';
		this.el.innerHTML = `
<div class="rs-row rs-head"><span class="rs-brand">回流透视</span><span class="rs-net" data-k="net">—</span><span data-k="spin"></span><span class="rs-grow"></span>
	<select data-k="plane" title="查看哪个参考平面上的回流"></select><button data-k="refresh" title="重新读取 PCB">⟳</button><button data-k="panel" title="打开详细面板">详细</button><button data-k="close" title="关闭 OSD">✕</button></div>
<div class="rs-row"><span class="rs-seg"><button data-k="modeOverlay" title="平滑彩色热力图 + 流动的流线，直接叠加在 PCB 画布上方并随视图同步。不写进工程、不切换图层，可以边看边布线">叠加</button><button data-k="modeColor" title="高分辨率彩色热力图，画在文档层上。查看期间当前层会切到文档层，不能布线">彩色图</button><button data-k="modeBands" title="单色等值区域，画在顶层装配层上。不改变当前层">等值区</button></span>
	<label title="从 DC 到高频，回流从电阻最小路径收拢到电感最小路径">频率 <input type="range" data-k="freq" min="0" max="${FREQ_LABEL.length - 1}" step="1"><b data-k="freqLabel"></b></label>
</div><div class="rs-row"><label title="叠加图形所在图层的透明度">透明度 <input type="range" data-k="transparency" min="0" max="90" step="5"><b data-k="tLabel" style="min-width:34px"></b></label><label data-k="animWrap" title="流线上的短划沿回流方向流动">动画 <input type="checkbox" data-k="animate"></label><span class="rs-grow"></span><span class="rs-info" data-k="info"></span></div>
<div class="rs-row rs-metrics" data-k="metrics"></div>
<div class="rs-row rs-fix" data-k="fixRow" style="display:none"><button data-k="fix" title="在换层过孔附近搜索满足间距的位置，补去耦电容或缝合过孔，并用求解器复算 ΔL">修复建议</button><span class="rs-fixinfo" data-k="fixInfo"></span><span class="rs-grow"></span><label data-k="fixPrevWrap" title="叠加层显示补上之后的回流分布">预览修复后 <input type="checkbox" data-k="fixPreview"></label></div>
<div class="rs-msg" data-k="msg"></div>
<div class="rs-issues" data-k="issues" style="display:none"></div>`;
		const q = <T extends HTMLElement>(k: string): T => this.el.querySelector(`[data-k="${k}"]`) as T;
		q<HTMLInputElement>('freq').addEventListener('input', (e) => cb.onFreq(Number((e.target as HTMLInputElement).value)));
		q<HTMLInputElement>('transparency').addEventListener('change', (e) => cb.onTransparency(Number((e.target as HTMLInputElement).value)));
		q<HTMLInputElement>('transparency').addEventListener('input', (e) => {
			q('tLabel').textContent = `${(e.target as HTMLInputElement).value}%`;
		});
		q<HTMLSelectElement>('plane').addEventListener('change', (e) => cb.onPlane(Number((e.target as HTMLSelectElement).value)));
		q('modeOverlay').addEventListener('click', () => cb.onMode('overlay'));
		q('modeColor').addEventListener('click', () => cb.onMode('color'));
		q<HTMLInputElement>('animate').addEventListener('change', (e) => cb.onAnimate((e.target as HTMLInputElement).checked));
		q('fix').addEventListener('click', () => cb.onFix());
		q<HTMLInputElement>('fixPreview').addEventListener('change', (e) => cb.onFixPreview((e.target as HTMLInputElement).checked));
		q('modeBands').addEventListener('click', () => cb.onMode('bands'));
		q('refresh').addEventListener('click', () => cb.onRefresh());
		q('panel').addEventListener('click', () => cb.onPanel());
		q('close').addEventListener('click', () => cb.onClose());
		this.bindDrag(this.el.querySelector('.rs-head') as HTMLElement);
	}

	mount(parent: HTMLElement, anchor: DOMRect): void {
		document.head.appendChild(this.style);
		parent.appendChild(this.el);
		if (!this.placed) {
			this.placed = true;
			this.moveTo(anchor.left + 14, anchor.top + 14);
		}
	}

	unmount(): void {
		this.el.remove();
		this.style.remove();
	}

	/** 以视口坐标定位（父容器可能是 fixed 的包含块，先归零再用实测偏移修正） */
	private moveTo(x: number, y: number): void {
		this.el.style.left = '0px';
		this.el.style.top = '0px';
		const r = this.el.getBoundingClientRect();
		this.el.style.left = `${x - r.left}px`;
		this.el.style.top = `${y - r.top}px`;
	}

	private bindDrag(handle: HTMLElement): void {
		let start: { x: number; y: number; l: number; t: number } | null = null;
		handle.addEventListener('mousedown', (e) => {
			if ((e.target as HTMLElement).closest('button,select,input')) return;
			const r = this.el.getBoundingClientRect();
			start = { x: e.clientX, y: e.clientY, l: r.left, t: r.top };
			e.preventDefault();
		});
		window.addEventListener('mousemove', (e) => {
			if (start) this.moveTo(start.l + e.clientX - start.x, start.t + e.clientY - start.y);
		});
		window.addEventListener('mouseup', () => {
			start = null;
		});
	}

	update(s: HudState): void {
		this.state = s;
		const q = <T extends HTMLElement>(k: string): T => this.el.querySelector(`[data-k="${k}"]`) as T;
		q('net').textContent = s.net || '点选一条走线';
		q('spin').innerHTML = s.busy ? '<span class="rs-spin"></span>' : '';
		q<HTMLInputElement>('freq').value = String(s.freqIdx);
		q('freqLabel').textContent = FREQ_LABEL[s.freqIdx];
		q<HTMLInputElement>('transparency').value = String(s.transparency);
		q('tLabel').textContent = `${s.transparency}%`;
		q('info').textContent = s.drawInfo;
		q('modeOverlay').classList.toggle('rs-on', s.mode === 'overlay');
		q('modeColor').classList.toggle('rs-on', s.mode === 'color');
		q<HTMLInputElement>('animate').checked = s.animate;
		q('animWrap').style.display = s.mode === 'overlay' ? '' : 'none';
		q('modeBands').classList.toggle('rs-on', s.mode === 'bands');
		const a = s.analysis;
		const key = a ? `${a.net}|${a.freq}|${a.planes.map((p) => p.name).join(',')}|${s.plane}|${a.issues.length}|${a.metrics.deltaLnH}` : 'none';
		if (key !== this.lastKey) {
			this.lastKey = key;
			const sel = q<HTMLSelectElement>('plane');
			sel.innerHTML = a ? a.planes.map((p, i) => `<option value="${i}">${esc(p.name)}${p.net ? ` · ${esc(p.net)}` : ''}${p.ok ? '' : '（不连通）'}</option>`).join('') : '';
			sel.value = String(s.plane);
			sel.style.display = a && a.planes.length ? '' : 'none';
			this.renderMetrics(a);
		}
		q('msg').textContent = s.message;
		q('msg').style.display = s.message ? '' : 'none';
		this.renderFix(s);
	}

	private renderFix(s: HudState): void {
		const q = <T extends HTMLElement>(k: string): T => this.el.querySelector(`[data-k="${k}"]`) as T;
		const fx = s.fix;
		q('fixRow').style.display = s.analysis && (fx.available || fx.report || fx.busy) ? '' : 'none';
		const btn = q<HTMLButtonElement>('fix');
		btn.disabled = fx.busy || !s.analysis;
		btn.textContent = fx.busy ? '搜索中…' : fx.report ? '重新搜索' : '修复建议';
		const r = fx.report;
		const f2 = (v: number | undefined): string => (v === undefined ? '—' : v.toFixed(2));
		let info: string;
		if (r) {
			const caps = r.fixes.filter((f) => f.kind === 'cap').length;
			const vias = r.fixes.filter((f) => f.kind === 'via').length;
			const what = [caps ? `${caps} 颗电容` : '', vias ? `${vias} 个过孔` : ''].filter(Boolean).join('、');
			info = r.fixes.length ? `补 <b>${what}</b>：ΔL ${f2(r.before)} → <b>${f2(r.after)}</b> nH` : `没找到能改善的位置${r.skipped[0] ? `（${esc(r.skipped[0].reason)}）` : ''}`;
			if (r.fixes.length && r.skipped.length) info += ` · ${r.skipped.length} 处没找到`;
		}
		else info = fx.busy ? '正在换层过孔附近搜索…' : '换层处回流转移不畅，可自动找位置';
		q('fixInfo').innerHTML = info;
		q('fixInfo').title = r ? r.fixes.map((f, i) => `${i + 1}. ${f.kind === 'cap' ? `电容 ${f.at.nets.join('–')}` : `${f.at.nets[0]} 过孔`}，距换层过孔 ${f.distanceMm.toFixed(2)} mm，ΔL ${f.deltaLBefore.toFixed(2)} → ${f.deltaLAfter.toFixed(2)} nH`).join('\n') : '';
		q('fixPrevWrap').style.display = r && r.fixes.length ? '' : 'none';
		q<HTMLInputElement>('fixPreview').checked = fx.preview;
	}

	private renderMetrics(a: NetAnalysis | null): void {
		const q = <T extends HTMLElement>(k: string): T => this.el.querySelector(`[data-k="${k}"]`) as T;
		const box = q('metrics');
		const list = q('issues');
		if (!a) {
			box.innerHTML = '';
			list.style.display = 'none';
			return;
		}
		const m = a.metrics;
		const dl = m.deltaLnH;
		const cls = dl === undefined ? '' : dl < 0.2 ? 'rs-good' : dl < 1 ? 'rs-warn' : 'rs-bad';
		const shown = a.issues.filter((i) => i.severity !== 'low');
		const hi = a.issues.filter((i) => i.severity === 'high').length;
		box.innerHTML = `<span title="相对理想参考（同端点、实心平面、换层原位回流）的附加环路电感">ΔL <b class="${cls}">${dl === undefined ? '—' : `${dl.toFixed(2)} nH`}</b></span>
<span>绕行 <b class="${m.detourMm > 3 ? 'rs-warn' : ''}">+${m.detourMm.toFixed(1)} mm</b></span>
<span>环路 <b>${m.loopAreaMm2 === undefined ? '—' : `${m.loopAreaMm2.toFixed(1)} mm²`}</b></span>
<span class="rs-grow"></span>
<button data-k="issuesBtn" class="${hi ? 'rs-bad' : shown.length ? 'rs-warn' : 'rs-good'}">${shown.length ? `⚠ ${shown.length} 个问题 ${this.issuesOpen ? '▴' : '▾'}` : '✓ 无问题'}</button>`;
		const btn = box.querySelector('[data-k="issuesBtn"]') as HTMLButtonElement;
		btn.addEventListener('click', () => {
			this.issuesOpen = !this.issuesOpen;
			this.lastKey = '';
			if (this.state) this.update(this.state);
		});
		list.style.display = this.issuesOpen && shown.length ? '' : 'none';
		list.innerHTML = a.issues.map((iss, i) => (iss.severity === 'low' ? '' : `<div class="rs-issue" data-i="${i}"><span class="rs-sev" style="background:${SEV_COLOR[iss.severity]}" title="严重度：${SEV_LABEL[iss.severity]}">${i + 1}</span><span><b>${KIND_LABEL[iss.kind] ?? iss.kind}</b> ${esc(iss.message)}</span></div>`)).join('');
		list.querySelectorAll('.rs-issue').forEach((el) => el.addEventListener('click', () => this.cb.onIssue(a.issues[Number((el as HTMLElement).dataset.i)])));
	}
}
