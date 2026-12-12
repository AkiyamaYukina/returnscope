/**
 * 嘉立创EDA 专业版工程解析（命令行、GitHub Action、MCP 服务读板用）
 *  - 往返：内置示例板导出成工程日志再读回，几何与分析结果不变
 *  - 真实工程：官方格式说明包里的【泰山派1F】金手指核心板（8 层，立创开源；node tools/fetch-samples.mjs 下载，没有则跳过）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { analyzeNet } from '../src/analyze.ts';
import { demoBoard } from '../src/demo.ts';
import { boardFromProject, boardToProjectLog, parseProjectLog } from '../src/epro.ts';
import { pointInRegion, pointInRing, ringArea } from '../src/geom.ts';
import { readZip } from '../../cli/unzip.ts';

test('工程日志往返：示例板导出再读回，几何与分析结果不变', () => {
	const src = demoBoard();
	const { board, warnings } = boardFromProject(parseProjectLog(boardToProjectLog(src)));
	assert.deepEqual(warnings, []);
	assert.equal(board.tracks.length, src.tracks.length);
	assert.equal(board.vias.length, src.vias.length);
	assert.equal(board.pads.length, src.pads.length);
	assert.equal(board.areas.length, src.areas.length);
	assert.equal(board.stackup.copper.length, src.stackup.copper.length);
	assert.ok(Math.abs(board.stackup.totalThickness - src.stackup.totalThickness) < 1e-3);
	for (const p of src.pads) {
		const q = board.pads.find((x) => x.id === p.id || x.id.endsWith(p.id))!;
		assert.ok(q && q.net === p.net && Math.hypot(q.x - p.x, q.y - p.y) < 1e-4 && Math.abs(Math.abs(ringArea(q.shape)) - Math.abs(ringArea(p.shape))) < 1e-4, `焊盘 ${p.designator}.${p.number}`);
	}
	for (const net of ['CLK', 'DATA']) {
		const a = analyzeNet(src, net).metrics.deltaLnH!;
		const b = analyzeNet(board, net).metrics.deltaLnH!;
		console.log(`  ${net}：原板 ${a.toFixed(3)} nH，读回 ${b.toFixed(3)} nH`);
		assert.ok(Math.abs(a / b - 1) < 0.005);
	}
});

const SAMPLE = new URL('../../.cache/samples/tsp.epro2', import.meta.url);
test('真实工程：泰山派 1F 核心板（8 层），焊盘位置与叠层正确', { skip: !fs.existsSync(SAMPLE) && '没有样本（node tools/fetch-samples.mjs 下载）' }, () => {
	const entry = readZip(fs.readFileSync(SAMPLE)).find((e) => e.name.endsWith('.epru'))!;
	const t0 = Date.now();
	const { board, warnings } = boardFromProject(parseProjectLog(entry.read().toString('utf8')));
	const ms = Date.now() - t0;
	assert.deepEqual(warnings, []);
	assert.equal(board.stackup.copper.length, 8);
	assert.ok(Math.abs(board.stackup.totalThickness - 1.6) < 0.01);
	// 有网络的焊盘都应该连着：同网络走线端点或过孔落在焊盘里，或者焊盘在同网络铺铜里（底层元件要镜像、封装有自己的原点，错一处就大面积对不上）
	const ends = new Map<string, number[][]>();
	for (const t of board.tracks) (ends.get(t.net) ?? ends.set(t.net, []).get(t.net)!).push([t.x1, t.y1, t.layer], [t.x2, t.y2, t.layer]);
	for (const v of board.vias) (ends.get(v.net) ?? ends.set(v.net, []).get(v.net)!).push([v.x, v.y, 12]);
	let n = 0;
	let ok = 0;
	for (const p of board.pads) {
		if (!p.net) continue;
		n++;
		const hit = (ends.get(p.net) ?? []).some(([x, y, l]) => (l === p.layer || l === 12 || p.layer === 12) && pointInRing(p.shape, x, y))
			|| board.areas.some((a) => a.net === p.net && (a.layer === p.layer || p.layer === 12) && a.regions.some((r) => pointInRegion(r, p.x, p.y)));
		if (hit) ok++;
	}
	console.log(`  读板 ${ms} ms：走线 ${board.tracks.length}、过孔 ${board.vias.length}、焊盘 ${board.pads.length}、铜皮 ${board.areas.length}；有网络的焊盘 ${ok}/${n} 连着同网络的走线、过孔或铺铜`);
	assert.ok(ok / n > 0.99);
	const usb = analyzeNet(board, 'USB2_HOST2_DM');
	console.log(`  USB2_HOST2_DM：ΔL ${usb.metrics.deltaLnH?.toFixed(2)} nH，参考 ${usb.refs.map((r) => r.refs.map((x) => x.name).join('+')).join('; ')}`);
	assert.ok(usb.ok && usb.metrics.deltaLnH! < 0.3, '高速差分线走在完整地平面上');
	// S06 夹在 POWER05（分成多块电源岛）与 GND07 之间：按距离固定分流时近处的电源岛要承担 65%，ΔL 被算成 6 nH 并误报"换层缺回流通道"
	const usb3 = analyzeNet(board, 'USB3_HOST1_DP', { maxNodes: 80 });
	const s06 = usb3.refs.find((r) => r.refs.length === 2)!;
	const gnd = s06.refs.find((r) => r.net === 'GND')!;
	console.log(`  USB3_HOST1_DP：${s06.layerName} 回流 ${s06.refs.map((r) => `${r.name} ${Math.round(r.fraction * 100)}%`).join(' + ')}，ΔL ${usb3.metrics.deltaLnH?.toFixed(2)} nH，问题 ${usb3.issues.filter((i) => i.severity !== 'low').map((i) => i.kind).join('、') || '无'}`);
	assert.ok(gnd.fraction > 0.9, '电源岛承接不了回流，回流应几乎全部走 GND07');
	assert.ok(usb3.metrics.deltaLnH! < 3);
	assert.ok(!usb3.issues.some((i) => i.severity === 'high'));
});
