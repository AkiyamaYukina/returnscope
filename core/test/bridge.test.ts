/**
 * 分割开的电源岛与跨接电容：L3 在 x = 20 处分成左 3V3、右 1V8 两块（缝宽 0.5 mm），
 * DATA 的 L4 段（以 L3 为参考）从缝上横穿；C1 改为右边 1V8 的去耦电容。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeNet } from '../src/analyze.ts';
import { optimizeNet, type Fix, type FixCap } from '../src/optimize.ts';
import { demoBoard, L3, L4 } from '../src/demo.ts';
import { circleRing, roundRectRing } from '../src/geom.ts';
import type { BoardModel } from '../src/board.ts';

/** bridgeY：在底层 (20, bridgeY) 放一颗跨缝的 3V3–1V8 电容 C9（两脚 x = 19.5 / 20.5）；不给就不放 */
function splitPower(bridgeY?: number): BoardModel {
	const b = demoBoard();
	b.stackup.copper.find((c) => c.id === L3)!.name = 'L3 电源';
	const c1 = b.components.find((c) => c.designator === 'C1')!;
	for (const id of c1.padIds) {
		const p = b.pads.find((x) => x.id === id)!;
		if (p.net === '3V3') p.net = '1V8';
	}
	for (const v of b.vias) if (v.net === '3V3' && Math.abs(v.x - 29.8) < 1e-6 && Math.abs(v.y - 10.2) < 1e-6) v.net = '1V8';
	if (bridgeY !== undefined) {
		b.components.push({ id: 'cmp-c9', designator: 'C9', layer: L4, x: 20, y: bridgeY, padIds: ['pad-c9a', 'pad-c9b'] });
		for (const [k, net, x] of [[1, '3V3', 19.5], [2, '1V8', 20.5]] as const) {
			b.pads.push({ id: k === 1 ? 'pad-c9a' : 'pad-c9b', net, layer: L4, x, y: bridgeY, shape: roundRectRing(x, bridgeY, 0.5, 0.5, 0.05, 0, { maxSeg: 0.1 }), componentId: 'cmp-c9', designator: 'C9', number: String(k) });
		}
	}
	const anti = (own: string, x0: number, x1: number) => b.vias.filter((v) => v.net !== own && v.x > x0 && v.x < x1).map((v) => circleRing(v.x, v.y, v.diameter / 2 + 0.25, { maxSeg: 0.1 }));
	b.areas.find((a) => a.net === '3V3')!.regions = [{ outer: [0.5, 0.5, 19.75, 0.5, 19.75, 29.5, 0.5, 29.5], holes: anti('3V3', 0.5, 19.75) }];
	b.areas.push({ id: 'pour-1v8', net: '1V8', layer: L3, regions: [{ outer: [20.25, 0.5, 39.5, 0.5, 39.5, 29.5, 20.25, 29.5], holes: anti('1V8', 20.25, 39.5) }], kind: 'pour' });
	return b;
}

const split = (a: ReturnType<typeof analyzeNet>) => a.issues.find((i) => i.kind === 'split-crossing')!;

test('跨接电容：分割开的电源岛之间的回流通路，离跨缝越远附加电感越大', () => {
	const none = analyzeNet(splitPower(), 'DATA');
	const near = analyzeNet(splitPower(13.5), 'DATA');
	const far = analyzeNet(splitPower(16), 'DATA');
	for (const [name, a] of [['没有跨接电容', none], ['C9 离跨缝 1.5 mm', near], ['C9 离跨缝 4 mm', far]] as const) {
		console.log(`  ${name}：ΔL ${a.metrics.deltaLnH?.toFixed(3) ?? '不可算'} nH；${split(a).severity}，${split(a).message}`);
	}
	assert.ok(none.issues.some((i) => i.kind === 'disconnected'), '没有跨接电容时 L3 上的回流过不了缝');
	assert.equal(none.metrics.deltaLnH, undefined);
	assert.deepEqual(split(none).nets, ['3V3', '1V8'], '跨分割要带上缝两侧的网络');
	assert.equal(split(none).severity, 'high');
	assert.ok(!near.issues.some((i) => i.kind === 'disconnected'), '经 C9 接通');
	assert.equal(split(near).severity, 'low', '跨缝处 1.5 mm 内有跨接电容，降为轻微');
	assert.match(split(near).message, /跨接电容 C9/);
	assert.ok(Number.isFinite(near.metrics.deltaLnH!) && Number.isFinite(far.metrics.deltaLnH!));
	assert.ok(far.metrics.deltaLnH! > near.metrics.deltaLnH! + 0.5, '跨接电容离得远，回流要多绕，ΔL 明显更大');
	assert.equal(split(far).severity, 'high', '4 mm 外的跨接电容不算就近');
});

test('修复建议：跨分割处补跨缝电容，接通后再补换层处的去耦电容', () => {
	const r = optimizeNet(splitPower(), 'DATA');
	for (const f of r.fixes) console.log(`  ${f.at.kind}：${f.kind === 'cap' ? `电容（${(f as FixCap).pads.map((p) => `${p.net} (${p.x.toFixed(2)}, ${p.y.toFixed(2)})`).join(' – ')}，${(f as FixCap).layer === L4 ? '底层' : '顶层'}）` : '过孔'}，离问题处 ${f.distanceMm.toFixed(2)} mm，ΔL ${Number.isFinite(f.deltaLBefore) ? f.deltaLBefore.toFixed(3) : '不可算'} → ${f.deltaLAfter.toFixed(3)} nH`);
	const bridge = r.fixes.find((f) => f.at.kind === 'split-crossing') as (Fix & FixCap) | undefined;
	assert.ok(bridge, '应在跨缝处补电容');
	assert.equal(bridge.kind, 'cap');
	const p3 = bridge.pads.find((p) => p.net === '3V3')!;
	const p18 = bridge.pads.find((p) => p.net === '1V8')!;
	assert.ok(p3.x < 19.75 && p18.x > 20.25, '两脚分别落在缝两侧、各自网络的铜皮上方');
	assert.ok(bridge.distanceMm <= 1.5, '紧挨跨缝处');
	assert.equal(bridge.layer, L4, '贴在离 L3 更近的底层');
	assert.ok(!Number.isFinite(bridge.deltaLBefore) && Number.isFinite(bridge.deltaLAfter), '从回流不通到可算');
	assert.ok(r.fixes.some((f) => f.at.kind === 'no-return-via'), '接通之后，换层处缺去耦电容的问题也能修');
	assert.ok(r.after! < analyzeNet(splitPower(13.5), 'DATA').metrics.deltaLnH!, '比手工放在 1.5 mm 外的跨接电容还好');
});
