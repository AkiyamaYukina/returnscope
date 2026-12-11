/**
 * 测试案例 7–10：板级分析流水线（示例板）
 *  7. CLK 跨封闭开槽 → 识别跨分割、ΔL 显著；把开槽缩短到走线外 → 问题消失、ΔL 归零附近
 *  8. DATA 换层且参考面 GND↔3V3 → 第一个换层过孔报"缺回流转移"；补去耦电容后 ΔL 下降
 *  9. MOSI 贴铺铜边缘 → 报"贴边"
 * 10. GOOD 对照走线 → 无高危问题，ΔL ≈ 0
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeNet, listSignalNets } from '../src/analyze.ts';
import { demoBoard } from '../src/demo.ts';

const fmt = (r: ReturnType<typeof analyzeNet>): string =>
	`ΔL ${r.metrics.deltaLnH?.toFixed(3)} nH，环路面积 ${r.metrics.loopAreaMm2?.toFixed(2)} mm²，绕行 ${r.metrics.detourMm.toFixed(1)} mm，网格 ${r.grid.nx}×${r.grid.ny}@${r.grid.d.toFixed(3)}mm，${r.solve.iterations} 次迭代 ${r.solve.ms.toFixed(0)} ms；问题：${r.issues.map((i) => `${i.kind}/${i.severity}`).join(', ') || '无'}`;

test('示例板网络列表', () => {
	assert.deepEqual(listSignalNets(demoBoard()), ['CLK', 'DATA', 'GOOD', 'MOSI']);
});

test('CLK 跨开槽：识别跨分割，缩短开槽后问题消失', () => {
	const bad = analyzeNet(demoBoard(), 'CLK');
	console.log(`  跨槽：${fmt(bad)}`);
	assert.ok(bad.ok);
	const cross = bad.issues.find((i) => i.kind === 'split-crossing');
	assert.ok(cross, '应识别跨分割');
	assert.equal(cross.severity, 'high');
	assert.ok(Math.abs(cross.x - 20) < 0.5 && Math.abs(cross.y - 18) < 0.2, '位置应在开槽处');
	const good = analyzeNet(demoBoard({ shortenSlot: true }), 'CLK');
	console.log(`  缩短开槽后：${fmt(good)}`);
	assert.ok(!good.issues.some((i) => i.kind === 'split-crossing'));
	assert.ok(bad.metrics.deltaLnH! > 1.0, '跨 15 mm 开槽的附加电感应 >1 nH');
	assert.ok(good.metrics.deltaLnH! < bad.metrics.deltaLnH! * 0.2, '修复后 ΔL 应降到 1/5 以下');
});

test('DATA 换层 GND↔3V3：缺就近去耦电容；补电容后 ΔL 下降', () => {
	const bad = analyzeNet(demoBoard(), 'DATA');
	console.log(`  修复前：${fmt(bad)}`);
	assert.ok(bad.ok);
	const refs = Object.fromEntries(bad.refs.map((r) => [r.layer, r.refs.map((x) => x.net)]));
	assert.deepEqual(refs[1], ['GND']);
	assert.deepEqual(refs[2], ['3V3']);
	const tr = bad.issues.find((i) => i.kind === 'no-return-via' && Math.abs(i.x - 12) < 0.1);
	assert.ok(tr, '第一个换层过孔应报缺回流转移');
	assert.ok(!bad.issues.some((i) => (i.kind === 'no-return-via' || i.kind === 'far-return-via') && Math.abs(i.x - 28) < 0.1), '第二个过孔有 C1，不应报');
	const fixed = analyzeNet(demoBoard({ fixDataDecap: true }), 'DATA');
	console.log(`  补 C3 后：${fmt(fixed)}`);
	assert.ok(!fixed.issues.some((i) => i.kind === 'no-return-via'));
	assert.ok(fixed.metrics.deltaLnH! < bad.metrics.deltaLnH! * 0.8, '补电容后 ΔL 应下降 >20%');
});

test('MOSI 贴铺铜边缘；GOOD 对照无高危问题', () => {
	const mosi = analyzeNet(demoBoard(), 'MOSI');
	console.log(`  MOSI：${fmt(mosi)}`);
	assert.ok(mosi.issues.some((i) => i.kind === 'plane-edge'), '应报贴边');
	const good = analyzeNet(demoBoard(), 'GOOD');
	console.log(`  GOOD：${fmt(good)}`);
	assert.ok(!good.issues.some((i) => i.severity === 'high'));
	assert.ok(Math.abs(good.metrics.deltaLnH!) < 0.3, '对照走线 ΔL 应接近 0');
});
