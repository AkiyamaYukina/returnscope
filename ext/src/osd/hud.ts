/**
 * OSD 控制条（面向新手）：一句话结论 → 问题卡片（为什么 / 怎么改）→ 自动找修复位置；
 * 显示方式、频率、参考层、透明度等收进"⚙ 显示设置"，"？"里是图例和回流的简明教学。
 * 回流图形见 overlay.ts / image.ts / native.ts，说明文字见 shared/explain.ts。
 *
 * 挂在宿主页面里，用 Shadow DOM 隔离宿主的全局样式（宿主把按钮强制成最小 72 px 宽、复选框透明、滚动条浅色）。
 * 拖动用指针捕获（拖过 PCB 画布所在的 iframe 也不丢），限制在视口内，位置记在本地。
 */
import type { NetAnalysis, Issue } from '../../../core/src/analyze.ts';
import type { FixReport, ScanRow } from '../panel/engine-core.ts';
import { FREQ_LABEL, SEV_COLOR, logoMark, osdColor } from '../shared/viz.ts';
import { CLASS_TAG, ISSUE_TEXT, METRIC_HELP, SEV_WORD, VERDICT_COLOR, VERDICT_LABEL, esc, fixFor, issueFigure, levelFrom, signalClass, verdict, type SignalClass, type VerdictLevel } from '../shared/explain.ts';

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
	/** 当前网络的提示或错误 */
	message: string;
	/** 系统状态提示（叠加层连不上、切换失败等），与网络无关 */
	notice: string;
	/** 读板时的提示（叠层按预设、某些图元读不到等），直到下次读板前一直显示 */
	boardWarn: string;
	/** 板级预检：挡住分析的问题（没铺地铜、铺铜没填充），以卡片显示 */
	precheck: { title: string; body: string; how: string } | null;
	/** 绘制统计（图形数、耗时） */
	drawInfo: string;
	/** 修复建议：当前网络有换层类问题时可用 */
	fix: { available: boolean; busy: boolean; report: FixReport | null; preview: boolean; writing: boolean };
	/** 全板体检 */
	scan: { busy: boolean; done: number; total: number; current: string; rows: ScanRow[] | null; show: boolean; stale: boolean };
}

