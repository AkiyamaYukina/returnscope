// 开发工具：把正在运行的嘉立创EDA 的 PCB 画布截图与 OSD 叠加层合成为一张图（即用户实际看到的效果）。
// 用法：node tools/eda-osd-shot.mjs <输出.png> [x,y,w,h 裁剪（设备像素）]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodePng, encodePng } from './png.mjs';

const [out, crop] = process.argv.slice(2);
const here = path.dirname(fileURLToPath(import.meta.url));
const exec = (code) => {
	const tmp = path.join(os.tmpdir(), `rs-${Date.now()}-${Math.random().toString(36).slice(2)}.js`);
	fs.writeFileSync(tmp, code);
	try {
		return JSON.parse(execFileSync(process.execPath, [path.join(here, 'eda-exec.mjs'), tmp, '60000'], { maxBuffer: 512 * 1024 * 1024 }).toString());
	}
	finally {
		fs.unlinkSync(tmp);
	}
};
const res = exec(`const blob = await eda.dmt_EditorControl.getCurrentRenderedAreaImage(); const b64 = await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(String(fr.result)); fr.readAsDataURL(blob); }); const e = document.getElementById('returnscope-osd'); return { pcb: b64, osd: e && e.style.display !== 'none' ? e.toDataURL('image/png') : null, osdSize: e ? [e.width, e.height] : null };`);
if (!res.success) {
	console.error(JSON.stringify(res).slice(0, 400));
	process.exit(1);
}
const dec = (uri) => decodePng(Buffer.from(uri.split(',')[1], 'base64'));
const pcb = dec(res.result.pcb);
const outPx = Uint8Array.from(pcb.rgba);
if (res.result.osd) {
	const osd = dec(res.result.osd);
	const w = Math.min(pcb.w, osd.w);
	const h = Math.min(pcb.h, osd.h);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const a = osd.rgba[(y * osd.w + x) * 4 + 3] / 255;
			if (!a) continue;
			const o = (y * pcb.w + x) * 4;
			const s = (y * osd.w + x) * 4;
			for (let k = 0; k < 3; k++) outPx[o + k] = Math.round(osd.rgba[s + k] * a + outPx[o + k] * (1 - a));
		}
	}
	console.log(`pcb ${pcb.w}x${pcb.h}, osd ${osd.w}x${osd.h}`);
}
else console.log(`pcb ${pcb.w}x${pcb.h}, 没有可见的 OSD 叠加层`);
let W = pcb.w;
let H = pcb.h;
let data = outPx;
if (crop) {
	const [cx, cy, cw, ch] = crop.split(',').map(Number);
	data = new Uint8Array(cw * ch * 4);
	for (let y = 0; y < ch; y++) data.set(outPx.subarray(((cy + y) * pcb.w + cx) * 4, ((cy + y) * pcb.w + cx + cw) * 4), y * cw * 4);
	W = cw;
	H = ch;
}
fs.writeFileSync(out, encodePng(W, H, data));
console.log(`${out} ${W}x${H}`);
