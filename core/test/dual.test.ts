/**
 * 内层走线夹在两个参考平面之间：回流在两平面上的分流按总磁能最小确定，而不是按距离定死。
 * 场景：示例板的 DATA 中段改走 L3，上方 L2 GND（去掉开槽）、下方 L4 3V3；换层处只有远处的去耦电容。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeNet } from '../src/analyze.ts';
import { demoBoard, L3, L4 } from '../src/demo.ts';
import type { BoardModel } from '../src/board.ts';

function stripline(power: 'solid' | 'split'): BoardModel {
	const b = demoBoard();
	for (const t of b.tracks) if (t.net === 'DATA' && t.layer === L4) t.layer = L3;
	b.stackup.copper.find((c) => c.id === L3)!.name = 'L3 信号';
	b.stackup.copper.find((c) => c.id === L4)!.name = 'L4 3V3';
	const gnd = b.areas.find((a) => a.net === 'GND')!;
	gnd.regions[0].holes = gnd.regions[0].holes.slice(1);
	const pwr = b.areas.find((a) => a.net === '3V3')!;
	pwr.layer = L4;
	if (power === 'split') {
		// 3V3 在 x = 20 处分成左右两块（缝宽 0.5 mm），DATA 中段从缝上横穿
		const holes = pwr.regions[0].holes;
		const cx = (ring: number[]): number => ring.filter((_, i) => i % 2 === 0).reduce((s, v) => s + v, 0) / (ring.length / 2);
		const half = (x0: number, x1: number) => ({ outer: [x0, 0.5, x1, 0.5, x1, 29.5, x0, 29.5], holes: holes.filter((h) => cx(h) > x0 && cx(h) < x1) });
		pwr.regions = [half(0.5, 19.75), half(20.25, 39.5)];
	}
	return b;
}

const gndShare = (a: ReturnType<typeof analyzeNet>): number => a.refs.find((r) => r.layer === L3)!.refs.find((r) => r.net === 'GND')!.fraction;

test('内层双平面分流：实际环路电感是分流比例的二次函数，取总磁能最小处', () => {
	const b = stripline('solid');
	const g = analyzeNet(b, 'DATA', { stopAfter: 'grid' }).grid;
	const window: [number, number, number, number] = [g.x0, g.y0, g.x0 + (g.nx - 1) * g.d, g.y0 + (g.ny - 1) * g.d];
	const gndFirst = analyzeNet(b, 'DATA', { stopAfter: 'grid' }).refs.find((r) => r.layer === L3)!.refs[0].net === 'GND';
	// s = 分到 GND 的比例
	const xs = [0, 0.25, 0.5, 0.75, 1];
	const L = xs.map((s) => analyzeNet(b, 'DATA', { window, splits: { [L3]: gndFirst ? s : 1 - s }, stopAfter: 'lact' }).metrics.lActNh!);
	const [y0, , y1, , y2] = L;
	const A = 2 * (y0 - 2 * y1 + y2);
	const B = -3 * y0 + 4 * y1 - y2;
	const p = (x: number): number => A * x * x + B * x + y0;
	const vertex = -B / (2 * A);
	const auto = analyzeNet(b, 'DATA');
	const geo = analyzeNet(b, 'DATA', { splits: {} });
	console.log(`  L_act(GND 0 / 25 / 50 / 75 / 100%) = ${L.map((v) => v.toFixed(3)).join(' / ')} nH；三点抛物线在 25% / 75% 处偏差 ${((p(0.25) / L[1] - 1) * 100).toFixed(4)}% / ${((p(0.75) / L[3] - 1) * 100).toFixed(4)}%，顶点 ${(vertex * 100).toFixed(1)}%`);
	console.log(`  自动分流：GND ${(gndShare(auto) * 100).toFixed(1)}%，ΔL ${auto.metrics.deltaLnH!.toFixed(3)} nH；按距离固定分流：GND ${(gndShare(geo) * 100).toFixed(1)}%，ΔL ${geo.metrics.deltaLnH!.toFixed(3)} nH`);
	assert.ok(Math.abs(p(0.25) / L[1] - 1) < 1e-3 && Math.abs(p(0.75) / L[3] - 1) < 1e-3, '线性系统的磁能对源是二次型，三点抛物线应精确');
	assert.ok(gndShare(geo) < 0.25, '按距离分流时 GND（远 1.07 mm）只占小头');
	assert.ok(Math.abs(gndShare(auto) - vertex) < 0.03, '自动分流应落在能量最小处（粗网格找比例，误差 <3%）');
	assert.ok(auto.metrics.lActNh! <= Math.min(...L) * 1.002, '自动分流的实际环路电感不大于任何固定比例');
	assert.ok(auto.metrics.deltaLnH! < geo.metrics.deltaLnH! * 0.6, '换层处 3V3 没有近处的去耦电容，回流应更多走 GND，ΔL 明显小于按距离分流');
});

test('内层双平面一侧被分割：回流改走另一侧，ΔL 可算，不报回流被切断', () => {
	const b = stripline('split');
	const geo = analyzeNet(b, 'DATA', { splits: {} });
	const auto = analyzeNet(b, 'DATA');
	console.log(`  按距离固定分流：GND ${(gndShare(geo) * 100).toFixed(1)}%，ΔL ${geo.metrics.deltaLnH?.toFixed(3) ?? '不可算'}，问题 ${geo.issues.map((i) => `${i.kind}/${i.severity}`).join('、')}`);
	console.log(`  自动分流：GND ${(gndShare(auto) * 100).toFixed(1)}%，ΔL ${auto.metrics.deltaLnH?.toFixed(3)} nH，问题 ${auto.issues.map((i) => `${i.kind}/${i.severity}`).join('、') || '无'}`);
	assert.ok(geo.issues.some((i) => i.kind === 'disconnected'), '固定分流时 3V3 上的那份回流过不了缝');
	assert.equal(geo.metrics.deltaLnH, undefined);
	assert.ok(gndShare(auto) > 0.99, '3V3 被分割，回流应全部走 GND');
	assert.ok(Number.isFinite(auto.metrics.deltaLnH!) && auto.metrics.deltaLnH! > 0.5, 'ΔL 可算，且反映远处 GND 的环路更大');
	assert.ok(!auto.issues.some((i) => i.kind === 'disconnected' || i.layer === L4), '不再报 3V3 上的分割与不连通');
});
