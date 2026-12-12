/**
 * 回流透视 ReturnScope —— 插件主进程
 *  - 顶部菜单：画布叠加显示（OSD）/ 打开面板 / 全板扫描 / 回流实验室示例板 / 关于
 *  - OSD：回流分布直接叠加在 PCB 画布上（默认叠加层，见 src/osd/overlay.ts；另有彩色图、等值区两种后备显示方式）
 *  - 把 PCB 选中与图元变化事件经消息总线转发给面板（事件接口仅主进程可用）
 */
import extensionConfig from '../extension.json' with { type: 'json' };
import { Osd } from './osd/osd.ts';

const PANEL_ID = 'returnscope-panel';

let osd: Osd | null = null;

/** 画布叠加显示（OSD）开/关。依赖宿主页面结构，不可用时提示改用面板。 */
export async function toggleOsd(): Promise<void> {
	try {
		osd ??= new Osd({ openPanel: () => void open(''), openDemo: () => void open('demo') });
		const r = await osd.toggle();
		if (!r.ok) eda.sys_Dialog.showInformationMessage(`${r.reason ?? '无法开启画布叠加显示'}\n\n可以改用"打开回流透视面板"。`, '回流透视');
	}
	catch (e) {
		eda.sys_Dialog.showInformationMessage(`当前环境不支持画布叠加显示：${(e as Error)?.message ?? e}\n\n可以改用"打开回流透视面板"。`, '回流透视');
	}
}

function registerHostEvents(): void {
	try {
		if (!eda.pcb_Event.isEventListenerAlreadyExist('returnscope-select')) {
			// 扩展运行环境里枚举不是全局变量，这里用字面值（EPCB_MouseEventType.SELECTED = 'selected'）
			eda.pcb_Event.addMouseEventListener('returnscope-select', 'selected' as EPCB_MouseEventType, (_type, props) => {
				eda.sys_MessageBus.publish('returnscope/select', props);
			});
		}
		if (!eda.pcb_Event.isEventListenerAlreadyExist('returnscope-change')) {
			eda.pcb_Event.addPrimitiveEventListener('returnscope-change', 'all', (type, props) => {
				eda.sys_MessageBus.publish('returnscope/change', { type, props });
			});
		}
	}
	catch {
		// 旧版本没有事件接口：面板会轮询选中状态兜底
	}
}

// eslint-disable-next-line unused-imports/no-unused-vars
export function activate(status?: 'onStartupFinished', arg?: string): void {
	registerHostEvents();
}

async function open(mode: '' | 'demo' | 'scan'): Promise<void> {
	registerHostEvents();
	await eda.sys_Storage.setExtensionUserConfig('returnscope.mode', mode === 'demo' ? 'demo' : '');
	await eda.sys_IFrame.openIFrame('/iframe/index.html', 1180, 760, PANEL_ID, {
		title: '回流透视 ReturnScope',
		maximizeButton: true,
		minimizeButton: true,
		grayscaleMask: false,
	});
	if (mode === 'scan') setTimeout(() => eda.sys_MessageBus.publish('returnscope/scan', {}), 2500);
}

export async function openPanel(): Promise<void> {
	await open('');
}

export async function scanBoard(): Promise<void> {
	await open('scan');
}

export async function openDemo(): Promise<void> {
	await open('demo');
}

export function about(): void {
	eda.sys_Dialog.showInformationMessage(
		`回流透视 ReturnScope v${extensionConfig.version}\n\n在参考平面上求解准静态磁场面电流，实时可视化 PCB 回流路径（DC → 高频），量化跨分割、换层缺回流过孔带来的附加电感与辐射。\n\n#嘉立创EDA AI生态热身赛`,
		'关于回流透视',
	);
}