export interface HudCallbacks {
	onFreq: (idx: number) => void;
	/** commit=false：拖动中；true：松手 */
	onTransparency: (v: number, commit: boolean) => void;
	onMode: (m: OsdMode) => void;
	onAnimate: (on: boolean) => void;
	onLegend: (on: boolean) => void;
	onFix: () => void;
	onFixPreview: (on: boolean) => void;
	onScan: () => void;
	onScanStop: () => void;
	onScanPick: (net: string) => void;
	onSpots: (on: boolean) => void;
	onPlane: (idx: number) => void;
	onIssue: (issue: Issue) => void;
	onRefresh: () => void;
	onPanel: () => void;
	onClose: () => void;
	/** 打开示例板（详细面板里的回流实验室） */
	onDemo: () => void;
	/** 复制修复建议的放置清单，返回是否成功 */
	onCopyFixes: () => Promise<boolean>;
	/** 把修复建议写进工程（先确认），写完重新读板复算 */
	onWriteFixes: () => Promise<void>;
	/** 点信号类型标签：切换这个网络的类型 */
	onClassCycle: (net: string) => void;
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
.rs-box{position:relative;width:408px;max-height:calc(100vh - 16px);display:flex;flex-direction:column;color-scheme:dark;background:rgba(15,19,25,.95);color:#d7dee7;border:1px solid #2b3440;border-radius:12px;
 font:12.5px/1.55 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;box-shadow:0 10px 32px rgba(0,0,0,.5);user-select:none;overflow:hidden}
.rs-box *{box-sizing:border-box}
.rs-box [hidden]{display:none!important}
.rs-box button,.rs-box select{font:inherit;color:#d7dee7;background:#1c232c;border:1px solid #2f3a47;border-radius:6px;padding:2px 8px;cursor:pointer;
 min-width:0;max-width:none;width:auto;height:auto;margin:0;line-height:1.45;box-shadow:none;text-transform:none;letter-spacing:normal;flex:none;opacity:1}
.rs-box input[type=range]{opacity:1;position:static;appearance:auto;-webkit-appearance:auto;height:auto;margin:0;background:transparent;border:0}
.rs-box span,.rs-box div,.rs-box b{min-width:0}
.rs-box .rs-tgl{display:inline-flex;align-items:center;gap:6px;background:transparent;border-color:transparent;padding:2px 4px;color:#a9b5c2}
.rs-box .rs-tgl:hover{border-color:transparent;color:#fff}
.rs-box .rs-sw{width:26px;height:14px;border-radius:7px;background:#2f3a47;position:relative;flex:none;transition:background .15s}
.rs-box .rs-sw:after{content:"";position:absolute;left:2px;top:2px;width:10px;height:10px;border-radius:50%;background:#9fb0c2;transition:left .15s}
.rs-box .rs-tgl.rs-on .rs-sw{background:#1f6feb}
.rs-box .rs-tgl.rs-on .rs-sw:after{left:14px;background:#fff}
.rs-box button:hover,.rs-box select:hover{border-color:#4cc2ff}
.rs-box button:disabled{opacity:.55;cursor:default}
.rs-box .rs-head{display:flex;align-items:center;gap:7px;padding:8px 10px 7px 12px;cursor:move;background:linear-gradient(180deg,#18202a,#141a21);border-bottom:1px solid #232c37}
.rs-box .rs-logo{width:18px;height:18px;flex:none;display:block}
.rs-box .rs-brand{font-weight:700;color:#fff;letter-spacing:.5px;white-space:nowrap;flex:none}
.rs-box .rs-net{font-family:ui-monospace,Consolas,monospace;font-size:12px;color:#7ee787;background:#0f2a18;border:1px solid #1f4d2c;border-radius:5px;padding:0 6px;max-width:170px;min-width:40px!important;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:0 1 auto}
.rs-box .rs-net.rs-empty{color:#8b98a5;background:transparent;border-color:transparent;font-family:inherit}
.rs-box .rs-grow{flex:1}
.rs-box .rs-ico{width:24px!important;min-width:24px!important;height:24px!important;padding:0;display:grid;place-items:center;flex:none;border-color:transparent;background:transparent;font-size:13px;color:#9fb0c2}
.rs-box .rs-ico:hover{background:#222c37;border-color:#2f3a47;color:#fff}
.rs-box .rs-ico.rs-on{background:#16324a;border-color:#2b6a99;color:#cfeaff}
.rs-box .rs-verdict{display:flex;align-items:center;gap:9px;padding:10px 12px 4px}
.rs-box .rs-pill{flex:none;font-weight:700;font-size:12px;color:#0b0f14;border-radius:999px;padding:1px 10px}
.rs-box .rs-sum{color:#eef3f8;font-size:13px;font-weight:600}
.rs-box .rs-metrics{display:flex;flex-wrap:wrap;gap:4px 12px;padding:0 12px 8px;color:#8b98a5;font-size:11.5px}
.rs-box .rs-metrics span{cursor:help;border-bottom:1px dotted #46525f}
.rs-box .rs-metrics b{color:#d7dee7;font-weight:600}
.rs-box .rs-msg{color:#9aa7b4;padding:0 12px 8px;font-size:11.5px}
.rs-box .rs-issues{max-height:236px;overflow:auto;border-top:1px solid #232c37}
.rs-box .rs-issue{display:flex;gap:9px;padding:8px 12px;cursor:pointer;border-bottom:1px solid #1d252f}
.rs-box .rs-issue:hover{background:#18212b}
.rs-box .rs-nums{flex:none;display:flex;flex-direction:column;gap:4px;margin-top:1px}
.rs-box .rs-num{flex:none;width:19px!important;min-width:19px!important;height:19px!important;border-radius:50%;display:grid;place-items:center;font-weight:700;color:#111;font-size:11px;padding:0;border:0;line-height:1}
.rs-box .rs-num:hover{outline:2px solid #fff}
.rs-box .rs-cnt{color:#8b98a5;font-weight:400;font-size:11px;margin-left:4px}
.rs-box .rs-prev{flex:none;font-size:11px;font-weight:600;color:#ffd1f2;border:1px solid #ff5ad6;border-radius:999px;padding:0 7px}
.rs-box .rs-ititle{color:#fff;font-weight:600}
.rs-box .rs-sevtag{font-size:10.5px;font-weight:600;border-radius:4px;padding:0 5px;margin-left:6px;vertical-align:1px}
.rs-box .rs-iwhy{color:#a9b5c2;font-size:11.5px}
.rs-box .rs-ifix{color:#cfe9d6;font-size:11.5px}
.rs-box .rs-ifix:before{content:"怎么改：";color:#2ecc71;font-weight:600}
.rs-box .rs-ok{padding:8px 12px;color:#9bd77a;border-top:1px solid #232c37;font-size:12px}
.rs-box .rs-fix{display:flex;align-items:center;gap:8px;padding:8px 12px;border-top:1px solid #232c37;background:#121a14}
.rs-box .rs-fix button{border-color:#2ea043;color:#7ee787;background:#132a1a;white-space:nowrap}
.rs-box .rs-fix button:hover{border-color:#56d364}
.rs-box .rs-fixinfo{color:#9fb0a5;font-size:11.5px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}
.rs-box .rs-fixinfo b{color:#39ff88}
.rs-box label{display:inline-flex;align-items:center;gap:5px;color:#a9b5c2;white-space:nowrap;cursor:pointer}
.rs-box .rs-panel{border-top:1px solid #232c37;padding:9px 12px 10px;background:#11161d}
.rs-box .rs-field{display:flex;align-items:center;gap:8px;min-height:28px}
.rs-box .rs-field>span:first-child{width:92px;flex:none;color:#8b98a5;white-space:nowrap}
.rs-box .rs-field b{color:#fff;font-weight:600;min-width:52px}
.rs-box .rs-field select{flex:1;min-width:0}
.rs-box .rs-hint{cursor:help;color:#5f6d7b;margin-left:2px}
.rs-box input[type=range]{flex:1;accent-color:#4cc2ff;cursor:pointer;min-width:0}
.rs-box input[type=checkbox]{accent-color:#4cc2ff}
.rs-box .rs-seg{display:flex}
.rs-box .rs-seg button{border-radius:0;margin-left:-1px;padding:2px 10px}
.rs-box .rs-seg button:first-child{border-radius:6px 0 0 6px;margin-left:0}
.rs-box .rs-seg button:last-child{border-radius:0 6px 6px 0}
.rs-box .rs-seg button.rs-on{background:#1f6feb;border-color:#1f6feb;color:#fff;position:relative}
.rs-box .rs-dim{color:#66737f;font-size:11px}
.rs-box .rs-help{max-height:340px;overflow:auto;font-size:12px;color:#b7c3cf;user-select:text}
.rs-box .rs-help h4{margin:4px 0 4px;color:#fff;font-size:12.5px}
.rs-box .rs-help h4:not(:first-child){margin-top:12px}
.rs-box .rs-help p{margin:0 0 4px}
.rs-box .rs-help svg{display:block;width:100%;height:auto;margin:6px 0 2px;border-radius:8px;background:#0b0f14}
.rs-box .rs-cap{display:flex;justify-content:space-around;color:#8b98a5;font-size:11px;margin-bottom:2px}
.rs-box .rs-leg{list-style:none;margin:2px 0;padding:0;display:grid;grid-template-columns:1fr 1fr;gap:4px 10px}
.rs-box .rs-leg li{display:flex;align-items:center;gap:7px;font-size:11.5px}
.rs-box .rs-li{width:26px;height:12px;flex:none;position:relative}
.rs-box .rs-li.heat{height:8px;border-radius:3px;background:${heatGradient()}}
.rs-box .rs-li.flow{border-top:2px dashed #fff;height:0;margin-top:1px}
.rs-box .rs-li.trace{border-top:2px solid #fff;height:0}
.rs-box .rs-li.term,.rs-box .rs-li.xfer,.rs-box .rs-li.fix,.rs-box .rs-li.issue{width:12px;height:12px;border-radius:50%;margin:0 7px}
.rs-box .rs-li.issue{margin-right:2px}
.rs-box .rs-li.term{border:2px solid #70f0ff}
.rs-box .rs-li.xfer{border:2px solid #2ed573}
.rs-box .rs-li.issue{background:#ff4757}
.rs-box .rs-li.fix{border:2px dashed #ff5ad6}
.rs-box .rs-li.issue2{width:12px;height:12px;border-radius:50%;margin:0 7px 0 0;background:#ffa502}
.rs-box .rs-li.frame{border:1px dashed rgba(255,255,255,.6);height:12px;width:22px;margin:0 2px}
.rs-box .rs-kinds{margin:2px 0 0;padding-left:16px}
.rs-box .rs-kinds li{margin-bottom:3px}
.rs-box .rs-kinds b{color:#e6edf3}
.rs-box .rs-ico.rs-txt{width:auto!important;min-width:0!important;padding:0 8px;font-size:12px;font-weight:600;color:#cfeaff;border-color:#2b4a63;background:#132233}
.rs-box .rs-ico.rs-txt:hover{background:#18324a}
.rs-box .rs-board p{margin:0 0 8px;color:#a9b5c2;font-size:12px}
.rs-box .rs-go{border-color:#2b6a99;background:#16324a;color:#cfeaff;padding:3px 12px}
.rs-box .rs-prog{height:6px;border-radius:3px;background:#1f2933;overflow:hidden;margin:4px 0 6px}
.rs-box .rs-prog i{display:block;height:100%;background:linear-gradient(90deg,#4cc2ff,#2ecc71);transition:width .2s}
.rs-box .rs-chips{display:flex;gap:6px;flex-wrap:wrap;margin:2px 0 8px;align-items:center}
.rs-box .rs-chip{font-size:11.5px;font-weight:700;color:#0b0f14;border-radius:999px;padding:0 8px}
.rs-box .rs-nets{max-height:228px;overflow:auto;margin:0 -12px;border-top:1px solid #1d252f}
.rs-box .rs-netrow{display:flex;align-items:center;gap:8px;padding:5px 12px;cursor:pointer;border-bottom:1px solid #1a222b}
.rs-box .rs-netrow:hover{background:#18212b}
.rs-box .rs-netrow.rs-cur{background:#14283a}
.rs-box .rs-netname{font-family:ui-monospace,Consolas,monospace;font-size:12px;color:#e6edf3;min-width:0;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rs-box .rs-netwhy{color:#8b98a5;font-size:11.5px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rs-box .rs-netdl{color:#6e7b88;font-size:11px;white-space:nowrap}
.rs-box .rs-cls{flex:none;font-size:10.5px;border-radius:4px;padding:0 4px;border:1px solid #3a4654;color:#9fb0c2;cursor:help}
.rs-box .rs-cls.fast{border-color:#2b6a99;color:#8fd3ff}
.rs-box .rs-boardfoot{display:flex;align-items:center;gap:8px;margin-top:8px}
.rs-box .rs-spin{width:12px;height:12px;border:2px solid #4cc2ff;border-top-color:transparent;border-radius:50%;animation:rs-spin .8s linear infinite;display:inline-block;flex:none}
@keyframes rs-spin{to{transform:rotate(360deg)}}
:host{all:initial;display:block}
.rs-box .rs-head{flex:none}
.rs-box .rs-body{overflow-y:auto;overflow-x:hidden;min-height:0;flex:1 1 auto}
.rs-box ::-webkit-scrollbar{width:8px;height:8px}
.rs-box ::-webkit-scrollbar-thumb{background:#2f3a47;border-radius:4px}
.rs-box ::-webkit-scrollbar-thumb:hover{background:#3d4b5c}
.rs-box ::-webkit-scrollbar-track,.rs-box ::-webkit-scrollbar-corner{background:transparent}
.rs-box .rs-warn{color:#f5c26b;padding:0 12px 8px;font-size:11.5px}
.rs-box .rs-progrow{display:flex;align-items:center;gap:8px}
.rs-box .rs-progrow button{padding:0 10px}
.rs-box .rs-stale{color:#f5a524!important}
.rs-box .rs-netdl.rs-precise{color:#9fb0c2}
.rs-box .rs-card{margin:10px 12px 8px;padding:10px 12px;border-radius:10px;background:#121a24;border:1px solid #243041}
.rs-box .rs-card-t{font-weight:700;color:#fff;font-size:13px;margin-bottom:2px}
.rs-box .rs-card p{margin:4px 0;color:#b7c3cf;font-size:12px}
.rs-box .rs-card ol{margin:6px 0 4px;padding-left:18px;color:#d7dee7;font-size:12px}
.rs-box .rs-card li{margin:4px 0}
.rs-box .rs-card li button,.rs-box .rs-card p button{padding:0 8px;margin:0 2px;border-color:#2b6a99;background:#16324a;color:#cfeaff}
.rs-box .rs-card svg{display:block;width:100%;height:auto;margin:6px 0 2px;border-radius:8px;background:#0b0f14}
.rs-box .rs-pre{border-color:#6b4a1f;background:#1d160c}
.rs-box .rs-pre .rs-card-t{color:#ffd28a}
.rs-box .rs-how{color:#f5d7a1!important}
.rs-box .rs-fig{flex:none;width:100px;margin:2px 0 0;text-align:center}
.rs-box .rs-fig svg{display:block;width:100px;height:auto;border-radius:6px;background:#0b0f14}
.rs-box .rs-fig figcaption{font-size:10px;color:#8b98a5;line-height:1.3;margin-top:3px}
.rs-box .rs-ibody{flex:1;min-width:0}
.rs-box .rs-first{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:0 0 8px;font-size:12px;color:#a9b5c2}
.rs-box .rs-first button{padding:0 8px;font-family:ui-monospace,Consolas,monospace;font-size:11.5px;border-color:#6b2a2a;background:#2a1414;color:#ffd0d0}
.rs-box .rs-first button.rs-warnnet{border-color:#6b5320;background:#2a2112;color:#ffe2a8}
.rs-box .rs-nav{display:flex;align-items:center;gap:6px;margin:0 0 8px;font-size:12px;color:#a9b5c2}
.rs-box .rs-nav button{padding:0 9px}
.rs-box .rs-cls.rs-click{cursor:pointer}
.rs-box .rs-cls.rs-click:hover{border-color:#4cc2ff;color:#fff}
.rs-box.rs-min .rs-body{display:none}
.rs-box .rs-minipill{flex:none;font-weight:700;font-size:11px;color:#0b0f14;border-radius:999px;padding:0 8px;cursor:pointer}
.rs-box .rs-modenote{color:#c9a96b;font-size:11px;margin:2px 0 4px 100px}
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

const SEV_BG = { high: 'rgba(255,71,87,.18)', medium: 'rgba(255,165,2,.18)', low: 'rgba(236,204,104,.15)' } as const;

const POS_KEY = 'returnscope.hudPos';
const MIN_KEY = 'returnscope.hudMin';

const TEMPLATE = `
<div class="rs-head">${logoMark('rs-logo', '-hud')}<span class="rs-brand">回流透视</span><span class="rs-net rs-empty" data-k="net">—</span><span class="rs-minipill" data-k="miniPill" title="展开" hidden></span><span data-k="spin"></span><span class="rs-grow"></span>
	<button class="rs-ico rs-txt" data-k="board" title="全板体检：把整块板的网络都算一遍，问题点标在画布上，最差的排在前面">体检</button><button class="rs-ico" data-k="help" title="怎么看这张图">?</button><button class="rs-ico" data-k="gear" title="显示设置">⚙</button><button class="rs-ico" data-k="panel" title="打开详细面板：大图、层叠截面、扫频">⤢</button><button class="rs-ico" data-k="min" title="收起成一行（再点展开）">—</button><button class="rs-ico" data-k="close" title="关闭回流透视">✕</button></div>
<div class="rs-body">
<div class="rs-card rs-pre" data-k="precheck" hidden><div class="rs-card-t" data-k="preT"></div><p data-k="preB"></p><p class="rs-how" data-k="preH"></p><p><button data-a="reload">⟳ 改好了，重新读取 PCB</button></p></div>
<div class="rs-card" data-k="empty" hidden>
	<div class="rs-card-t">从这里开始</div>
	<p>回流透视把信号的回流画在画布上。回流紧贴着走线走最好；被缝挡住、换层没地方过，它就会绕路，容易辐射和串扰。</p>
	${ILLUSTRATION}
	<ol><li>在画布上<b>点一条走线</b>，这里马上显示它的回流和结论</li><li>或者点<button data-a="scan">全板体检</button>一次查完整块板</li></ol>
	<p class="rs-dim">手边没有合适的板子？<button data-a="demo">看示例板</button></p>
</div>
<div class="rs-verdict"><span class="rs-pill" data-k="pill">—</span><span class="rs-cls" data-k="cls" hidden></span><span class="rs-sum" data-k="sum"></span><span class="rs-grow"></span><span class="rs-prev" data-k="prevTag" title="画布和结论是假设补上建议元件之后的模拟结果，板子本身还没改" hidden>模拟：补上之后</span></div>
<div class="rs-metrics" data-k="metrics"></div>
<div class="rs-warn" data-k="warn" hidden></div>
<div class="rs-msg" data-k="msg"></div>
<div class="rs-issues" data-k="issues"></div>
<div class="rs-fix" data-k="fixRow" hidden><button data-k="fix" title="在换层过孔附近找满足间距的位置补去耦电容或地过孔、在跨分割处补跨接电容，并重新计算效果">✦ 自动找修复位置</button><span class="rs-fixinfo" data-k="fixInfo"></span><button class="rs-tgl" data-k="fixPreview" title="画布和上面的结论切换成“补上之后”的模拟结果（不改板子）"><span class="rs-sw"></span>预览</button><button data-k="copyFix" title="复制放置清单：补什么、放在哪（坐标 mm）、两脚接什么，照着放就行" hidden>复制清单</button><button data-k="writeFix" title="把建议的电容、过孔真正放到板上（先确认；一次撤销就能全部撤掉），然后重新计算" hidden>写进工程</button></div>
<div class="rs-panel rs-board" data-k="boardBox" hidden>
	<div data-b="intro"><p>把整块板的每条信号网络都算一遍：问题点会标在画布上，最差的网络排在最前面，点一下就能看那条网络的回流。</p>
	<button class="rs-go" data-a="scan">开始体检</button><span class="rs-dim" style="margin-left:8px">约需几十秒，期间可以继续操作</span></div>
	<div data-b="run" hidden>
		<div class="rs-progrow" data-b="progRow"><span class="rs-dim" data-b="progTxt"></span><span class="rs-grow"></span><button data-a="stop" title="停下来，已经算完的保留">停止</button></div>
		<div class="rs-prog" data-b="progBar"><i data-b="bar"></i></div>
		<div class="rs-chips" data-b="chips"></div>
		<div class="rs-first" data-b="first" hidden></div>
		<div class="rs-nav" data-b="nav" hidden><span>逐条看问题网络</span><button data-a="prev" title="上一条">‹</button><span data-b="navTxt"></span><button data-a="next" title="下一条">›</button></div>
		<p class="rs-stale" data-b="stale" hidden>板子改过了，结果可能已过时，可以重新体检。</p>
		<p class="rs-dim" data-b="capped" style="margin:-2px 0 8px" hidden></p>
		<div class="rs-nets" data-b="list"></div>
		<div class="rs-boardfoot"><button class="rs-tgl" data-a="spots" title="在画布上标出所有网络的问题点"><span class="rs-sw"></span>画布上标出问题点</button><span class="rs-grow"></span><button data-a="scan" data-b="rescan">↻ 重新体检</button></div>
	</div>
</div>
<div class="rs-panel" data-k="settings" hidden>
	<div class="rs-field"><span>显示方式</span><span class="rs-seg"><button data-k="modeOverlay" title="叠加在画布上方，随视图同步；不改工程、不切图层，可以边看边布线">叠加</button><button data-k="modeColor" title="做成一张图片放在文档层；查看期间当前层切到文档层" hidden>彩色图</button><button data-k="modeBands" title="顶层装配层上的单色等值区域" hidden>等值区</button></span><button class="rs-tgl" data-k="modeMore" title="编辑器版本不支持画布叠加时的后备显示方式">更多…</button></div>
	<div class="rs-modenote" data-k="modeNote" hidden>彩色图、等值区会在工程里临时加图形（关闭时删除），只在画布叠加不可用时用。</div>
	<div class="rs-field"><span>查看哪层铜<span class="rs-hint" title="${esc(METRIC_HELP.plane)}">ⓘ</span></span><select data-k="plane"></select></div>
	<div class="rs-field"><span>信号频率<span class="rs-hint" title="${esc(METRIC_HELP.freq)}">ⓘ</span></span><input type="range" data-k="freq" min="0" max="${FREQ_LABEL.length - 1}" step="1"><b data-k="freqLabel"></b></div>
	<div class="rs-field"><span>透明度</span><input type="range" data-k="transparency" min="0" max="90" step="5"><b data-k="tLabel"></b></div>
	<div class="rs-field"><span>画面</span><button class="rs-tgl" data-k="animate" title="流线上的短划沿回流方向流动"><span class="rs-sw"></span>流线动画</button><button class="rs-tgl" data-k="legend" title="在画布左下角显示图例"><span class="rs-sw"></span>图例</button></div>
	<div class="rs-field rs-dim"><button data-k="refresh" title="改了板子后，重新读取 PCB 再算">⟳ 重新读取 PCB</button></div>
</div>
<div class="rs-panel rs-help" data-k="helpBox" hidden>
	<h4>回流是什么？</h4>
	<p>电流总要走一个圈：信号从走线上过去，回流从相邻那层铜皮（地或电源）回来。高速信号的回流会紧贴在走线正下方走，这样圈最小、最安静。</p>
	<p>铜皮上有缝、换层处没有就近的过孔或电容时，回流只能绕路，圈变大，就容易辐射、串扰，EMC 更容易超标。</p>
	${ILLUSTRATION}
	<div class="rs-cap"><span>好：回流贴着走线</span><span>差：被缝挡住，绕路</span></div>
	<h4>画布上的图怎么看</h4>
	<ul class="rs-leg">
		<li><span class="rs-li heat"></span>回流电流，越亮越集中</li>
		<li><span class="rs-li flow"></span>回流流动方向</li>
		<li><span class="rs-li trace"></span>你选中的信号线</li>
		<li><span class="rs-li issue"></span><span class="rs-li issue2"></span>问题：红 = 严重，橙 = 注意</li>
		<li><span class="rs-li term"></span>回流进出铜皮的位置</li>
		<li><span class="rs-li xfer"></span>换层处回流转移的位置</li>
		<li><span class="rs-li fix"></span>建议补的元件（模拟，还没放）</li>
		<li><span class="rs-li frame"></span>虚线框：计算范围</li>
	</ul>
	<h4>结论怎么来的</h4>
	<p>优秀 / 良好 / 一般 / 较差，综合了问题的严重程度和"多出来的环路电感 ΔL"。只要有一处高危问题就判为较差。</p>
	<h4>常见问题怎么改</h4>
	<ul class="rs-kinds">${(['split-crossing', 'no-return-via', 'plane-edge', 'no-reference'] as const).map((k) => `<li><b>${ISSUE_TEXT[k].title}</b>：${esc(ISSUE_TEXT[k].fix)}</li>`).join('')}</ul>
	<h4>小技巧</h4>
	<p>点画布上另一条走线就会切换；点问题卡片会跳到那个位置；结论旁的"高速 / 低速 / 电源 / 信号"标签是按网络名猜的，猜错了点一下就能改；控制条可以拖到任何地方，下次打开还在原处，点 — 可以收起成一行。</p>
</div>
</div>`;

/** 分析结果的身份编号：内容相同的新结果也要重画（例如改板后重算出同样的问题数） */
const ids = new WeakMap<object, number>();
let idSeq = 0;
function idOf(o: object | null): number {
	if (!o) return 0;
	let v = ids.get(o);
	if (!v) {
		v = ++idSeq;
		ids.set(o, v);
	}
	return v;
}

export class Hud {
	/** 挂在宿主页面上的宿主元素（position:fixed）；内容在它的 Shadow DOM 里 */
	readonly el: HTMLDivElement;
	private root: ShadowRoot | HTMLElement;
	private box: HTMLDivElement;
	private cb: HudCallbacks;
	private lastKey = '';
	private state: HudState | null = null;
	private placed = false;
	/** 最近一次放置的视口坐标（重新挂到别的容器时按它复位） */
	private pos: { x: number; y: number } | null = null;
	private panel: 'none' | 'settings' | 'help' | 'board' = 'none';
	private boardKey = '';
	private listKey = '';
	private listHover = false;
	private listPending = false;
	/** 正在拖滑块：刷新时不要把滑块拨回去 */
	private sliding = false;
	/** 收起成一行 */
	private min = false;
	/** 显示设置里展开了"更多显示方式" */
	private moreModes = false;
	private onResize = (): void => this.clampIntoView();

	constructor(cb: HudCallbacks) {
		this.cb = cb;
		this.el = document.createElement('div');
		this.el.id = 'returnscope-hud';
		this.el.style.cssText = 'position:fixed;left:0;top:0;z-index:6;';
		let root: ShadowRoot | HTMLElement;
		try {
			root = this.el.attachShadow({ mode: 'open' });
		}
		catch {
			root = this.el;
		}
		this.root = root;
		const style = document.createElement('style');
		style.textContent = CSS;
		this.box = document.createElement('div');
		this.box.className = 'rs-box';
		this.box.innerHTML = TEMPLATE;
		root.append(style, this.box);

		const q = <T extends HTMLElement>(k: string): T => this.q<T>(k);
		const freq = q<HTMLInputElement>('freq');
		const tr = q<HTMLInputElement>('transparency');
		for (const r of [freq, tr]) {
			r.addEventListener('pointerdown', () => {
				this.sliding = true;
			});
			r.addEventListener('pointerup', () => {
				this.sliding = false;
			});
			r.addEventListener('blur', () => {
				this.sliding = false;
			});
		}
		freq.addEventListener('input', () => {
			q('freqLabel').textContent = FREQ_LABEL[Number(freq.value)];
			cb.onFreq(Number(freq.value));
		});
		tr.addEventListener('input', () => {
			q('tLabel').textContent = `${tr.value}%`;
			cb.onTransparency(Number(tr.value), false);
		});
		tr.addEventListener('change', () => {
			this.sliding = false;
			cb.onTransparency(Number(tr.value), true);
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
		q('min').addEventListener('click', () => this.setMin(!this.min));
		q('miniPill').addEventListener('click', () => this.setMin(false));
		q('modeMore').addEventListener('click', () => {
			this.moreModes = !this.moreModes;
			if (this.state) this.update(this.state);
		});
		q('cls').addEventListener('click', () => {
			if (this.state?.net) this.cb.onClassCycle(this.state.net);
		});
		q('writeFix').addEventListener('click', () => void this.cb.onWriteFixes());
		const copy = q<HTMLButtonElement>('copyFix');
		copy.addEventListener('click', async () => {
			const ok = await this.cb.onCopyFixes();
			copy.textContent = ok ? '已复制 ✓' : '复制失败';
			setTimeout(() => {
				copy.textContent = '复制清单';
			}, 1800);
		});
		// 两张引导卡片里的按钮
		for (const k of ['empty', 'precheck']) {
			q(k).addEventListener('click', (e) => {
				const a = (e.target as HTMLElement).closest<HTMLElement>('[data-a]')?.dataset.a;
				if (a === 'scan') {
					this.toggle('board', true);
					this.cb.onScan();
				}
				else if (a === 'demo') this.cb.onDemo();
				else if (a === 'reload') this.cb.onRefresh();
			});
		}
		this.min = loadFlag(MIN_KEY);
		this.box.classList.toggle('rs-min', this.min);
		// 问题卡片：委托在列表上，列表重建也不丢
		q('issues').addEventListener('click', (e) => {
			const el = (e.target as HTMLElement).closest<HTMLElement>('[data-i]');
			const a = this.shownAnalysis();
			if (el && a) this.cb.onIssue(a.issues[Number(el.dataset.i)]);
		});
		this.bindBoard();
		this.bindDrag(this.box.querySelector('.rs-head') as HTMLElement);
	}

	private q<T extends HTMLElement>(k: string): T {
		return this.root.querySelector(`[data-k="${k}"]`) as T;
	}

	private b<T extends HTMLElement>(k: string): T {
		return this.root.querySelector(`[data-b="${k}"]`) as T;
	}

	mount(parent: HTMLElement, anchor: DOMRect): void {
		parent.appendChild(this.el);
		window.addEventListener('resize', this.onResize);
		if (!this.placed) {
			this.placed = true;
			const saved = loadPos();
			if (saved) this.moveTo(saved.x, saved.y);
			else this.moveTo(anchor.left + 14, anchor.top + 14);
		}
		else if (this.pos) this.moveTo(this.pos.x, this.pos.y);
	}

	unmount(): void {
		this.el.remove();
		window.removeEventListener('resize', this.onResize);
	}

	/** 体检、设置、帮助三个面板互斥展开 */
	toggle(p: 'settings' | 'help' | 'board', force?: boolean): void {
		this.panel = force === true ? p : force === false ? 'none' : this.panel === p ? 'none' : p;
		this.q('settings').hidden = this.panel !== 'settings';
		this.q('helpBox').hidden = this.panel !== 'help';
		this.q('boardBox').hidden = this.panel !== 'board';
		this.q('gear').classList.toggle('rs-on', this.panel === 'settings');
		this.q('help').classList.toggle('rs-on', this.panel === 'help');
		this.q('board').classList.toggle('rs-on', this.panel === 'board');
		if (this.panel === 'board' && this.state) this.renderBoard(this.state);
		this.fitIntoView();
	}

	/** 展开面板后底部超出视口：整体上移到放得下（放不下就顶到最上，内容区自己滚动） */
	private fitIntoView(): void {
		if (!this.el.isConnected) return;
		const r = this.box.getBoundingClientRect();
		const over = r.bottom - ((window.innerHeight || 800) - 8);
		if (over > 0) this.moveTo(r.left, Math.max(0, r.top - over));
		else this.clampIntoView();
	}

	/**
	 * 以视口坐标定位，并限制在视口内：至少露出标题栏的一段，拖不丢。
	 * 父容器可能是 fixed 的包含块（带 transform 等），先归零再用实测偏移修正
	 */
	private moveTo(x: number, y: number): void {
		const w = this.box.offsetWidth || 408;
		const vw = window.innerWidth || 1280;
		const vh = window.innerHeight || 800;
		x = Math.min(Math.max(x, 80 - w), vw - 80);
		y = Math.min(Math.max(y, 0), Math.max(0, vh - 36));
		this.el.style.left = '0px';
		this.el.style.top = '0px';
		const r = this.el.getBoundingClientRect();
		this.el.style.left = `${x - r.left}px`;
		this.el.style.top = `${y - r.top}px`;
		this.pos = { x, y };
	}

	private clampIntoView(): void {
		if (!this.el.isConnected) return;
		const r = this.el.getBoundingClientRect();
		this.moveTo(r.left, r.top);
	}

	/** 收起成一行（只留标题栏和结论标签）/ 展开，记在本地 */
	private setMin(on: boolean): void {
		this.min = on;
		this.box.classList.toggle('rs-min', on);
		saveFlag(MIN_KEY, on);
		if (this.state) this.update(this.state);
		if (!on) this.fitIntoView();
	}

	/** 指针捕获拖动：拖过画布 iframe 不会"粘住"，松手或失去捕获即结束；不往 window 上挂监听 */
	private bindDrag(handle: HTMLElement): void {
		let start: { x: number; y: number; l: number; t: number; id: number } | null = null;
		handle.style.touchAction = 'none';
		handle.addEventListener('pointerdown', (e) => {
			if (e.button !== 0 || (e.target as HTMLElement).closest('button,select,input')) return;
			const r = this.el.getBoundingClientRect();
			start = { x: e.clientX, y: e.clientY, l: r.left, t: r.top, id: e.pointerId };
			try {
				handle.setPointerCapture(e.pointerId);
			}
			catch { /* 不支持指针捕获时退化为普通拖动 */ }
			e.preventDefault();
		});
		handle.addEventListener('pointermove', (e) => {
			if (start && e.pointerId === start.id) this.moveTo(start.l + e.clientX - start.x, start.t + e.clientY - start.y);
		});
		const end = (e: PointerEvent): void => {
			if (!start || e.pointerId !== start.id) return;
			start = null;
			if (this.pos) savePos(this.pos);
		};
		handle.addEventListener('pointerup', end);
		handle.addEventListener('pointercancel', end);
		handle.addEventListener('lostpointercapture', end);
	}

	private shownAnalysis(): NetAnalysis | null {
		const s = this.state;
		if (!s) return null;
		const preview = !!(s.fix.preview && s.fix.report && s.fix.report.net === s.analysis?.net);
		return preview ? s.fix.report!.analysis : s.analysis;
	}

	update(s: HudState): void {
		this.state = s;
		const q = <T extends HTMLElement>(k: string): T => this.q<T>(k);
		q('net').textContent = s.net || '未选走线';
		q('net').classList.toggle('rs-empty', !s.net);
		q('spin').innerHTML = s.busy || s.fix.busy || s.scan.busy ? '<span class="rs-spin"></span>' : '';
		if (!this.sliding) {
			q<HTMLInputElement>('freq').value = String(s.freqIdx);
			q<HTMLInputElement>('transparency').value = String(s.transparency);
			q('freqLabel').textContent = FREQ_LABEL[s.freqIdx];
			q('tLabel').textContent = `${s.transparency}%`;
		}
		// 绘制耗时等开发信息只放在提示里
		q('refresh').title = `改了板子后，重新读取 PCB 再算${s.drawInfo ? `\n${s.drawInfo}` : ''}`;
		q('modeOverlay').classList.toggle('rs-on', s.mode === 'overlay');
		q('modeColor').classList.toggle('rs-on', s.mode === 'color');
		q('modeBands').classList.toggle('rs-on', s.mode === 'bands');
		// 会往工程里写图形的两种后备方式默认收起
		const more = this.moreModes || s.mode !== 'overlay';
		q('modeColor').hidden = !more;
		q('modeBands').hidden = !more;
		q('modeNote').hidden = !more;
		q('modeMore').classList.toggle('rs-on', more);
		// 引导卡片：板子本身有挡住分析的问题时先说它；还没选网络时教怎么开始
		const pre = s.precheck;
		q('precheck').hidden = !pre;
		if (pre) {
			q('preT').textContent = pre.title;
			q('preB').textContent = pre.body;
			q('preH').textContent = pre.how;
		}
		q('empty').hidden = !!pre || !!s.net || !!s.analysis;
		// 引导卡片在时，结论行只会重复一句"去点一条走线"，藏起来
		(this.box.querySelector('.rs-verdict') as HTMLElement).hidden = !!pre || !q('empty').hidden;
		q('animate').classList.toggle('rs-on', s.animate);
		q('legend').classList.toggle('rs-on', s.legend);
		q('animate').hidden = s.mode !== 'overlay';
		// 预览修复后：结论、指标、问题列表都换成修复后的结果，与画布上的编号一致
		const preview = !!(s.fix.preview && s.fix.report && s.fix.report.net === s.analysis?.net);
		const a = this.shownAnalysis();
		q('prevTag').hidden = !preview;
		const mini = q('miniPill');
		const v = verdict(a);
		mini.hidden = !this.min || !a;
		mini.textContent = v.label;
		mini.style.background = v.color;
		const key = a ? `${idOf(a)}|${preview}|${s.plane}|${signalClass(a.net)}` : `none|${s.net}`;
		if (key !== this.lastKey) {
			this.lastKey = key;
			const sel = q<HTMLSelectElement>('plane');
			sel.innerHTML = a ? a.planes.map((p, i) => `<option value="${i}">${esc(p.name)}${p.net ? ` · ${esc(p.net)}` : ''}${p.ok ? '' : '（不连通）'}</option>`).join('') : '';
			sel.value = String(s.plane);
			sel.disabled = !a || a.planes.length < 2;
			this.renderVerdict(a);
			this.renderIssues(a);
		}
		const warn = [s.notice, s.boardWarn ? `读板提示：${s.boardWarn}` : ''].filter(Boolean).join('；');
		q('warn').textContent = warn;
		q('warn').hidden = !warn;
		q('msg').textContent = s.message;
		q('msg').hidden = !s.message || !q('empty').hidden || !!pre;
		this.renderFix(s);
		if (this.panel === 'board') this.renderBoard(s);
	}

	/** 体检面板的事件都委托在面板上：列表重建不会丢点击；点网络用"按下"就生效，不怕按下与松开之间列表重排 */
	private bindBoard(): void {
		const box = this.q('boardBox');
		box.addEventListener('click', (e) => {
			const el = (e.target as HTMLElement).closest<HTMLElement>('[data-a]');
			const a = el?.dataset.a;
			if (a === 'scan') this.cb.onScan();
			else if (a === 'stop') this.cb.onScanStop();
			else if (a === 'spots') this.cb.onSpots(!this.state?.scan.show);
			else if (a === 'pick' && el?.dataset.net) this.cb.onScanPick(el.dataset.net);
			else if ((a === 'prev' || a === 'next') && this.state) {
				const list = this.problemNets(this.state);
				if (!list.length) return;
				const cur = list.indexOf(this.state.net);
				const k = cur < 0 ? (a === 'next' ? 0 : list.length - 1) : (cur + (a === 'next' ? 1 : -1) + list.length) % list.length;
				this.cb.onScanPick(list[k]);
			}
		});
		const list = this.b('list');
		list.addEventListener('pointerdown', (e) => {
			if (e.button !== 0) return;
			const row = (e.target as HTMLElement).closest<HTMLElement>('.rs-netrow');
			if (row?.dataset.net) this.cb.onScanPick(row.dataset.net);
		});
		// 鼠标停在列表上时不重排（体检中每 0.3 s 会来新结果），移开后再刷新
		list.addEventListener('pointerenter', () => {
			this.listHover = true;
		});
		list.addEventListener('pointerleave', () => {
			this.listHover = false;
			if (this.listPending && this.state) this.renderList(this.state);
		});
	}

	/** 全板体检：开始按钮 / 进度 / 汇总 + 最差网络列表（点一行看那条网络） */
	private renderBoard(s: HudState): void {
		const sc = s.scan;
		const rows = sc.rows ?? [];
		const key = `${sc.busy}|${sc.done}|${sc.total}|${rows.length}|${sc.show}|${sc.stale}|${s.net}|${rows.filter((r) => r.precise).length}|${rows.map((r) => signalClass(r.net)[0]).join('')}`;
		if (key === this.boardKey && !this.listPending) return;
		this.boardKey = key;
		const started = !!(sc.rows || sc.busy);
		this.b('intro').hidden = started;
		this.b('run').hidden = !started;
		if (!started) return;
		this.b('progRow').hidden = !sc.busy;
		this.b('progBar').hidden = !sc.busy;
		if (sc.busy) {
			const pct = sc.total ? Math.round((sc.done / sc.total) * 100) : 0;
			this.b('progTxt').textContent = `正在检查 ${sc.done}/${sc.total} · ${sc.current}`;
			this.b('bar').style.width = `${pct}%`;
		}
		const count: Record<VerdictLevel, number> = { bad: 0, warn: 0, ok: 0, good: 0, na: 0 };
		for (const r of rows) count[levelFrom(r)]++;
		const spots = rows.reduce((n, r) => n + (r.spots ?? []).filter((x) => x.severity !== 'low').length, 0);
		const levels: VerdictLevel[] = ['bad', 'warn', 'ok', 'good', ...(count.na ? ['na' as const] : [])];
		this.b('chips').innerHTML = `${levels.map((l) => `<span class="rs-chip" style="background:${VERDICT_COLOR[l]}">${VERDICT_LABEL[l]} ${count[l]}</span>`).join('')}<span class="rs-dim">共 ${rows.length} 条网络 · 问题点 ${spots} 处${!sc.busy && sc.total && rows.length < sc.total ? `（已停止，还有 ${sc.total - rows.length} 条没算）` : ''}</span>`;
		this.b('stale').hidden = !sc.stale;
		const capped = rows.filter((r) => r.high && ['slow', 'power'].includes(signalClass(r.net))).length;
		const cp = this.b('capped');
		cp.hidden = !capped;
		cp.textContent = capped ? `另有 ${capped} 条低速信号或电源走线也有回流问题，影响较小，已判为"一般"并排在后面。` : '';
		// 先改这几条：最差的高速 / 普通信号（低速和电源排在后面）；逐条看：按列表顺序在问题网络之间跳
		const probs = this.problemNets(s);
		const top = probs.filter((n) => { const c = signalClass(n); return c === 'fast' || c === 'other'; }).slice(0, 3);
		const first = this.b('first');
		first.hidden = sc.busy || !top.length;
		first.innerHTML = top.length ? `先改这几条：${top.map((n) => { const r = rows.find((x) => x.net === n)!; return `<button data-a="pick" data-net="${esc(n)}" class="${levelFrom(r) === 'warn' ? 'rs-warnnet' : ''}" title="${esc(r.top ?? '')}">${esc(n)}</button>`; }).join('')}` : '';
		const nav = this.b('nav');
		nav.hidden = sc.busy || probs.length < 2;
		const cur = probs.indexOf(s.net);
		this.b('navTxt').textContent = `${cur < 0 ? '—' : cur + 1} / ${probs.length}`;
		const sp = this.root.querySelector('[data-a="spots"]') as HTMLElement;
		sp.classList.toggle('rs-on', sc.show);
		this.b('rescan').hidden = sc.busy;
		this.renderList(s);
	}

	/** 有问题的网络（较差、一般），按列表的顺序 */
	private problemNets(s: HudState): string[] {
		return this.sortedRows(s.scan.rows ?? []).filter((r) => { const l = levelFrom(r); return l === 'bad' || l === 'warn'; }).map((r) => r.net);
	}

	private sortedRows(rows: ScanRow[]): ScanRow[] {
		const rank: Record<VerdictLevel, number> = { bad: 0, warn: 1, ok: 2, good: 3, na: 4 };
		const crank: Record<SignalClass, number> = { fast: 0, other: 1, slow: 2, power: 3 };
		return [...rows].sort((p, q) => rank[levelFrom(p)] - rank[levelFrom(q)] || crank[signalClass(p.net)] - crank[signalClass(q.net)] || (q.high - p.high) || ((q.deltaLnH ?? -1) - (p.deltaLnH ?? -1)));
	}

	private renderList(s: HudState): void {
		const sc = s.scan;
		const rows = sc.rows ?? [];
		const key = `${rows.length}|${s.net}|${rows.filter((r) => r.precise).length}|${rows.map((r) => r.net + signalClass(r.net)).join(',')}`;
		if (key === this.listKey && !this.listPending) return;
		if (this.listHover) {
			this.listPending = true;
			return;
		}
		this.listPending = false;
		this.listKey = key;
		const lv = (r: ScanRow): VerdictLevel => levelFrom(r);
		const sorted = this.sortedRows(rows);
		const sevRank = (x: { severity: 'high' | 'medium' | 'low' }): number => (x.severity === 'high' ? 0 : x.severity === 'medium' ? 1 : 2);
		const list = this.b('list');
		const top = list.scrollTop;
		list.innerHTML = sorted.map((r) => {
			const l = lv(r);
			const worst = (r.spots ?? []).slice().sort((p, q) => sevRank(p) - sevRank(q))[0];
			const why = l === 'good' || l === 'ok' ? '回流基本跟着走线' : worst ? ISSUE_TEXT[worst.kind]?.short ?? '' : r.ok ? '回流绕行偏多' : '无法分析';
			const tag = signalClass(r.net) === 'other' ? null : CLASS_TAG[signalClass(r.net)];
			const dl = r.deltaLnH === undefined ? '' : `<span class="rs-netdl${r.precise ? ' rs-precise' : ''}" title="${r.precise ? '已按控制条的精度重算' : '体检用较粗的网格估算，点开这条网络会精算'}">ΔL ${r.deltaLnH.toFixed(1)}</span>`;
			return `<div class="rs-netrow${r.net === s.net ? ' rs-cur' : ''}" data-net="${esc(r.net)}" title="${esc(r.top ?? '')}"><span class="rs-chip" style="background:${VERDICT_COLOR[l]}">${VERDICT_LABEL[l]}</span><span class="rs-netname">${esc(r.net)}</span>${tag ? `<span class="rs-cls ${signalClass(r.net)}" title="${esc(tag.tip)}">${tag.text}</span>` : ''}<span class="rs-netwhy">${esc(why)}</span>${dl}</div>`;
		}).join('');
		list.scrollTop = top;
	}

	private renderVerdict(a: NetAnalysis | null): void {
		const q = <T extends HTMLElement>(k: string): T => this.q<T>(k);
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
			clsEl.title = `${tag.tip}。按网络名猜的，猜错了点一下切换（高速 → 低速 → 电源 → 信号）`;
			clsEl.className = `rs-cls rs-click ${signalClass(a!.net)}`;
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
		const list = this.q('issues');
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
			const fig = issueFigure(iss.kind);
			return `<div class="rs-issue" data-i="${g[0].i}" title="点击定位到第 ${g[0].i + 1} 处"><span class="rs-nums">${nums}</span><div class="rs-ibody">
<div class="rs-ititle">${esc(t?.title ?? iss.kind)}<span class="rs-sevtag" style="background:${SEV_BG[sev]};color:${c}">${SEV_WORD[sev]}</span>${g.length > 1 ? `<span class="rs-cnt">共 ${g.length} 处</span>` : ''}</div>
<div class="rs-iwhy">${esc(t?.why ?? iss.message)}</div>
${t ? `<div class="rs-ifix">${esc(fixFor(iss))}</div>` : ''}</div>${fig ? `<figure class="rs-fig">${fig.svg}<figcaption>${esc(fig.cap)}</figcaption></figure>` : ''}</div>`;
		}).join('');
	}

	private renderFix(s: HudState): void {
		const q = <T extends HTMLElement>(k: string): T => this.q<T>(k);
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
		else info = fx.busy ? '在问题位置附近找空位并重新计算，约几秒…' : '回流没有就近通道，可以自动找位置补';
		q('fixInfo').innerHTML = info;
		q('fixInfo').title = r ? [`附加电感 ΔL ${f2(r.before)} → ${f2(r.after)} nH`, ...r.fixes.map((f, i) => `${i + 1}. ${f.kind === 'cap' ? `100nF ${f.at.kind === 'split-crossing' ? '跨接' : ''}电容（${f.at.nets.join('–')}）` : `${f.at.nets[0]} 过孔`}，${f.at.kind === 'split-crossing' ? '离跨缝处' : '离换层过孔'} ${f.distanceMm.toFixed(2)} mm，ΔL ${f2(f.deltaLBefore)} → ${f2(f.deltaLAfter)} nH`)].join('\n') : '';
		q('fixPreview').hidden = !(r && r.fixes.length);
		q('copyFix').hidden = !(r && r.fixes.length);
		const wb = q<HTMLButtonElement>('writeFix');
		wb.hidden = !(r && r.fixes.length);
		wb.disabled = fx.writing;
		wb.textContent = fx.writing ? '写入中…' : '写进工程';
		q('fixPreview').classList.toggle('rs-on', fx.preview);
	}
}

function loadFlag(k: string): boolean {
	try {
		return localStorage.getItem(k) === '1';
	}
	catch {
		return false;
	}
}

function saveFlag(k: string, on: boolean): void {
	try {
		localStorage.setItem(k, on ? '1' : '0');
	}
	catch { /* ignore */ }
}

function loadPos(): { x: number; y: number } | null {
	try {
		const v = JSON.parse(localStorage.getItem(POS_KEY) ?? 'null') as { x?: unknown; y?: unknown } | null;
		return v && Number.isFinite(v.x) && Number.isFinite(v.y) ? { x: Number(v.x), y: Number(v.y) } : null;
	}
	catch {
		return null;
	}
}

function savePos(p: { x: number; y: number }): void {
	try {
		localStorage.setItem(POS_KEY, JSON.stringify({ x: Math.round(p.x), y: Math.round(p.y) }));
	}
	catch { /* 存不了就下次回到默认位置 */ }
}
