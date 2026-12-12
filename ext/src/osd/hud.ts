/**
 * OSD 控制条（面向新手）：一句话结论 → 问题卡片（为什么 / 怎么改）→ 自动找修复位置；
 * 显示方式、频率、参考层、透明度等收进"⚙ 显示设置"，"？"里是图例和回流的简明教学。可拖动。
 * 回流图形见 overlay.ts / image.ts / native.ts，说明文字见 shared/explain.ts。
 */
import type { NetAnalysis, Issue } from '../../../core/src/analyze.ts';
import type { FixReport, ScanRow } from '../panel/engine-core.ts';
import { FREQ_LABEL, SEV_COLOR, osdColor } from '../shared/viz.ts';
import { CLASS_TAG, ISSUE_TEXT, METRIC_HELP, VERDICT_COLOR, VERDICT_LABEL, levelFrom, signalClass, verdict, type SignalClass, type VerdictLevel } from '../shared/explain.ts';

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
	/** 画布上是否显示图例 */
	legend: boolean;
	busy: boolean;
	message: string;
	/** 绘制统计（图形数、耗时） */
	drawInfo: string;
	/** 修复建议：当前网络有换层类问题时可用 */
	fix: { available: boolean; busy: boolean; report: FixReport | null; preview: boolean };
	/** 全板体检 */
	scan: { busy: boolean; done: number; total: number; current: string; rows: ScanRow[] | null; show: boolean; stale: boolean };
}

export interface HudCallbacks {
	onFreq: (idx: number) => void;
	onTransparency: (v: number) => void;
	onMode: (m: OsdMode) => void;
	onAnimate: (on: boolean) => void;
	onLegend: (on: boolean) => void;
	onFix: () => void;
	onFixPreview: (on: boolean) => void;
	onScan: () => void;
	onScanPick: (net: string) => void;
	onSpots: (on: boolean) => void;
	onPlane: (idx: number) => void;
	onIssue: (issue: Issue) => void;
	onRefresh: () => void;
	onPanel: () => void;
	onClose: () => void;
}

/** 与画布热力图同一色标的 CSS 渐变 */
function heatGradient(): string {
	const stops = [0, 0.25, 0.5, 0.75, 0.9, 1].map((u) => {
		const [r, g, b] = osdColor(u);
		return `rgb(${r},${g},${b}) ${Math.round(u * 100)}%`;
	});
	return `linear-gradient(90deg,${stops.join(',')})`;
}

