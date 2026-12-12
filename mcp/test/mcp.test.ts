/**
 * MCP 服务：按 stdio 协议启动，握手、列工具、调用分析工具（示例工程）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const example = path.join(root, 'examples/回流实验室示例板.epru');

test('MCP 服务：握手、列出工具、分析一条网络、找修复位置、全板体检带进度', async () => {
	const p = spawn(process.execPath, [path.join(root, 'mcp/server.ts')], { stdio: ['pipe', 'pipe', 'inherit'] });
	const pending = new Map<number, (m: Record<string, unknown>) => void>();
	const progress: Array<{ progressToken: string; progress: number; total: number }> = [];
	readline.createInterface({ input: p.stdout }).on('line', (l) => {
		const m = JSON.parse(l);
		if (m.method === 'notifications/progress') progress.push(m.params);
		else pending.get(m.id)?.(m);
	});
	let seq = 0;
	const call = (method: string, params: unknown): Promise<Record<string, any>> => new Promise((res) => { // eslint-disable-line @typescript-eslint/no-explicit-any
		const id = ++seq;
		pending.set(id, res);
		p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
	});
	try {
		const init = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
		assert.equal(init.result.protocolVersion, '2025-06-18');
		p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
		const tools = await call('tools/list', {});
		assert.deepEqual(tools.result.tools.map((t: { name: string }) => t.name), ['list_nets', 'analyze_return_path', 'scan_board', 'optimize_stitching']);
		const clk = await call('tools/call', { name: 'analyze_return_path', arguments: { project: example, net: 'CLK' } });
		console.log(clk.result.content[0].text.split('\n').map((l: string) => `  ${l}`).join('\n'));
		assert.equal(clk.result.isError, false);
		assert.equal(clk.result.structuredContent.level, 'bad');
		assert.match(clk.result.content[0].text, /跨分割（严重）/);
		assert.match(clk.result.content[0].text, /辐射估算：按 50 MHz、上升 1 ns、峰值 1 mA 估算，150 MHz（3 次谐波）超出 B 类限值/);
		assert.equal(clk.result.structuredContent.harmonics.length, 10, '30 MHz–1 GHz 内 50 MHz 方波的 1–19 次奇次谐波');
		const fix = await call('tools/call', { name: 'optimize_stitching', arguments: { project: example, net: 'DATA' } });
		console.log(fix.result.content[0].text.split('\n').map((l: string) => `  ${l}`).join('\n'));
		assert.ok(fix.result.structuredContent.fixes.length >= 1);
		assert.ok(fix.result.structuredContent.after < fix.result.structuredContent.before);
		const scan = await call('tools/call', { name: 'scan_board', arguments: { project: example }, _meta: { progressToken: 'scan-1' } });
		console.log(scan.result.content[0].text.split('\n').map((l: string) => `  ${l}`).join('\n'));
		assert.deepEqual(scan.result.structuredContent.counts, { bad: 2, warn: 1, ok: 0, good: 1, na: 0 });
		// 4 条粗筛，再用细网格复核较差的 2 条和一般的 1 条
		assert.deepEqual(progress.map((x) => `${x.progressToken} ${x.progress}/${x.total}`), ['scan-1 1/4', 'scan-1 2/4', 'scan-1 3/4', 'scan-1 4/4', 'scan-1 5/7', 'scan-1 6/7', 'scan-1 7/7'], '体检时逐网络发进度通知，复核阶段接着往下数');
		const bad = await call('tools/call', { name: 'analyze_return_path', arguments: { project: 'nope.epro2', net: 'X' } });
		assert.equal(bad.result.isError, true);
	}
	finally {
		p.kill();
	}
});
