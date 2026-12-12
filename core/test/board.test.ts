/**
 * 板级分析流水线（示例板）
 *  - CLK 跨封闭开槽 → 识别跨分割、ΔL 显著；把开槽缩短到走线外 → 问题消失、ΔL 归零附近
 *  - DATA 换层且参考面 GND↔3V3 → 第一个换层过孔报"缺回流转移"；补去耦电容后 ΔL 下降
 *  - MOSI 贴铺铜边缘 → 报"贴边"；GOOD 对照走线 → 无高危问题，ΔL ≈ 0
 *  - 完全分割、无回流通道、网格收敛、计算区域不截断开槽、窄缝不被网格抹掉、窄槽跨分割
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
	// 计入过孔竖直段与电容 ESL 后，1.6 mm 外的电容能把附加电感降 15–20%（只算水平电流时会高估到 20% 以上）
	assert.ok(fixed.metrics.deltaLnH! < bad.metrics.deltaLnH! * 0.85, '补电容后 ΔL 应下降 >15%');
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

/** 把 L2 GND 在 x = 20 + shift 处一分为二（缝宽 gap，贯穿上下板边） */
function splitBoard(gap: number, shift = 0): ReturnType<typeof demoBoard> {
	const b = demoBoard();
	const gnd = b.areas.find((a) => a.net === 'GND')!;
	const antipads = gnd.regions[0].holes.slice(1);
	const centerX = (ring: number[]): number => ring.filter((_, i) => i % 2 === 0).reduce((s, v) => s + v, 0) / (ring.length / 2);
	const half = (x0: number, x1: number) => ({ outer: [x0, 0.5, x1, 0.5, x1, 29.5, x0, 29.5], holes: antipads.filter((h) => centerX(h) > x0 && centerX(h) < x1) });
	const xm = 20 + shift;
	gnd.regions = [half(0.5, xm - gap / 2), half(xm + gap / 2, 39.5)];
	return b;
}

/** 把 CLK 下方的开槽换成给定矩形 */
function slotBoard(x0: number, y0: number, x1: number, y1: number): ReturnType<typeof demoBoard> {
	const b = demoBoard();
	b.areas.find((a) => a.net === 'GND')!.regions[0].holes[0] = [x0, y0, x1, y0, x1, y1, x0, y1];
	return b;
}

test('参考平面被完全分割：回流不连通时不给 ΔL 数值', () => {
	// CLK 的源端与受端落在两块互不相连的铜皮上
	const r = analyzeNet(splitBoard(0.5), 'CLK');
	console.log(`  完全分割：${fmt(r)}；警告：${r.warnings.join('；')}`);
	assert.ok(r.issues.some((i) => i.kind === 'disconnected' && i.severity === 'high'), '应报回流不连通');
	assert.equal(r.metrics.deltaLnH, undefined, '回流不连通时 ΔL 不可比，不应给出数值（真机上曾出现负值）');
	assert.equal(r.metrics.loopAreaMm2, undefined, '回流通路不完整时环路面积也不可比');
	assert.ok(r.warnings.some((w) => w.includes('不可比')), '应提示 ΔL 不可比');
});

test('换层处完全没有回流通道：不当成理想的原位转移，ΔL 不给数值', () => {
	// 删掉板上全部 GND–3V3 去耦电容
	const b = demoBoard();
	const caps = new Set(b.components.filter((c) => c.designator.startsWith('C')).flatMap((c) => c.padIds));
	b.pads = b.pads.filter((p) => !caps.has(p.id));
	b.components = b.components.filter((c) => !c.designator.startsWith('C'));
	const r = analyzeNet(b, 'DATA');
	console.log(`  无电容：${fmt(r)}；警告：${r.warnings.filter((w) => !w.startsWith('网格')).join('；')}`);
	assert.equal(r.metrics.noReturnPath, true);
	assert.equal(r.metrics.deltaLnH, undefined, '没有转移通路时附加电感视为无穷大，不能给出（以前会退化成理想值 ≈0）');
	assert.equal(r.metrics.loopAreaMm2, undefined, '环路面积同样按原位转移算，偏小，不给');
	assert.ok(r.issues.some((i) => i.kind === 'no-return-via' && i.severity === 'high'));
});