const CSS = `
#returnscope-hud{position:fixed;z-index:6;width:408px;background:rgba(15,19,25,.95);color:#d7dee7;border:1px solid #2b3440;border-radius:12px;
 font:12.5px/1.55 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;box-shadow:0 10px 32px rgba(0,0,0,.5);user-select:none;overflow:hidden}
#returnscope-hud *{box-sizing:border-box}
#returnscope-hud [hidden]{display:none!important}
#returnscope-hud button,#returnscope-hud select{font:inherit;color:#d7dee7;background:#1c232c;border:1px solid #2f3a47;border-radius:6px;padding:2px 8px;cursor:pointer;
 min-width:0;max-width:none;width:auto;height:auto;margin:0;line-height:1.45;box-shadow:none;text-transform:none;letter-spacing:normal;flex:none;opacity:1}
#returnscope-hud input[type=range]{opacity:1;position:static;appearance:auto;-webkit-appearance:auto;height:auto;margin:0;background:transparent;border:0}
#returnscope-hud span,#returnscope-hud div,#returnscope-hud b{min-width:0}
#returnscope-hud .rs-tgl{display:inline-flex;align-items:center;gap:6px;background:transparent;border-color:transparent;padding:2px 4px;color:#a9b5c2}
#returnscope-hud .rs-tgl:hover{border-color:transparent;color:#fff}
#returnscope-hud .rs-sw{width:26px;height:14px;border-radius:7px;background:#2f3a47;position:relative;flex:none;transition:background .15s}
#returnscope-hud .rs-sw:after{content:"";position:absolute;left:2px;top:2px;width:10px;height:10px;border-radius:50%;background:#9fb0c2;transition:left .15s}
#returnscope-hud .rs-tgl.rs-on .rs-sw{background:#1f6feb}
#returnscope-hud .rs-tgl.rs-on .rs-sw:after{left:14px;background:#fff}
#returnscope-hud button:hover,#returnscope-hud select:hover{border-color:#4cc2ff}
#returnscope-hud button:disabled{opacity:.55;cursor:default}
#returnscope-hud .rs-head{display:flex;align-items:center;gap:7px;padding:8px 10px 7px 12px;cursor:move;background:linear-gradient(180deg,#18202a,#141a21);border-bottom:1px solid #232c37}
#returnscope-hud .rs-logo{width:10px;height:10px;border-radius:50%;flex:none;background:conic-gradient(#4cc2ff,#2ecc71,#f5d33b,#ff9f43,#4cc2ff);box-shadow:0 0 8px rgba(76,194,255,.6)}
#returnscope-hud .rs-brand{font-weight:700;color:#fff;letter-spacing:.5px;white-space:nowrap;flex:none}
#returnscope-hud .rs-net{font-family:ui-monospace,Consolas,monospace;font-size:12px;color:#7ee787;background:#0f2a18;border:1px solid #1f4d2c;border-radius:5px;padding:0 6px;max-width:170px;min-width:40px!important;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:0 1 auto}
#returnscope-hud .rs-net.rs-empty{color:#8b98a5;background:transparent;border-color:transparent;font-family:inherit}
#returnscope-hud .rs-grow{flex:1}
#returnscope-hud .rs-ico{width:24px!important;min-width:24px!important;height:24px!important;padding:0;display:grid;place-items:center;flex:none;border-color:transparent;background:transparent;font-size:13px;color:#9fb0c2}
#returnscope-hud .rs-ico:hover{background:#222c37;border-color:#2f3a47;color:#fff}
#returnscope-hud .rs-ico.rs-on{background:#16324a;border-color:#2b6a99;color:#cfeaff}
#returnscope-hud .rs-verdict{display:flex;align-items:center;gap:9px;padding:10px 12px 4px}
#returnscope-hud .rs-pill{flex:none;font-weight:700;font-size:12px;color:#0b0f14;border-radius:999px;padding:1px 10px}
#returnscope-hud .rs-sum{color:#eef3f8;font-size:13px;font-weight:600}
#returnscope-hud .rs-metrics{display:flex;flex-wrap:wrap;gap:4px 12px;padding:0 12px 8px;color:#8b98a5;font-size:11.5px}
#returnscope-hud .rs-metrics span{cursor:help;border-bottom:1px dotted #46525f}
#returnscope-hud .rs-metrics b{color:#d7dee7;font-weight:600}
#returnscope-hud .rs-msg{color:#9aa7b4;padding:0 12px 8px;font-size:11.5px}
#returnscope-hud .rs-issues{max-height:236px;overflow:auto;border-top:1px solid #232c37}
#returnscope-hud .rs-issue{display:flex;gap:9px;padding:8px 12px;cursor:pointer;border-bottom:1px solid #1d252f}
#returnscope-hud .rs-issue:hover{background:#18212b}
#returnscope-hud .rs-nums{flex:none;display:flex;flex-direction:column;gap:4px;margin-top:1px}
#returnscope-hud .rs-num{flex:none;width:19px!important;min-width:19px!important;height:19px!important;border-radius:50%;display:grid;place-items:center;font-weight:700;color:#111;font-size:11px;padding:0;border:0;line-height:1}
#returnscope-hud .rs-num:hover{outline:2px solid #fff}
#returnscope-hud .rs-cnt{color:#8b98a5;font-weight:400;font-size:11px;margin-left:4px}
#returnscope-hud .rs-prev{flex:none;font-size:11px;font-weight:600;color:#39ff88;border:1px solid #2ea043;border-radius:999px;padding:0 7px}
#returnscope-hud .rs-ititle{color:#fff;font-weight:600}
#returnscope-hud .rs-sevtag{font-size:10.5px;font-weight:600;border-radius:4px;padding:0 5px;margin-left:6px;vertical-align:1px}
#returnscope-hud .rs-iwhy{color:#a9b5c2;font-size:11.5px}
#returnscope-hud .rs-ifix{color:#cfe9d6;font-size:11.5px}
#returnscope-hud .rs-ifix:before{content:"怎么改：";color:#2ecc71;font-weight:600}
#returnscope-hud .rs-ok{padding:8px 12px;color:#9bd77a;border-top:1px solid #232c37;font-size:12px}
#returnscope-hud .rs-fix{display:flex;align-items:center;gap:8px;padding:8px 12px;border-top:1px solid #232c37;background:#121a14}
#returnscope-hud .rs-fix button{border-color:#2ea043;color:#7ee787;background:#132a1a;white-space:nowrap}
#returnscope-hud .rs-fix button:hover{border-color:#56d364}
#returnscope-hud .rs-fixinfo{color:#9fb0a5;font-size:11.5px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}
#returnscope-hud .rs-fixinfo b{color:#39ff88}
#returnscope-hud label{display:inline-flex;align-items:center;gap:5px;color:#a9b5c2;white-space:nowrap;cursor:pointer}
#returnscope-hud .rs-panel{border-top:1px solid #232c37;padding:9px 12px 10px;background:#11161d}
#returnscope-hud .rs-field{display:flex;align-items:center;gap:8px;min-height:28px}
#returnscope-hud .rs-field>span:first-child{width:92px;flex:none;color:#8b98a5;white-space:nowrap}
#returnscope-hud .rs-field b{color:#fff;font-weight:600;min-width:52px}
#returnscope-hud .rs-field select{flex:1;min-width:0}
#returnscope-hud .rs-hint{cursor:help;color:#5f6d7b;margin-left:2px}
#returnscope-hud input[type=range]{flex:1;accent-color:#4cc2ff;cursor:pointer;min-width:0}
#returnscope-hud input[type=checkbox]{accent-color:#4cc2ff}
#returnscope-hud .rs-seg{display:flex}
#returnscope-hud .rs-seg button{border-radius:0;margin-left:-1px;padding:2px 10px}
#returnscope-hud .rs-seg button:first-child{border-radius:6px 0 0 6px;margin-left:0}
#returnscope-hud .rs-seg button:last-child{border-radius:0 6px 6px 0}
#returnscope-hud .rs-seg button.rs-on{background:#1f6feb;border-color:#1f6feb;color:#fff;position:relative}
#returnscope-hud .rs-dim{color:#66737f;font-size:11px}
#returnscope-hud .rs-help{max-height:340px;overflow:auto;font-size:12px;color:#b7c3cf;user-select:text}
#returnscope-hud .rs-help h4{margin:4px 0 4px;color:#fff;font-size:12.5px}
#returnscope-hud .rs-help h4:not(:first-child){margin-top:12px}
#returnscope-hud .rs-help p{margin:0 0 4px}
#returnscope-hud .rs-help svg{display:block;width:100%;height:auto;margin:6px 0 2px;border-radius:8px;background:#0b0f14}
#returnscope-hud .rs-cap{display:flex;justify-content:space-around;color:#8b98a5;font-size:11px;margin-bottom:2px}
#returnscope-hud .rs-leg{list-style:none;margin:2px 0;padding:0;display:grid;grid-template-columns:1fr 1fr;gap:4px 10px}
#returnscope-hud .rs-leg li{display:flex;align-items:center;gap:7px;font-size:11.5px}
#returnscope-hud .rs-li{width:26px;height:12px;flex:none;position:relative}
#returnscope-hud .rs-li.heat{height:8px;border-radius:3px;background:${heatGradient()}}
#returnscope-hud .rs-li.flow{border-top:2px dashed #fff;height:0;margin-top:1px}
#returnscope-hud .rs-li.trace{border-top:2px solid #fff;height:0}
#returnscope-hud .rs-li.term,#returnscope-hud .rs-li.xfer,#returnscope-hud .rs-li.fix,#returnscope-hud .rs-li.issue{width:12px;height:12px;border-radius:50%;margin:0 7px}
#returnscope-hud .rs-li.term{border:2px solid #70f0ff}
#returnscope-hud .rs-li.xfer{border:2px solid #2ed573}
#returnscope-hud .rs-li.issue{background:#ff4757}
#returnscope-hud .rs-li.fix{border:2px dashed #39ff88}
#returnscope-hud .rs-kinds{margin:2px 0 0;padding-left:16px}
#returnscope-hud .rs-kinds li{margin-bottom:3px}
#returnscope-hud .rs-kinds b{color:#e6edf3}
#returnscope-hud .rs-ico.rs-txt{width:auto!important;min-width:0!important;padding:0 8px;font-size:12px;font-weight:600;color:#cfeaff;border-color:#2b4a63;background:#132233}
#returnscope-hud .rs-ico.rs-txt:hover{background:#18324a}
#returnscope-hud .rs-board p{margin:0 0 8px;color:#a9b5c2;font-size:12px}
#returnscope-hud .rs-go{border-color:#2b6a99;background:#16324a;color:#cfeaff;padding:3px 12px}
#returnscope-hud .rs-prog{height:6px;border-radius:3px;background:#1f2933;overflow:hidden;margin:4px 0 6px}
#returnscope-hud .rs-prog i{display:block;height:100%;background:linear-gradient(90deg,#4cc2ff,#2ecc71);transition:width .2s}
#returnscope-hud .rs-chips{display:flex;gap:6px;flex-wrap:wrap;margin:2px 0 8px;align-items:center}
#returnscope-hud .rs-chip{font-size:11.5px;font-weight:700;color:#0b0f14;border-radius:999px;padding:0 8px}
#returnscope-hud .rs-nets{max-height:228px;overflow:auto;margin:0 -12px;border-top:1px solid #1d252f}
#returnscope-hud .rs-netrow{display:flex;align-items:center;gap:8px;padding:5px 12px;cursor:pointer;border-bottom:1px solid #1a222b}
#returnscope-hud .rs-netrow:hover{background:#18212b}
#returnscope-hud .rs-netrow.rs-cur{background:#14283a}
#returnscope-hud .rs-netname{font-family:ui-monospace,Consolas,monospace;font-size:12px;color:#e6edf3;min-width:0;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#returnscope-hud .rs-netwhy{color:#8b98a5;font-size:11.5px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#returnscope-hud .rs-netdl{color:#6e7b88;font-size:11px;white-space:nowrap}
#returnscope-hud .rs-cls{flex:none;font-size:10.5px;border-radius:4px;padding:0 4px;border:1px solid #3a4654;color:#9fb0c2;cursor:help}
#returnscope-hud .rs-cls.fast{border-color:#2b6a99;color:#8fd3ff}
#returnscope-hud .rs-boardfoot{display:flex;align-items:center;gap:8px;margin-top:8px}
#returnscope-hud .rs-spin{width:12px;height:12px;border:2px solid #4cc2ff;border-top-color:transparent;border-radius:50%;animation:rs-spin .8s linear infinite;display:inline-block;flex:none}
@keyframes rs-spin{to{transform:rotate(360deg)}}
`;

