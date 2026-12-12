// 下载嘉立创官方发布的专业版 V3 格式说明包，取出其中的示例工程（【泰山派1F】金手指核心板，立创开源）到 .cache/samples/，
// 供解析器测试用。不放进仓库：只在本地按需下载。用法：node tools/fetch-samples.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, '.cache/samples');
const URL = 'https://image.lceda.cn/files/lceda-pro-file-format-v3_2025.10.21.zip';
fs.mkdirSync(out, { recursive: true });
const dest = path.join(out, 'tsp.epro2');
if (fs.existsSync(dest)) {
	console.log(`已存在 ${path.relative(root, dest)}`);
	process.exit(0);
}
console.log(`下载 ${URL} …`);
const buf = Buffer.from(await (await fetch(URL)).arrayBuffer());
// 只解出 .epro2 一个文件（zip：中央目录 → 本地文件头 → 数据）
let eocd = buf.length - 22;
while (eocd > 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
let p = buf.readUInt32LE(eocd + 16);
for (let k = 0, n = buf.readUInt16LE(eocd + 10); k < n; k++) {
	const method = buf.readUInt16LE(p + 10);
	const csize = buf.readUInt32LE(p + 20);
	const nlen = buf.readUInt16LE(p + 28);
	const local = buf.readUInt32LE(p + 42);
	const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
	p += 46 + nlen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
	if (!name.endsWith('.epro2')) continue;
	const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
	const data = buf.subarray(start, start + csize);
	fs.writeFileSync(dest, method === 8 ? inflateRawSync(data) : data);
	console.log(`已保存 ${path.relative(root, dest)}`);
}
