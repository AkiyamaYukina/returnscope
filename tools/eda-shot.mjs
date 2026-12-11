// 开发工具：截取正在运行的嘉立创EDA 当前画布（经 easyeda-bridge），保存为图片。用法：node tools/eda-shot.mjs <输出文件>
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const out = process.argv[2];
const code = `const blob = await eda.dmt_EditorControl.getCurrentRenderedAreaImage(); if (!blob) return { ok: false }; const b64 = await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result)); fr.readAsDataURL(blob); }); return { ok: true, type: blob.type, size: blob.size, dataUrl: b64 };`;
const tmp = path.join(os.tmpdir(), `rs-shot-${Date.now()}.js`);
fs.writeFileSync(tmp, code);
const here = path.dirname(fileURLToPath(import.meta.url));
const res = JSON.parse(execFileSync(process.execPath, [path.join(here, 'eda-exec.mjs'), tmp, '60000'], { maxBuffer: 256 * 1024 * 1024 }).toString());
fs.unlinkSync(tmp);
if (!res.success || !res.result?.ok) {
	console.error('截图失败', JSON.stringify(res).slice(0, 300));
	process.exit(1);
}
const m = /^data:([^;]+);base64,(.*)$/.exec(res.result.dataUrl);
fs.writeFileSync(out, Buffer.from(m[2], 'base64'));
console.log(`${out} ${m[1]} ${res.result.size} bytes`);
