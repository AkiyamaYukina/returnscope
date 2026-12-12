/**
 * 面向新手的说明文字：每个问题"是什么、为什么不好、怎么改"，整条网络的一句话结论，图例条目。
 * 控制条、画布标注、帮助页、详细面板共用这一份，保证说法一致。
 */
import type { Issue, IssueKind, NetAnalysis } from './analyze.ts';

/** 拼 HTML 时转义（属性值里的双引号也要转，说明文字里常带引号） */
export function esc(s: string): string {
	return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

/** 问题严重度的说法（控制条、详细面板共用） */
export const SEV_WORD = { high: '严重', medium: '注意', low: '提示' } as const;

export interface IssueText {
	/** 标题（列表里用） */
	title: string;
	/** 画布标注用的短句（不超过 12 个字） */
	short: string;
	/** 为什么不好 */
	why: string;
	/** 怎么改 */
	fix: string;
}

export const ISSUE_TEXT: Record<IssueKind, IssueText> = {
	'split-crossing': {
		title: '跨分割',
		short: '回流被缝挡住',
		why: '走线下方的铜皮在这里断开（分割缝或挖槽），回流过不去，只能绕到缝的尽头再回来，环路变大，容易辐射和串扰。',
		fix: '让走线避开这道缝；缝两侧是不同网络时，可在跨缝处放跨接电容。',
	},
	'no-return-via': {
		title: '换层缺回流通道',
		short: '换层后回流没路走',
		why: '信号在这里换层，回流也要跟着换到另一层铜皮上，但附近没有过孔或电容让它过去，只能绕很远。',
		fix: '在换层过孔 1–2 mm 内补一个地过孔（两层都是地时），或一颗 100 nF 电容（地和电源之间）。画布控制条上的“自动找修复位置”可以帮你找到合适的位置。',
	},
	'far-return-via': {
		title: '回流通道偏远',
		short: '回流通道离得远',
		why: '换层处附近有回流通道，但离得有点远，回流要多绕一段。',
		fix: '在换层过孔 1–2 mm 内再补一个地过孔或去耦电容。',
	},
	'plane-edge': {
		title: '贴着铜皮边缘',
		short: '贴边，回流被挤',
		why: '走线离下方铜皮的边缘太近，回流一侧没地方展开，被挤在边上。',
		fix: '把走线往铜皮里面挪，离边缘至少留出线到参考层距离的 3 倍。',
	},
	'no-reference': {
		title: '下方没有参考铜皮',
		short: '下面没铜',
		why: '这段走线相邻层几乎没有铜皮，回流找不到就近的路径。',
		fix: '在相邻层补一块完整的地铜，或换到下方有铜的层走线。',
	},
	disconnected: {
		title: '回流被切断',
		short: '回流路径断开',
		why: '回流的起点和终点落在两块互不相连的铜皮上，只能经电容或其他层绕行。',
		fix: '把两块铜连起来，或在断开处补跨接电容 / 地过孔。',
	},
	'far-ground': {
		title: '端点附近没接地',
		short: '端点没就近接地',
		why: '芯片或接插件引脚附近没有接到参考层的过孔，回流要先在表层走一段。',
		fix: '在引脚旁就近打一个地过孔。',
	},
	unrouted: {
		title: '没布通',
		short: '还没布通',
		why: '这条网络还有没连上的地方，只能分析已经布好的部分。',
		fix: '先把线布完。',
	},
};

/** 带这块板具体数字的改法（同类问题合并成一张卡片时，用最严重那一处的数字） */
export function fixFor(iss: Issue): string {
	const t = ISSUE_TEXT[iss.kind];
	const mm = (v: number): string => `${v < 10 ? v.toFixed(1) : v.toFixed(0)} mm`;
	switch (iss.kind) {
		case 'split-crossing': {
			const sides = iss.nets?.length === 2 ? iss.nets : undefined;
			if (sides) {
				const cap = `在跨缝处 1 mm 内放一颗 100 nF 跨接电容，两脚分别接 ${sides[0]} 和 ${sides[1]}`;
				return iss.bridgeMm !== undefined && iss.bridgeMm <= 3
					? `缝两侧已经由跨接电容连通，影响不大；想更好就让走线避开这道缝。`
					: `缝两侧是 ${sides[0]} 和 ${sides[1]} 两块不同网络的铜：让走线避开这道缝，或${cap}${iss.bridgeMm !== undefined ? `（现在最近的在 ${mm(iss.bridgeMm)} 外）` : ''}。"自动找修复位置"可以帮你找位置。`;
			}
			return iss.detourMm !== undefined
				? `缝的一端离走线约 ${mm(iss.detourMm / 2)}：把走线挪到缝外，或从缝的这一端绕过去；缝两侧是不同网络时，可在跨缝处放跨接电容。`
				: '这道缝一直通到铜皮外，回流在这一层上绕不过去：让走线避开它；缝两侧是不同网络时，可在跨缝处放跨接电容。';
		}
		case 'no-return-via':
		case 'far-return-via':
			return iss.distanceMm !== undefined && Number.isFinite(iss.distanceMm)
				? `在换层过孔 1–2 mm 内补一个地过孔（两层都是地时）或一颗 100 nF 电容（地和电源之间），现在最近的在 ${mm(iss.distanceMm)} 外。"自动找修复位置"可以帮你找位置。`
				: t.fix;
		case 'plane-edge':
			return iss.needMm !== undefined ? `把走线往铜皮里面挪，离边缘至少 ${mm(iss.needMm)}（线到参考层距离的 3 倍）。` : t.fix;
		case 'far-ground':
			return iss.distanceMm !== undefined && Number.isFinite(iss.distanceMm) ? `在引脚旁 1–2 mm 内打一个地过孔，现在最近的在 ${mm(iss.distanceMm)} 外。` : t.fix;
		default:
			return t.fix;
	}
}

/** 每类问题的示意图（完整的 svg 标记），没有时返回 null */
export function issueFigure(kind: IssueKind): { svg: string; cap: string } | null {
	const f = ISSUE_FIG[kind];
	return f ? { svg: `<svg viewBox="0 0 120 64" xmlns="http://www.w3.org/2000/svg">${FIG_DEFS}${f.svg}</svg>`, cap: f.cap } : null;
}

/** 每类问题的示意图（120×64，平面图或剖面图），控制条问题卡片里用 */
const FIG_DEFS = '<defs><marker id="rsa" viewBox="0 0 6 6" refX="5" refY="3" markerWidth="5" markerHeight="5" orient="auto"><path d="M0 0L6 3L0 6z" fill="#ffb347"/></marker></defs>';
const CU = '#5a2a2e';
const RET = 'stroke="#ffb347" stroke-width="2" fill="none" stroke-dasharray="4 3" marker-end="url(#rsa)"';
export const ISSUE_FIG: Partial<Record<IssueKind, { svg: string; cap: string }>> = {
	'split-crossing': {
		cap: '俯视：回流绕到缝的尽头',
		svg: `<rect x="4" y="6" width="112" height="54" rx="3" fill="${CU}"/><rect x="57" y="6" width="6" height="40" fill="#0b0f14"/><path d="M110 24 H70 V52 H50 V24 H12" ${RET}/><line x1="6" y1="19" x2="114" y2="19" stroke="#fff" stroke-width="2.5"/>`,
	},
	'no-return-via': {
		cap: '剖面：换层后回流要绕远路',
		svg: `<rect x="4" y="22" width="112" height="5" fill="${CU}"/><rect x="4" y="42" width="112" height="5" fill="${CU}"/><line x1="8" y1="12" x2="36" y2="12" stroke="#fff" stroke-width="2.5"/><line x1="36" y1="12" x2="36" y2="56" stroke="#fff" stroke-width="2.5"/><line x1="36" y1="56" x2="64" y2="56" stroke="#fff" stroke-width="2.5"/><line x1="104" y1="22" x2="104" y2="47" stroke="#2ed573" stroke-width="3"/><path d="M14 30 H100 V40 M100 50 H44" ${RET}/><circle cx="46" cy="34" r="6" fill="none" stroke="#ff4dd8" stroke-width="1.5" stroke-dasharray="2 2"/>`,
	},
	'far-return-via': {
		cap: '剖面：回流通道偏远',
		svg: `<rect x="4" y="22" width="112" height="5" fill="${CU}"/><rect x="4" y="42" width="112" height="5" fill="${CU}"/><line x1="8" y1="12" x2="40" y2="12" stroke="#fff" stroke-width="2.5"/><line x1="40" y1="12" x2="40" y2="56" stroke="#fff" stroke-width="2.5"/><line x1="40" y1="56" x2="70" y2="56" stroke="#fff" stroke-width="2.5"/><line x1="76" y1="22" x2="76" y2="47" stroke="#2ed573" stroke-width="3"/><path d="M14 30 H72 V40 M72 50 H48" ${RET}/>`,
	},
	'plane-edge': {
		cap: '俯视：回流一侧被铜皮边缘挤住',
		svg: `<rect x="4" y="30" width="112" height="30" rx="3" fill="${CU}"/><line x1="6" y1="34" x2="114" y2="34" stroke="#fff" stroke-width="2.5"/><path d="M110 40 H12" ${RET}/><path d="M6 31 H114" stroke="#ff6b6b" stroke-width="1" stroke-dasharray="2 2"/>`,
	},
	'no-reference': {
		cap: '剖面：走线下面没有铜',
		svg: `<rect x="4" y="40" width="30" height="5" fill="${CU}"/><rect x="86" y="40" width="30" height="5" fill="${CU}"/><line x1="10" y1="22" x2="110" y2="22" stroke="#fff" stroke-width="2.5"/><path d="M106 48 C 90 62, 30 62, 14 48" ${RET}/>`,
	},
	disconnected: {
		cap: '俯视：铜皮被整条切开，回流过不去',
		svg: `<rect x="4" y="6" width="52" height="54" rx="3" fill="${CU}"/><rect x="64" y="6" width="52" height="54" rx="3" fill="${CU}"/><line x1="6" y1="22" x2="114" y2="22" stroke="#fff" stroke-width="2.5"/><path d="M110 30 H70" ${RET}/><path d="M56 26 l8 8 m0 -8 l-8 8" stroke="#ff4757" stroke-width="2.5"/>`,
	},
	'far-ground': {
		cap: '剖面：引脚离地过孔远',
		svg: `<rect x="4" y="40" width="112" height="5" fill="${CU}"/><rect x="12" y="14" width="16" height="6" fill="#c9a227"/><line x1="28" y1="17" x2="110" y2="17" stroke="#fff" stroke-width="2.5"/><line x1="96" y1="20" x2="96" y2="40" stroke="#2ed573" stroke-width="3"/><path d="M90 30 H28" stroke="#ffb347" stroke-width="2" fill="none" stroke-dasharray="4 3"/>`,
	},
};

export type VerdictLevel = 'good' | 'ok' | 'warn' | 'bad' | 'na';

export interface Verdict {
	level: VerdictLevel;
	label: string;
	color: string;
	summary: string;
}

export const VERDICT_COLOR: Record<VerdictLevel, string> = {
	good: '#2ecc71',
	ok: '#9bd77a',
	warn: '#f5a524',
	bad: '#ff5c5c',
	na: '#8b98a5',
};

export const VERDICT_LABEL: Record<VerdictLevel, string> = { good: '优秀', ok: '良好', warn: '一般', bad: '较差', na: '—' };

/** 按网络名粗分信号类型（只用于排序和提示，不改变计算） */
export type SignalClass = 'fast' | 'slow' | 'power' | 'other';

/** 几乎不翻转的控制线：名字里带这些就算低速（即使同时带 USB 等字样，如 USB_CC1、USB_EN） */
const SLOW = /(BOOT|(^|_)EN($|_)|ENABLE|RST|RESET|PWR_?ON|IRQ|(^|_)INT($|_)|LED|KEY|BTN|BUTTON|DET$|SENSE|(^|_)CC\d$|(^|_)TS$|NTC|ADC|PWM|DTR|RTS|CTS|WAKE|SLEEP|STBY|MODE|SEL$)/i;
/** 高速总线：先于下面的串口词表判断（ETH_TXD0 是高速，UART_TX 是低速） */
const FAST_BUS = /(ETH|RGMII|RMII|USB|MIPI|DSI|CSI|HDMI|LVDS|DDR|PCIE|SDIO|QSPI|MMC|XTAL|OSC)/i;
/** 串口、I²C、普通 GPIO：速率低，按低速 */
const SLOW_IO = /((^|_)U?(TX|RX)D?\d*($|_)|UART|I2C|IIC|(^|_)SDA\d*($|_)|(^|_)SCL\d*($|_)|GPIO|(^|_)IO\d+$)/i;
const POWER = /(^\+?\d+V\d*|^(VCC|VDD|VBAT|VBUS|VSYS|VIN|VOUT|VREF|VBACKUP|VCORE|VIO|AVDD|DVDD|AVCC|DVCC|PVDD)|LDO|DCDC\d|(^|_)DC\dSW$|_VO\d*$)/i;
const FAST = /(CLK|SCK|SCLK|DSI|CSI|MIPI|USB_?D[PNM+-]?|(^|_)D[PN]$|SDIO|(^|_)SD_|MMC|FLASH|QSPI|SPI|ETH|RGMII|RMII|HDMI|LVDS|DDR|(^|_)DQ|PCIE|XTAL|OSC|LNA|(^|_)RF|ANT|MOSI|MISO)/i;

/** 用户手动指定的信号类型（按网络名，控制条上点类型标签切换） */
const overrides = new Map<string, SignalClass>();

export function setClassOverrides(map: Record<string, SignalClass>): void {
	overrides.clear();
	for (const [k, v] of Object.entries(map)) overrides.set(k, v);
}

export function classOverrides(): Record<string, SignalClass> {
	return Object.fromEntries(overrides);
}

/** 按网络名猜的类型（不看手动指定） */
export function guessClass(net: string): SignalClass {
	if (SLOW.test(net)) return 'slow';
	if (FAST_BUS.test(net)) return 'fast';
	if (SLOW_IO.test(net)) return 'slow';
	if (POWER.test(net)) return 'power';
	if (FAST.test(net)) return 'fast';
	return 'other';
}

export function signalClass(net: string): SignalClass {
	return overrides.get(net) ?? guessClass(net);
}

/** 点类型标签时的切换顺序；回到猜测值时去掉手动指定 */
export function nextClass(net: string): SignalClass {
	const order: SignalClass[] = ['fast', 'slow', 'power', 'other'];
	const next = order[(order.indexOf(signalClass(net)) + 1) % order.length];
	if (next === guessClass(net)) overrides.delete(net);
	else overrides.set(net, next);
	return next;
}

export const CLASS_TAG: Record<SignalClass, { text: string; tip: string } | null> = {
	fast: { text: '高速', tip: '高速信号（时钟、高速总线等），回流路径最要紧' },
	slow: { text: '低速', tip: '低速或几乎不翻转的信号（使能、复位、指示灯、串口、I²C 等），回流绕路影响很小，结论最高只判"一般"' },
	power: { text: '电源', tip: '电源走线：先保证去耦电容靠近芯片，回流分析仅供参考，结论最高只判"一般"' },
	other: { text: '信号', tip: '普通信号，按问题和附加电感判定' },
};

/**
 * ΔL 分档（nH），判定、配色、体检表、说明文字共用。依据示例板（计入过孔竖直段与电容 ESL）：
 * 完整平面上的对照走线 ≈ 0；走线下方 1 mm 小孔 0.26；同网络换层、旁边补一个地过孔 0.69；
 * GND↔电源换层、就近补电容后每次约 1.1（电容和两个安装过孔本身的电感，已是常规做法的下限）；
 * 跨 15 mm 开槽 1.7；换层 5 mm 内没有电容约 3。
 */
export const DL_LEVEL = { ok: 0.3, warn: 1, bad: 3 } as const;

/** ΔL 数值的配色档 */
export function dlClass(dl: number | undefined): 'good' | 'ok' | 'warn' | 'bad' | '' {
	if (dl === undefined) return '';
	return dl >= DL_LEVEL.bad ? 'bad' : dl >= DL_LEVEL.warn ? 'warn' : dl >= DL_LEVEL.ok ? 'ok' : 'good';
}

/** 判定规则（控制条、详细面板、全板体检共用）：有严重问题或 ΔL ≥ 3 nH 为较差，有注意级问题或 ΔL ≥ 1 为一般，ΔL ≥ 0.3 为良好；低速信号和电源走线最高只判"一般" */
export function levelFrom(r: { ok: boolean; high: number; medium: number; deltaLnH?: number; net?: string }): VerdictLevel {
	const dl = r.deltaLnH;
	if (!r.ok) return 'na';
	let level: VerdictLevel = 'good';
	if (r.high || (dl !== undefined && dl >= DL_LEVEL.bad)) level = 'bad';
	else if (r.medium || (dl !== undefined && dl >= DL_LEVEL.warn)) level = 'warn';
	else if (dl !== undefined && dl >= DL_LEVEL.ok) level = 'ok';
	if (level === 'bad' && r.net) {
		const c = signalClass(r.net);
		if (c === 'slow' || c === 'power') level = 'warn';
	}
	return level;
}

/** 整条网络的一句话结论 */
export function verdict(a: NetAnalysis | null): Verdict {
	if (!a) return { level: 'na', label: '—', color: VERDICT_COLOR.na, summary: '点画布上的一条走线看它的回流；或点右上角“体检”先查整块板' };
	if (!a.ok || !a.planes.some((p) => p.ok)) return { level: 'na', label: '无法评估', color: VERDICT_COLOR.na, summary: a.warnings[0] ?? a.issues[0]?.message ?? '这条网络没有可分析的回流路径' };
	const high = a.issues.filter((i) => i.severity === 'high');
	const med = a.issues.filter((i) => i.severity === 'medium');
	const level = levelFrom({ ok: true, high: high.length, medium: med.length, deltaLnH: a.metrics.deltaLnH, net: a.net });
	const label = VERDICT_LABEL[level];
	const top = high[0] ?? med[0];
	const cls = signalClass(a.net);
	// 没有问题卡、ΔL 主要来自"经电容在地和电源层之间换层"时，直说这是常规做法的代价，免得修完还以为有问题没找到
	const capHop = new Set(a.refs.flatMap((r) => r.refs.map((x) => x.net))).size > 1 && a.sources.some((s) => s.kind === 'transfer');
	let summary = top
		? `${ISSUE_TEXT[top.kind]?.short ?? top.kind}${high.length + med.length > 1 ? `，另有 ${high.length + med.length - 1} 处问题` : ''}`
		: capHop && (level === 'ok' || level === 'warn')
			? '换层时回流要经去耦电容在地和电源层之间转移，这部分电感省不掉；想更好，可让信号只在两侧都是地的层之间换层'
			: { good: '回流紧贴在走线正下方，路径最短', ok: '回流基本跟着走线，只有少量绕行', warn: '回流有明显绕行，环路偏大', bad: '回流绕得很远，环路大，容易辐射和串扰', na: '' }[level];
	if (top && (cls === 'slow' || cls === 'power')) summary += cls === 'slow' ? '（低速信号，影响小）' : '（电源走线，仅供参考）';
	return { level, label, color: VERDICT_COLOR[level], summary };
}

/** 指标的通俗解释（鼠标悬停显示） */
export const METRIC_HELP = {
	detour: '回流实际走的路比信号线长出多少。越接近 0 越好。',
	loop: '信号"去程"和回流"回程"围成的面积。面积越大，越容易向外辐射，也越容易被干扰。',
	deltaL: `比理想情况（下方是完整铜皮、换层处紧挨着就有回流过孔）多出来的环路电感。小于 ${DL_LEVEL.ok} nH 很好，${DL_LEVEL.ok}–${DL_LEVEL.warn} 良好，${DL_LEVEL.warn}–${DL_LEVEL.bad} 一般（地和电源层之间经电容换层，每次约 1 nH），大于 ${DL_LEVEL.bad} 值得改。`,
	emiCm: '回流路径上多出来的电感 ΔL 会产生压降，它驱动连在板上的线缆（USB、电源线等）形成共模电流向外辐射，实际超标多由它主导。按 100 MHz、每 1 mA 谐波电流、1 m 线缆、3 m 处估算；CISPR 32 B 类限值 40 dBμV/m。只看量级和改前改后的变化。',
	emiDm: '只算板上信号与回流围成的小环本身的辐射，是下限；连了线缆以后通常远大于它。按 100 MHz、每 1 mA 谐波电流、3 m 处估算。',
	freq: '数字信号、时钟看"高频"；电源和慢速信号看"直流 / 低频"。频率越高，回流越贴近走线正下方。',
	plane: '回流走在哪一层铜皮上。内层走线上下各有一层，可以分别查看。',
};

/** 图例条目（帮助页与画布图例共用） */
export const LEGEND = [
	{ key: 'heat', text: '回流电流：越亮越集中' },
	{ key: 'flow', text: '回流流动方向' },
	{ key: 'trace', text: '你选中的信号线' },
	{ key: 'term', text: '回流进出这层铜皮的位置' },
	{ key: 'xfer', text: '换层处回流转移的位置' },
	{ key: 'issue', text: '问题：红 = 严重，橙 = 注意（编号同列表）' },
	{ key: 'fix', text: '建议补的电容 / 过孔（模拟，还没放）' },
	{ key: 'spot', text: '全板体检发现的问题点' },
	{ key: 'frame', text: '虚线框：计算范围' },
] as const;

export { layerLabel } from './stackup.ts';
