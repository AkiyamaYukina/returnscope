/**
 * 写回工程（模拟宿主）：找修复 → 写进板子 → 重新读板复算，复算结果应与修复建议预测的一致；
 * 中途失败时整组回滚，板子不留下半截元件。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { demoBoard } from '../../core/src/demo.ts';
import { analyzeNet } from '../../core/src/analyze.ts';
import { optimizeNet, type FixCap } from '../../core/src/optimize.ts';
import { makeMockEda } from '../src/panel/mock-eda.ts';
import { extractBoard } from '../src/panel/extract.ts';
import { writeFixes } from '../src/osd/writeback.ts';

const kinds = (objs: Array<Record<string, unknown>>): string[] => objs.map((o) => (o.getState_PrimitiveType as () => string)());

test('写回：DATA 换层补去耦电容，写进板子后重新读板复算，ΔL 与预测一致', async () => {
	const src = demoBoard();
	const host = makeMockEda(src);
	(globalThis as unknown as { eda: unknown }).eda = host.eda;
	const plan = optimizeNet((await extractBoard()).board, 'DATA');
	const cap = plan.fixes[0] as FixCap;
	assert.equal(cap.kind, 'cap');
	const rep = await writeFixes(plan.fixes);
	console.log(`  写入：电容 ${rep.caps}（${rep.designators.join('、')}）、过孔 ${rep.vias}、连线 ${rep.tracks}；命令组 ${host.groups.join(' → ')}`);
	assert.equal(rep.error, undefined);
	assert.deepEqual([rep.caps, rep.vias, rep.tracks], [1, 2, 2]);
	assert.deepEqual(host.groups.map((g) => g.split(':')[0]), ['begin', 'commit'], '一次写回是一个命令组，可一次撤销');
	assert.deepEqual(kinds(host.created).sort(), ['Component', 'Line', 'Line', 'Via', 'Via']);
	// 重新读板：电容两个焊盘挂上了建议的网络，分析能看到新的回流通道
	const after = (await extractBoard()).board;
	const pads = after.pads.filter((p) => p.designator === rep.designators[0]);
	assert.deepEqual(pads.map((p) => p.net).sort(), cap.pads.map((p) => p.net).sort());
	const a = analyzeNet(after, 'DATA');
	console.log(`  复算：ΔL ${plan.before!.toFixed(3)} → ${a.metrics.deltaLnH!.toFixed(3)} nH（修复建议预测 ${plan.after!.toFixed(3)} nH）`);
	assert.ok(Math.abs(a.metrics.deltaLnH! / plan.after! - 1) < 0.1, '写回后复算的 ΔL 与预测相差 <10%（实际封装焊盘位置与模型略有不同，另加了焊盘到过孔的连线）');
	assert.ok(!a.issues.some((i) => i.kind === 'no-return-via' && Math.hypot(i.x - 12, i.y - 12) < 1), '左侧换层处不再缺回流通道');
});

test('写回：中途失败整组回滚，板子不留半截元件', async () => {
	const host = makeMockEda(demoBoard());
	(globalThis as unknown as { eda: unknown }).eda = host.eda;
	const plan = optimizeNet((await extractBoard()).board, 'DATA');
	host.failNextPlace();
	const rep = await writeFixes(plan.fixes);
	console.log(`  失败：${rep.error}；命令组 ${host.groups.join(' → ')}`);
	assert.match(rep.error ?? '', /放置电容失败/);
	assert.deepEqual(host.groups.map((g) => g.split(':')[0]), ['begin', 'rollback']);
	assert.equal(host.created.length, 0, '回滚后不留下任何新图元');
	assert.deepEqual([rep.caps, rep.vias, rep.tracks], [0, 0, 0]);
});
