/**
 * 测试案例：回流修复建议（以 ΔL 为目标自动放置去耦电容 / 缝合过孔）
 *  - DATA 换层 GND↔3V3、附近没有去耦电容 → 在换层过孔旁放一颗 0402 电容，ΔL 下降 > 20%，且与其他网络铜皮保持间距
 *  - 把 L3 改成 GND（同网络换层）→ 补 GND 缝合过孔，ΔL 下降
 *  - GOOD 对照走线 → 不做任何修改
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { demoBoard } from '../src/demo.ts';
import { optimizeNet } from '../src/optimize.ts';
import { dist2PointSeg } from '../src/geom.ts';
import type { BoardModel } from '../src/board.ts';

/** 新加铜皮（圆心 x,y，半径 r，网络 net）到其他网络走线/过孔的最小间隙（mm） */
function gap(board: BoardModel, x: number, y: number, r: number, net: string): number {
	let g = Infinity;
	for (const t of board.tracks) if (t.net !== net) g = Math.min(g, Math.sqrt(dist2PointSeg(x, y, t.x1, t.y1, t.x2, t.y2)) - t.width / 2 - r);
	for (const v of board.vias) if (v.net !== net && Math.hypot(v.x - x, v.y - y) > 1e-9) g = Math.min(g, Math.hypot(v.x - x, v.y - y) - v.diameter / 2 - r);
	return g;
}

test('修复建议：DATA 换层 GND↔3V3 → 就近补去耦电容', () => {
	const board = demoBoard();
	const r = optimizeNet(board, 'DATA');
	for (const f of r.fixes) console.log(`  ${f.kind === 'cap' ? `电容（${f.layer === 1 ? '顶层' : '底层'}，${f.pads.map((p) => p.net).join('–')}）` : `${f.net} 过孔`} @(${f.x.toFixed(2)}, ${f.y.toFixed(2)})，距换层过孔 ${f.distanceMm.toFixed(2)} mm，ΔL ${f.deltaLBefore.toFixed(3)} → ${f.deltaLAfter.toFixed(3)} nH（复算 ${f.evaluated} 个候选）`);
	console.log(`  合计 ΔL ${r.before?.toFixed(3)} → ${r.after?.toFixed(3)} nH，用时 ${r.ms.toFixed(0)} ms；跳过：${r.skipped.map((s) => s.reason).join('；') || '无'}`);
	const cap = r.fixes.find((f) => f.kind === 'cap' && Math.hypot(f.at.x - 12, f.at.y - 12) < 0.1);
	assert.ok(cap && cap.kind === 'cap', '第一个换层过孔旁应放一颗电容');
	assert.deepEqual([...cap.pads.map((p) => p.net)].sort(), ['3V3', 'GND']);
	assert.ok(cap.distanceMm <= 2, '电容应在换层过孔 2 mm 内');
	assert.ok(r.after! < r.before! * 0.8, 'ΔL 应下降 > 20%');
	// 新加的过孔与其他网络的走线、过孔保持间距（默认 0.15 mm）
	for (const v of cap.vias) assert.ok(gap(board, v.x, v.y, v.diameter / 2, v.net) >= 0.15 - 1e-9, `${v.net} 过孔间距不足`);
	// 修复后不应再报"换层缺回流路径"（高危）
	assert.ok(!r.analysis.issues.some((i) => i.kind === 'no-return-via' && Math.hypot(i.x - 12, i.y - 12) < 0.1));
});

test('修复建议：同网络换层（GND↔GND）→ 补缝合过孔', () => {
	// L3 改成 GND 铺铜：反焊盘按非 GND 过孔重新开（取 L2 GND 的反焊盘，不要开槽）
	const board = demoBoard();
	const l2 = board.areas.find((a) => a.net === 'GND')!;
	const l3 = board.areas.find((a) => a.net === '3V3')!;
	l3.net = 'GND';
	l3.regions = [{ outer: l2.regions[0].outer, holes: l2.regions[0].holes.slice(1) }];
	const r = optimizeNet(board, 'DATA');
	for (const f of r.fixes) console.log(`  ${f.kind} @(${f.x.toFixed(2)}, ${f.y.toFixed(2)})，距换层过孔 ${f.distanceMm.toFixed(2)} mm，ΔL ${f.deltaLBefore.toFixed(3)} → ${f.deltaLAfter.toFixed(3)} nH`);
	console.log(`  合计 ΔL ${r.before?.toFixed(3)} → ${r.after?.toFixed(3)} nH；跳过：${r.skipped.map((s) => s.reason).join('；') || '无'}`);
	assert.ok(r.fixes.length >= 1, '应至少补一个缝合过孔');
	assert.ok(r.fixes.every((f) => f.kind === 'via' && f.net === 'GND'));
	for (const f of r.fixes) if (f.kind === 'via') assert.ok(gap(board, f.x, f.y, f.diameter / 2, f.net) >= 0.15 - 1e-9);
	assert.ok(r.after! < r.before!, 'ΔL 应下降');
});

test('修复建议：对照走线不做修改', () => {
	const r = optimizeNet(demoBoard(), 'GOOD');
	assert.equal(r.fixes.length, 0);
	assert.equal(r.after, r.before);
});

test('修复建议：板上完全没有去耦电容时也能给出位置', () => {
	const b = demoBoard();
	const caps = new Set(b.components.filter((c) => c.designator.startsWith('C')).flatMap((c) => c.padIds));
	b.pads = b.pads.filter((p) => !caps.has(p.id));
	b.components = b.components.filter((c) => !c.designator.startsWith('C'));
	const r = optimizeNet(b, 'DATA');
	console.log(`  无电容：修复 ${r.fixes.length} 处，ΔL ${r.before ?? '无通路'} → ${r.after?.toFixed(3)} nH；跳过：${r.skipped.map((s) => s.reason).join('；') || '无'}`);
	assert.equal(r.before, undefined);
	assert.ok(r.fixes.length >= 2 && r.fixes.every((f) => f.kind === 'cap'), '两个换层点都应补上电容');
	assert.ok(r.after !== undefined && Number.isFinite(r.after));
});
