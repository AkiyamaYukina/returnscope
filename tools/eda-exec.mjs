// 开发工具：通过本机 easyeda-bridge 在正在运行的嘉立创EDA 里执行一段扩展 API 代码。
// 用法：node tools/eda-exec.mjs <代码文件.js> [超时毫秒]   （代码是 async 函数体，用 return 返回结果）
import fs from 'node:fs';

const [file, timeout = '30000'] = process.argv.slice(2);
const code = fs.readFileSync(file, 'utf8');
let port = 0;
for (let p = 49620; p <= 49629 && !port; p++) {
	try {
		const r = await (await fetch(`http://127.0.0.1:${p}/health`, { signal: AbortSignal.timeout(800) })).json();
		if (r.service === 'easyeda-bridge') port = p;
	}
	catch { /* 下一个端口 */ }
}
if (!port) {
	console.error('未找到 easyeda-bridge 服务');
	process.exit(2);
}
const res = await fetch(`http://127.0.0.1:${port}/execute`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, timeout: Number(timeout) }), signal: AbortSignal.timeout(Number(timeout) + 5000) });
const text = await res.text();
try {
	console.log(JSON.stringify(JSON.parse(text), null, 1));
}
catch {
	console.log(text);
}