test('网格收敛：附加电感不随网格加密漂移', () => {
	const a = analyzeNet(demoBoard(), 'DATA', { maxNodes: 96 }).metrics.deltaLnH!;
	const b = analyzeNet(demoBoard(), 'DATA', { maxNodes: 192 }).metrics.deltaLnH!;
	console.log(`  DATA：96 节点 ${a.toFixed(3)} nH，192 节点 ${b.toFixed(3)} nH，相差 ${(Math.abs(a / b - 1) * 100).toFixed(1)}%`);
	assert.ok(Math.abs(a / b - 1) < 0.05, '96 与 192 节点的 ΔL 应相差 <5%（电容本体曾用零宽细丝，自感 ∝ ln(1/d)，不收敛）');
});

test('计算区域不截断开槽：与整板计算相差 <5%，与哪一端是驱动端无关', () => {
	// 开槽 y∈[6,21]，走线在 y=18。以前计算区域只到 y≈14，把开槽截成"通到边界的缺口"，回流只能从上端绕，ΔL 偏大 33%
	const a = analyzeNet(demoBoard(), 'CLK');
	const g = a.grid;
	// 整板区域：网格间距相同、原点平移整数格，只差在区域大小
	const wx0 = g.x0 - Math.ceil((g.x0 + 0.5) / g.d) * g.d;
	const wy0 = g.y0 - Math.ceil((g.y0 + 0.5) / g.d) * g.d;
	const n = Math.ceil((40.5 - wx0) / g.d) + 1;
	const full = analyzeNet(demoBoard(), 'CLK', { window: [wx0, wy0, wx0 + (n - 1) * g.d, 30.5], maxNodes: n, cellsPerH: 1000 });
	const u2 = demoBoard().pads.find((p) => p.net === 'CLK' && p.designator === 'U2')!;
	const swapped = analyzeNet(demoBoard(), 'CLK', { driverPadId: u2.id });
	const dl = a.metrics.deltaLnH!;
	console.log(`  默认区域 y∈[${g.y0.toFixed(1)}, ${(g.y0 + (g.ny - 1) * g.d).toFixed(1)}] ΔL ${dl.toFixed(3)} nH；整板 ${full.grid.nx}×${full.grid.ny} ΔL ${full.metrics.deltaLnH!.toFixed(3)} nH，相差 ${((dl / full.metrics.deltaLnH! - 1) * 100).toFixed(1)}%；U2 作驱动端 ΔL ${swapped.metrics.deltaLnH!.toFixed(3)} nH`);
	assert.ok(Math.abs(full.grid.d / g.d - 1) < 1e-6);
	assert.ok(g.y0 < 6, '计算区域应包住整条开槽');
	assert.ok(Math.abs(dl / full.metrics.deltaLnH! - 1) < 0.05, '默认区域与整板相差应 <5%');
	assert.ok(Math.abs(swapped.metrics.deltaLnH! / dl - 1) < 0.005, '换驱动端 ΔL 应不变');
});

test('窄缝不被网格抹掉：0.3 mm 的分割缝在粗网格、任意对齐下都判为不连通', () => {
	// 以前按单元中心光栅化，缝比网格窄时一半情况下两侧铜皮被"焊"在一起，ΔL = 0、判优秀
	const rows: string[] = [];
	for (const n of [48, 96]) {
		for (const shift of [0, 0.07, 0.15, 0.23]) {
			const r = analyzeNet(splitBoard(0.3, shift), 'CLK', { maxNodes: n });
			rows.push(`${r.grid.d.toFixed(2)}mm/+${shift}:${r.issues.some((i) => i.kind === 'disconnected') ? '不连通' : `ΔL=${r.metrics.deltaLnH?.toFixed(2)}`}`);
			assert.ok(r.issues.some((i) => i.kind === 'disconnected' && i.severity === 'high'), `网格 ${r.grid.d.toFixed(2)} mm、缝偏移 ${shift} mm 时应判不连通`);
			assert.equal(r.metrics.deltaLnH, undefined);
		}
	}
	console.log(`  ${rows.join('  ')}`);
});