/** 帮助页插图：左边"好"（回流在走线正下方），右边"差"（铜皮有缝，回流绕路） */
const ILLUSTRATION = `<svg viewBox="0 0 360 120" xmlns="http://www.w3.org/2000/svg">
<defs><radialGradient id="rsg" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#fff2a8"/><stop offset=".45" stop-color="#f5a524" stop-opacity=".85"/><stop offset="1" stop-color="#2ecc71" stop-opacity="0"/></radialGradient></defs>
<rect x="10" y="14" width="160" height="94" rx="6" fill="#3a1a1a"/><rect x="190" y="14" width="160" height="94" rx="6" fill="#3a1a1a"/>
<ellipse cx="90" cy="61" rx="78" ry="13" fill="url(#rsg)"/>
<line x1="20" y1="61" x2="160" y2="61" stroke="#fff" stroke-width="3" stroke-linecap="round"/>
<path d="M150 66 H30" stroke="#fff" stroke-width="1.5" stroke-dasharray="5 5" fill="none"/><path d="M36 62 l-7 4 7 4" stroke="#fff" fill="none" stroke-width="1.5"/>
<rect x="266" y="14" width="8" height="70" fill="#0b0f14"/>
<path d="M341 66 C320 66 300 92 288 94 C276 96 262 96 252 94 C240 92 222 66 199 66" stroke="#fff" stroke-width="1.5" stroke-dasharray="5 5" fill="none"/>
<ellipse cx="270" cy="96" rx="34" ry="9" fill="url(#rsg)" opacity=".9"/>
<line x1="200" y1="61" x2="340" y2="61" stroke="#fff" stroke-width="3" stroke-linecap="round"/>
<circle cx="270" cy="61" r="9" fill="#ff4757"/><text x="270" y="65" text-anchor="middle" font-size="11" font-weight="700" fill="#111">1</text>
</svg>`;

