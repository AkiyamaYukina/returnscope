/** OSD 开发入口：打包后经 easyeda-bridge 注入正在运行的编辑器，挂到 window.__returnscope 供反复调试 */
import { Osd } from './osd.ts';

const g = window as unknown as { __returnscope?: Osd };
try {
	g.__returnscope?.disable();
}
catch { /* 上一个实例可能已失效 */ }
g.__returnscope = new Osd();
