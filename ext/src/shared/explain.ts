/**
 * 面向新手的说明文字：每个问题"是什么、为什么不好、怎么改"，整条网络的一句话结论，图例条目。
 * 控制条、画布标注、帮助页、详细面板共用这一份，保证说法一致。
 */
import type { IssueKind, NetAnalysis } from '../../../core/src/analyze.ts';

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

const SLOW = /(BOOT|(^|_)EN($|_)|ENABLE|RST|RESET|PWR_?ON|IRQ|(^|_)INT($|_)|LED|KEY|BTN|BUTTON|DET$|SENSE|(^|_)CC\d$|(^|_)TS$|NTC|ADC|PWM|DTR|RTS|CTS|WAKE|SLEEP|STBY|MODE|SEL$)/i;
const POWER = /(^\+?\d+V\d*|^(VCC|VDD|VBAT|VBUS|VSYS|VIN|VOUT|VREF|VBACKUP|VCORE|VIO|AVDD|DVDD|AVCC|DVCC|PVDD)|LDO|DCDC\d|(^|_)DC\dSW$|_VO\d*$)/i;
const FAST = /(CLK|SCK|SCLK|DSI|CSI|MIPI|USB_?D[PNM+-]?|(^|_)D[PN]$|SDIO|(^|_)SD_|MMC|FLASH|QSPI|SPI|ETH|RGMII|RMII|HDMI|LVDS|DDR|(^|_)DQ|PCIE|XTAL|OSC|LNA|(^|_)RF|ANT|MOSI|MISO)/i;

export function signalClass(net: string): SignalClass {
	if (SLOW.test(net)) return 'slow';
	if (POWER.test(net)) return 'power';
	if (FAST.test(net)) return 'fast';
	return 'other';
}

export const CLASS_TAG: Record<SignalClass, { text: string; tip: string } | null> = {
	fast: { text: '高速', tip: '按网络名判断为高速信号（时钟、高速总线等），回流路径最要紧' },
	slow: { text: '低速', tip: '按网络名判断为低速或几乎不翻转的信号（使能、复位、启动、指示灯等），回流绕路影响很小，结论最高只判"一般"。如果它其实是高速信号，请按严重问题处理' },
	power: { text: '电源', tip: '按网络名判断为电源走线：先保证去耦电容靠近芯片，回流分析仅供参考，结论最高只判"一般"' },
	other: null,
};

/** 判定规则（控制条、详细面板、全板体检共用）：有严重问题或 ΔL ≥ 1.5 nH 为较差，有注意级问题或 ΔL ≥ 0.5 为一般，ΔL ≥ 0.2 为良好；低速信号和电源走线最高只判"一般" */
export function levelFrom(r: { ok: boolean; high: number; medium: number; deltaLnH?: number; net?: string }): VerdictLevel {
	const dl = r.deltaLnH;
	if (!r.ok) return 'na';
	let level: VerdictLevel = 'good';
	if (r.high || (dl !== undefined && dl >= 1.5)) level = 'bad';
	else if (r.medium || (dl !== undefined && dl >= 0.5)) level = 'warn';
	else if (dl !== undefined && dl >= 0.2) level = 'ok';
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
	let summary = top
		? `${ISSUE_TEXT[top.kind]?.short ?? top.kind}${high.length + med.length > 1 ? `，另有 ${high.length + med.length - 1} 处问题` : ''}`
		: { good: '回流紧贴在走线正下方，路径最短', ok: '回流基本跟着走线，只有少量绕行', warn: '回流有明显绕行，环路偏大', bad: '回流绕得很远，环路大，容易辐射和串扰', na: '' }[level];
	if (top && (cls === 'slow' || cls === 'power')) summary += cls === 'slow' ? '（低速信号，影响小）' : '（电源走线，仅供参考）';
	return { level, label, color: VERDICT_COLOR[level], summary };
}

/** 指标的通俗解释（鼠标悬停显示） */
export const METRIC_HELP = {
	detour: '回流实际走的路比信号线长出多少。越接近 0 越好。',
	loop: '信号"去程"和回流"回程"围成的面积。面积越大，越容易向外辐射，也越容易被干扰。',
	deltaL: '比理想情况（下方是完整铜皮、换层处就近回流）多出来的环路电感。小于 0.2 nH 很好，大于 1 nH 值得改。',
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
	{ key: 'issue', text: '问题位置（编号同列表）' },
	{ key: 'fix', text: '建议补的电容 / 过孔' },
	{ key: 'spot', text: '全板体检发现的问题点' },
] as const;