test('窄槽：比网格还窄的 0.2 mm 开槽也算跨分割，严重度按回流绕行距离', () => {
	for (const n of [64, 128]) {
		const r = analyzeNet(slotBoard(19.9, 6, 20.1, 21), 'CLK', { maxNodes: n });
		const c = r.issues.find((i) => i.kind === 'split-crossing');
		console.log(`  0.2 mm 槽，网格 ${r.grid.d.toFixed(3)} mm：跨越 ${c?.lengthMm?.toFixed(3)} mm，绕行 ${c?.detourMm?.toFixed(2)} mm，${c?.severity}；ΔL ${r.metrics.deltaLnH?.toFixed(3)} nH`);
		assert.ok(c, '应报跨分割');
		assert.ok(Math.abs(c.lengthMm! - 0.2) < 0.01, '跨越长度按真实缝宽');
		assert.ok(Math.abs(c.detourMm! - 6) < 0.3, '走线离槽上端 3 mm，回流来回绕行约 6 mm');
		assert.equal(c.severity, 'high');
		assert.ok(r.metrics.deltaLnH! > 0.5, '窄槽同样迫使回流绕行');
	}
	// 走线正下方 1 mm 见方的小孔：回流就近绕过，只算轻微
	const small = analyzeNet(slotBoard(19.5, 17.5, 20.5, 18.5), 'CLK');
	const c = small.issues.find((i) => i.kind === 'split-crossing');
	console.log(`  1 mm 小孔：绕行 ${c?.detourMm?.toFixed(2)} mm，${c?.severity}；ΔL ${small.metrics.deltaLnH?.toFixed(3)} nH`);
	assert.ok(c && c.severity === 'low', '小孔应为轻微');
	assert.ok(Math.abs(c.detourMm! - 1) < 0.05);
});

test('环路面积：与原点无关，随网格稳定，对照走线 ≈ 走线长 × 介质厚', () => {
	// 以前竖直段落在精确位置、平面电流从吸附后的单元中心注入，系统不闭合，原点移 20 mm 面积能从 4.75 变到 7.65 mm²；
	// 走线又按精确位置计，而回流跟着网格离散后的走线走，错开半格 × 26 mm 长，面积随网格在 4.8–8.5 mm² 间跳
	for (const net of ['GOOD', 'DATA']) {
		const areas = [96, 128, 256].map((n) => analyzeNet(demoBoard(), net, { maxNodes: n, computeDeltaL: false }).metrics.loopAreaMm2!);
		const moved = [[0, 0], [20, 0], [-20, 20], [100, 100]].map(([dx, dy]) => analyzeNet(demoBoard(), net, { computeDeltaL: false, momentOrigin: [20 + dx, 15 + dy] }).metrics.loopAreaMm2!);
		const spread = (Math.max(...areas) - Math.min(...areas)) / Math.min(...areas);
		console.log(`  ${net}：96/128/256 节点 ${areas.map((a) => a.toFixed(2)).join(' / ')} mm²（差 ${(spread * 100).toFixed(1)}%）；原点平移后 ${moved.map((a) => a.toFixed(3)).join(' / ')}`);
		assert.ok(spread < 0.05, '三种网格下相差应 <5%');
		for (const a of moved) assert.ok(Math.abs(a / moved[0] - 1) < 1e-6, '与原点无关');
	}
	const good = analyzeNet(demoBoard(), 'GOOD');
	const st = demoBoard().stackup.copper;
	const h = Math.abs(st[0].z - st[1].z);
	assert.ok(Math.abs(good.metrics.loopAreaMm2! / (26 * h) - 1) < 0.1, `GOOD 应 ≈ 26 mm × ${h.toFixed(3)} mm`);
});
