/**
 * 命令行工具（GitHub Action 也是调它）：对仓库里的示例工程做全板体检与单条网络分析
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const run = (...args: string[]): { code: number | null; out: string } => {
	const r = spawnSync(process.execPath, [path.join(root, 'cli/returnscope.ts'), ...args], { encoding: 'utf8', cwd: root });
	return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

test('命令行：示例工程全板体检，出 JSON / HTML / Markdown 报告，有较差网络时按 --fail-on 失败', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-cli-'));
	const json = path.join(dir, 'r.json');
	const html = path.join(dir, 'r.html');
	const md = path.join(dir, 's.md');
	const r = run('examples/回流实验室示例板.epru', '--quiet', '--json', json, '--html', html, '--summary', md, '--fail-on', 'bad');
	console.log(r.out.split('\n').slice(0, 6).map((l) => `  ${l}`).join('\n'));
	assert.equal(r.code, 1, '示例板有较差网络，--fail-on bad 应以 1 退出');
	const rep = JSON.parse(fs.readFileSync(json, 'utf8'));
	const level = Object.fromEntries(rep.rows.map((x: { net: string; level: string }) => [x.net, x.level]));
	assert.deepEqual(level, { CLK: 'bad', DATA: 'bad', MOSI: 'warn', GOOD: 'good' });
	assert.equal(rep.counts.bad, 2);
	const clk = rep.rows.find((x: { net: string }) => x.net === 'CLK');
	assert.equal(clk.maxNodes, 128, '较差的网络在报告里按 128 节点精算');
	assert.ok(Math.abs(clk.deltaLnH - 1.673) < 0.01);
	const h = fs.readFileSync(html, 'utf8');
	assert.match(h, /回流透视报告/);
	assert.match(h, /data:image\/png;base64,/, 'HTML 报告里带热力图');
	assert.match(fs.readFileSync(md, 'utf8'), /\| 较差 \| 一般 \| 良好 \| 优秀 \|/);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('命令行：单条网络给出结论、问题与改法；读不了的文件以 2 退出', () => {
	const r = run('examples/回流实验室示例板.epru', '--quiet', '--net', 'CLK', '--net', 'GOOD');
	assert.equal(r.code, 0);
	assert.match(r.out, /较差 {2}CLK/);
	assert.match(r.out, /怎么改：缝的一端离走线约 3\.0 mm/);
	assert.match(r.out, /优秀 {2}GOOD/);
	assert.equal(run('README.md').code, 2);
});