function esc(s: string): string {
	return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

const SEV_BG = { high: 'rgba(255,71,87,.18)', medium: 'rgba(255,165,2,.18)', low: 'rgba(236,204,104,.15)' } as const;
const SEV_WORD = { high: '严重', medium: '注意', low: '提示' } as const;

export class Hud {
	readonly el: HTMLDivElement;
	private style: HTMLStyleElement;
	private cb: HudCallbacks;
	private lastKey = '';
	private state: HudState | null = null;
	private placed = false;
	private panel: 'none' | 'settings' | 'help' | 'board' = 'none';
	private boardKey = '';

	constructor(cb: HudCallbacks) {
		this.cb = cb;
		this.style = document.createElement('style');
		this.style.id = 'returnscope-hud-style';
		this.style.textContent = CSS;
		this.el = document.createElement('div');
		this.el.id = 'returnscope-hud';
		this.el.innerHTML = `
<div class="rs-head"><span class="rs-logo"></span><span class="rs-brand">回流透视</span><span class="rs-net rs-empty" data-k="net">—</span><span data-k="spin"></span><span class="rs-grow"></span>
	<button class="rs-ico rs-txt" data-k="board" title="全板体检：把整块板的网络都算一遍，问题点标在画布上，最差的排在前面">体检</button><button class="rs-ico" data-k="help" title="怎么看这张图">?</button><button class="rs-ico" data-k="gear" title="显示设置">⚙</button><button class="rs-ico" data-k="panel" title="打开详细面板：大图、层叠截面、扫频">⤢</button><button class="rs-ico" data-k="close" title="关闭回流透视">✕</button></div>
<div class="rs-verdict"><span class="rs-pill" data-k="pill">—</span><span class="rs-cls" data-k="cls" hidden></span><span class="rs-sum" data-k="sum"></span><span class="rs-grow"></span><span class="rs-prev" data-k="prevTag" title="正在预览补上建议元件之后的结果" hidden>预览修复后</span></div>
<div class="rs-metrics" data-k="metrics"></div>
<div class="rs-msg" data-k="msg"></div>
<div class="rs-issues" data-k="issues"></div>
<div class="rs-fix" data-k="fixRow" hidden><button data-k="fix" title="在换层过孔附近找满足间距的位置，补去耦电容或地过孔，并重新计算效果">✦ 自动找修复位置</button><span class="rs-fixinfo" data-k="fixInfo"></span><button class="rs-tgl" data-k="fixPreview" title="画布和上面的结论切换成“补上之后”的样子"><span class="rs-sw"></span>预览</button></div>
<div class="rs-panel rs-board" data-k="boardBox" hidden></div>
<div class="rs-panel" data-k="settings" hidden>
	<div class="rs-field"><span>显示方式</span><span class="rs-seg"><button data-k="modeOverlay" title="叠加在画布上方，随视图同步；不改工程、不切图层，可以边看边布线">叠加</button><button data-k="modeColor" title="做成一张图片放在文档层；查看期间当前层切到文档层">彩色图</button><button data-k="modeBands" title="顶层装配层上的单色等值区域">等值区</button></span></div>
	<div class="rs-field"><span>查看哪层铜<span class="rs-hint" title="${esc(METRIC_HELP.plane)}">ⓘ</span></span><select data-k="plane"></select></div>
	<div class="rs-field"><span>信号频率<span class="rs-hint" title="${esc(METRIC_HELP.freq)}">ⓘ</span></span><input type="range" data-k="freq" min="0" max="${FREQ_LABEL.length - 1}" step="1"><b data-k="freqLabel"></b></div>
	<div class="rs-field"><span>透明度</span><input type="range" data-k="transparency" min="0" max="90" step="5"><b data-k="tLabel"></b></div>
	<div class="rs-field"><span>画面</span><button class="rs-tgl" data-k="animate" title="流线上的短划沿回流方向流动"><span class="rs-sw"></span>流线动画</button><button class="rs-tgl" data-k="legend" title="在画布左下角显示图例"><span class="rs-sw"></span>图例</button></div>
	<div class="rs-field rs-dim"><button data-k="refresh" title="改了板子后，重新读取 PCB 再算">⟳ 重新读取 PCB</button><span data-k="info"></span></div>
</div>
<div class="rs-panel rs-help" data-k="helpBox" hidden>
	<h4>回流是什么？</h4>
	<p>电流总要走一个圈：信号从走线上过去，回流从相邻那层铜皮（地或电源）回来。高速信号的回流会紧贴在走线正下方走，这样圈最小、最安静。</p>
	<p>铜皮上有缝、换层处没有就近的过孔或电容时，回流只能绕路，圈变大，就容易辐射、串扰，过不了 EMC。</p>
	${ILLUSTRATION}
	<div class="rs-cap"><span>好：回流贴着走线</span><span>差：被缝挡住，绕路</span></div>
	<h4>画布上的图怎么看</h4>
	<ul class="rs-leg">
		<li><span class="rs-li heat"></span>回流电流，越亮越集中</li>
		<li><span class="rs-li flow"></span>回流流动方向</li>
		<li><span class="rs-li trace"></span>你选中的信号线</li>
		<li><span class="rs-li issue"></span>问题位置（编号同列表）</li>
		<li><span class="rs-li term"></span>回流进出铜皮的位置</li>
		<li><span class="rs-li xfer"></span>换层处回流转移的位置</li>
		<li><span class="rs-li fix"></span>建议补的电容 / 过孔</li>
	</ul>
	<h4>结论怎么来的</h4>
	<p>优秀 / 良好 / 一般 / 较差，综合了问题的严重程度和"多出来的环路电感 ΔL"。只要有一处高危问题就判为较差。</p>
	<h4>常见问题怎么改</h4>
	<ul class="rs-kinds">${(['split-crossing', 'no-return-via', 'plane-edge', 'no-reference'] as const).map((k) => `<li><b>${ISSUE_TEXT[k].title}</b>：${esc(ISSUE_TEXT[k].fix)}</li>`).join('')}</ul>
	<h4>小技巧</h4>
	<p>点画布上另一条走线就会切换；点问题卡片会跳到那个位置；控制条可以拖到任何地方。</p>
</div>`;
		const q = <T extends HTMLElement>(k: string): T => this.el.querySelector(`[data-k="${k}"]`) as T;
		q<HTMLInputElement>('freq').addEventListener('input', (e) => cb.onFreq(Number((e.target as HTMLInputElement).value)));
		q<HTMLInputElement>('transparency').addEventListener('change', (e) => cb.onTransparency(Number((e.target as HTMLInputElement).value)));
		q<HTMLInputElement>('transparency').addEventListener('input', (e) => {
			q('tLabel').textContent = `${(e.target as HTMLInputElement).value}%`;
		});
		q<HTMLSelectElement>('plane').addEventListener('change', (e) => cb.onPlane(Number((e.target as HTMLSelectElement).value)));
		q('modeOverlay').addEventListener('click', () => cb.onMode('overlay'));
		q('modeColor').addEventListener('click', () => cb.onMode('color'));
		q('modeBands').addEventListener('click', () => cb.onMode('bands'));
		q('animate').addEventListener('click', () => cb.onAnimate(!this.state?.animate));
		q('legend').addEventListener('click', () => cb.onLegend(!this.state?.legend));
		q('fix').addEventListener('click', () => cb.onFix());
		q('fixPreview').addEventListener('click', () => cb.onFixPreview(!this.state?.fix.preview));
		q('refresh').addEventListener('click', () => cb.onRefresh());
		q('panel').addEventListener('click', () => cb.onPanel());
		q('close').addEventListener('click', () => cb.onClose());
		q('gear').addEventListener('click', () => this.toggle('settings'));
		q('help').addEventListener('click', () => this.toggle('help'));
		q('board').addEventListener('click', () => this.toggle('board'));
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

	/** 体检、设置、帮助三个面板互斥展开 */
	toggle(p: 'settings' | 'help' | 'board', force?: boolean): void {
		this.panel = force === true ? p : force === false ? 'none' : this.panel === p ? 'none' : p;
		const q = <T extends HTMLElement>(k: string): T => this.el.querySelector(`[data-k="${k}"]`) as T;
		q('settings').hidden = this.panel !== 'settings';
		q('helpBox').hidden = this.panel !== 'help';
		q('boardBox').hidden = this.panel !== 'board';
		q('gear').classList.toggle('rs-on', this.panel === 'settings');
		q('help').classList.toggle('rs-on', this.panel === 'help');
		q('board').classList.toggle('rs-on', this.panel === 'board');
		if (this.panel === 'board' && this.state) this.renderBoard(this.state);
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
		q('net').classList.toggle('rs-empty', !s.net);
		q('spin').innerHTML = s.busy || s.fix.busy ? '<span class="rs-spin"></span>' : '';
		q<HTMLInputElement>('freq').value = String(s.freqIdx);
		q('freqLabel').textContent = FREQ_LABEL[s.freqIdx];
		q<HTMLInputElement>('transparency').value = String(s.transparency);
		q('tLabel').textContent = `${s.transparency}%`;
		q('info').textContent = s.drawInfo;
		q('modeOverlay').classList.toggle('rs-on', s.mode === 'overlay');
		q('modeColor').classList.toggle('rs-on', s.mode === 'color');
		q('modeBands').classList.toggle('rs-on', s.mode === 'bands');
		q('animate').classList.toggle('rs-on', s.animate);
		q('legend').classList.toggle('rs-on', s.legend);
		q('animate').hidden = s.mode !== 'overlay';
		// 预览修复后：结论、指标、问题列表都换成修复后的结果，与画布上的编号一致
		const preview = !!(s.fix.preview && s.fix.report && s.fix.report.net === s.analysis?.net);
		const a = preview ? s.fix.report!.analysis : s.analysis;
		q('prevTag').hidden = !preview;
		const key = a ? `${preview}|${a.net}|${a.freq}|${a.planes.map((p) => p.name).join(',')}|${s.plane}|${a.issues.length}|${a.metrics.deltaLnH}` : `none|${s.net}`;
		if (key !== this.lastKey) {
			this.lastKey = key;
			const sel = q<HTMLSelectElement>('plane');
			sel.innerHTML = a ? a.planes.map((p, i) => `<option value="${i}">${esc(p.name)}${p.net ? ` · ${esc(p.net)}` : ''}${p.ok ? '' : '（不连通）'}</option>`).join('') : '';
			sel.value = String(s.plane);
			sel.disabled = !a || a.planes.length < 2;
			this.renderVerdict(a);
			this.renderIssues(a);
		}
		q('msg').textContent = s.message;
		q('msg').hidden = !s.message;
		this.renderFix(s);
		if (this.panel === 'board') this.renderBoard(s);
	}

	/** 全板体检：开始按钮 / 进度 / 汇总 + 最差网络列表（点一行看那条网络） */
	private renderBoard(s: HudState): void {
		const box = this.el.querySelector('[data-k="boardBox"]') as HTMLElement;
		const sc = s.scan;
		const rows = sc.rows ?? [];
		const key = `${sc.busy}|${sc.done}|${rows.length}|${sc.show}|${sc.stale}|${s.net}`;
		if (key === this.boardKey) return;
		this.boardKey = key;
		const lv = (r: ScanRow): VerdictLevel => levelFrom(r);
		const rank: Record<VerdictLevel, number> = { bad: 0, warn: 1, ok: 2, good: 3, na: 4 };
		const crank: Record<SignalClass, number> = { fast: 0, other: 1, slow: 2, power: 3 };
		let html = '';
		if (!sc.rows && !sc.busy) {
			html = `<p>把整块板的每条信号网络都算一遍：问题点会标在画布上，最差的网络排在最前面，点一下就能看那条网络的回流。</p>
<button class="rs-go" data-a="scan">开始体检</button><span class="rs-dim" style="margin-left:8px">约需几十秒，期间可以继续操作</span>`;
		}
		else {
			if (sc.busy) {
				const pct = sc.total ? Math.round((sc.done / sc.total) * 100) : 0;
				html += `<div class="rs-dim">正在检查 ${sc.done}/${sc.total} · ${esc(sc.current)}</div><div class="rs-prog"><i style="width:${pct}%"></i></div>`;
			}
			const count: Record<VerdictLevel, number> = { bad: 0, warn: 0, ok: 0, good: 0, na: 0 };
			for (const r of rows) count[lv(r)]++;
			const spots = rows.reduce((n, r) => n + (r.spots ?? []).filter((x) => x.severity !== 'low').length, 0);
			html += `<div class="rs-chips">${(['bad', 'warn', 'ok', 'good'] as VerdictLevel[]).map((l) => `<span class="rs-chip" style="background:${VERDICT_COLOR[l]}">${VERDICT_LABEL[l]} ${count[l]}</span>`).join('')}<span class="rs-dim">共 ${rows.length} 条网络 · 问题点 ${spots} 处</span></div>`;
			if (sc.stale) html += `<p style="color:#f5a524">板子改过了，结果可能已过时，可以重新体检。</p>`;
			const sorted = [...rows].sort((p, q) => rank[lv(p)] - rank[lv(q)] || crank[signalClass(p.net)] - crank[signalClass(q.net)] || (q.high - p.high) || ((q.deltaLnH ?? -1) - (p.deltaLnH ?? -1)));
			const capped = rows.filter((r) => r.high && ['slow', 'power'].includes(signalClass(r.net))).length;
			if (capped) html += `<p class="rs-dim" style="margin:-2px 0 8px">另有 ${capped} 条低速信号或电源走线也有回流问题，影响较小，已判为"一般"并排在后面。</p>`;
			html += `<div class="rs-nets">${sorted.map((r) => {
				const l = lv(r);
				const worst = (r.spots ?? []).slice().sort((p, q) => (p.severity === 'high' ? 0 : p.severity === 'medium' ? 1 : 2) - (q.severity === 'high' ? 0 : q.severity === 'medium' ? 1 : 2))[0];
				const why = l === 'good' || l === 'ok' ? '回流基本跟着走线' : worst ? ISSUE_TEXT[worst.kind]?.short ?? '' : r.ok ? '回流绕行偏多' : '无法分析';
				const tag = CLASS_TAG[signalClass(r.net)];
				return `<div class="rs-netrow${r.net === s.net ? ' rs-cur' : ''}" data-net="${esc(r.net)}" title="${esc(r.top ?? '')}"><span class="rs-chip" style="background:${VERDICT_COLOR[l]}">${VERDICT_LABEL[l]}</span><span class="rs-netname">${esc(r.net)}</span>${tag ? `<span class="rs-cls ${signalClass(r.net)}" title="${esc(tag.tip)}">${tag.text}</span>` : ''}<span class="rs-netwhy">${esc(why)}</span><span class="rs-netdl">${r.deltaLnH === undefined ? '' : `ΔL ${r.deltaLnH.toFixed(1)}`}</span></div>`;
			}).join('')}</div>`;
			html += `<div class="rs-boardfoot"><button class="rs-tgl${sc.show ? ' rs-on' : ''}" data-a="spots" title="在画布上标出所有网络的问题点"><span class="rs-sw"></span>画布上标出问题点</button><span class="rs-grow"></span>${sc.busy ? '' : '<button data-a="scan">↻ 重新体检</button>'}</div>`;
		}
		box.innerHTML = html;
		box.querySelectorAll<HTMLElement>('[data-a="scan"]').forEach((b) => b.addEventListener('click', () => this.cb.onScan()));
		box.querySelectorAll<HTMLElement>('[data-a="spots"]').forEach((b) => b.addEventListener('click', () => this.cb.onSpots(!this.state?.scan.show)));
		box.querySelectorAll<HTMLElement>('.rs-netrow').forEach((el) => el.addEventListener('click', () => this.cb.onScanPick(el.dataset.net!)));
	}

	private renderVerdict(a: NetAnalysis | null): void {
		const q = <T extends HTMLElement>(k: string): T => this.el.querySelector(`[data-k="${k}"]`) as T;
		const v = verdict(a);
		const pill = q('pill');
		pill.textContent = v.label;
		pill.style.background = v.color;
		pill.hidden = v.label === '—';
		q('sum').textContent = v.summary;
		const tag = a ? CLASS_TAG[signalClass(a.net)] : null;
		const clsEl = q('cls');
		clsEl.hidden = !tag;
		if (tag) {
			clsEl.textContent = tag.text;
			clsEl.title = tag.tip;
			clsEl.className = `rs-cls ${signalClass(a!.net)}`;
		}
		const box = q('metrics');
		if (!a || v.level === 'na') {
			box.innerHTML = '';
			box.hidden = true;
			return;
		}
		box.hidden = false;
		const m = a.metrics;
		const dl = m.deltaLnH;
		box.innerHTML = [
			`<span title="${esc(METRIC_HELP.detour)}">多绕 <b>${m.detourMm.toFixed(1)} mm</b></span>`,
			`<span title="${esc(METRIC_HELP.loop)}">环路面积 <b>${m.loopAreaMm2 === undefined ? '—' : `${m.loopAreaMm2.toFixed(1)} mm²`}</b></span>`,
			`<span title="${esc(METRIC_HELP.deltaL)}">附加电感 ΔL <b>${dl === undefined ? '—' : `${dl.toFixed(2)} nH`}</b></span>`,
		].join('');
	}

	private renderIssues(a: NetAnalysis | null): void {
		const q = <T extends HTMLElement>(k: string): T => this.el.querySelector(`[data-k="${k}"]`) as T;
		const list = q('issues');
		if (!a || !a.ok) {
			list.innerHTML = '';
			list.hidden = true;
			return;
		}
		const shown = a.issues.map((iss, i) => ({ iss, i })).filter(({ iss }) => iss.severity !== 'low');
		list.hidden = false;
		if (!shown.length) {
			list.innerHTML = `<div class="rs-ok">✓ 没发现回流问题${a.issues.length ? `（另有 ${a.issues.length} 处轻微提示，可在详细面板查看）` : ''}</div>`;
			return;
		}
		// 同类问题合并成一张卡片（说明只写一次），左侧编号与画布上的编号一致，点编号跳到对应位置
		const groups = new Map<string, Array<{ iss: Issue; i: number }>>();
		for (const it of shown) {
			if (!groups.has(it.iss.kind)) groups.set(it.iss.kind, []);
			groups.get(it.iss.kind)!.push(it);
		}
		list.innerHTML = [...groups.values()].map((g) => {
			const iss = g[0].iss;
			const t = ISSUE_TEXT[iss.kind];
			const sev = g.some((x) => x.iss.severity === 'high') ? 'high' : 'medium';
			const c = SEV_COLOR[sev];
			const nums = g.map((x) => `<button class="rs-num" data-i="${x.i}" style="background:${SEV_COLOR[x.iss.severity]}" title="${esc(x.iss.message)}（点击定位）">${x.i + 1}</button>`).join('');
			return `<div class="rs-issue" data-i="${g[0].i}" title="点击定位到第 ${g[0].i + 1} 处"><span class="rs-nums">${nums}</span><div>
<div class="rs-ititle">${esc(t?.title ?? iss.kind)}<span class="rs-sevtag" style="background:${SEV_BG[sev]};color:${c}">${SEV_WORD[sev]}</span>${g.length > 1 ? `<span class="rs-cnt">共 ${g.length} 处</span>` : ''}</div>
<div class="rs-iwhy">${esc(t?.why ?? iss.message)}</div>
${t ? `<div class="rs-ifix">${esc(t.fix)}</div>` : ''}</div></div>`;
		}).join('');
		list.querySelectorAll<HTMLElement>('[data-i]').forEach((el) => el.addEventListener('click', (e) => {
			e.stopPropagation();
			this.cb.onIssue(a.issues[Number(el.dataset.i)]);
		}));
	}

	private renderFix(s: HudState): void {
		const q = <T extends HTMLElement>(k: string): T => this.el.querySelector(`[data-k="${k}"]`) as T;
		const fx = s.fix;
		q('fixRow').hidden = !(s.analysis && (fx.available || fx.report || fx.busy));
		const btn = q<HTMLButtonElement>('fix');
		btn.disabled = fx.busy || !s.analysis;
		btn.textContent = fx.busy ? '正在找…' : fx.report ? '↻ 重新找' : '✦ 自动找修复位置';
		const r = fx.report;
		const f2 = (v: number | undefined): string => (v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(2));
		let info: string;
		if (r) {
			const caps = r.fixes.filter((f) => f.kind === 'cap').length;
			const vias = r.fixes.filter((f) => f.kind === 'via').length;
			const what = [caps ? `${caps} 颗电容` : '', vias ? `${vias} 个地过孔` : ''].filter(Boolean).join('、');
			const pct = r.before && Number.isFinite(r.before) && r.after !== undefined ? Math.round((1 - r.after / r.before) * 100) : null;
			info = !r.fixes.length
				? `附近没找到能改善的位置${r.skipped[0] ? `：${esc(r.skipped[0].reason)}` : ''}`
				: pct === null
					? `补 <b>${what}</b>，回流有了就近通道（附加电感 ${f2(r.after)} nH）`
					: `补 <b>${what}</b>，附加电感 <b>↓${pct}%</b>`;
		}
		else info = fx.busy ? '在换层过孔附近找空位并重新计算，约几秒…' : '换层处回流没有就近通道，可以自动找位置补';
		q('fixInfo').innerHTML = info;
		q('fixInfo').title = r ? [`附加电感 ΔL ${f2(r.before)} → ${f2(r.after)} nH`, ...r.fixes.map((f, i) => `${i + 1}. ${f.kind === 'cap' ? `100nF 电容（${f.at.nets.join('–')}）` : `${f.at.nets[0]} 过孔`}，离换层过孔 ${f.distanceMm.toFixed(2)} mm，ΔL ${f2(f.deltaLBefore)} → ${f2(f.deltaLAfter)} nH`)].join('\n') : '';
		q('fixPreview').hidden = !(r && r.fixes.length);
		q('fixPreview').classList.toggle('rs-on', fx.preview);
	}
}
