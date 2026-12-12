/**
 * 真实工程里常见、示例板里没有的走线结构：连通判断与参考平面查找的边角情况
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeNet } from '../src/analyze.ts';
import { demoBoard, L1, L2, L3, L4 } from '../src/demo.ts';
import type { BoardModel } from '../src/board.ts';

const sq = (x: number, y: number, h: number): number[] => [x - h, y - h, x + h, y - h, x + h, y + h, x - h, y + h];

/** 给 GOOD 加一个负载焊盘 R9.1（0.6 mm 见方），返回板子 */
function withLoad(x: number, y: number): BoardModel {
	const b = demoBoard();
	b.components.push({ id: 'cmp-r9', designator: 'R9', layer: L1, x, y, padIds: ['pad-r9'] });
	b.pads.push({ id: 'pad-r9', net: 'GOOD', layer: L1, x, y, shape: sq(x, y, 0.3), componentId: 'cmp-r9', designator: 'R9', number: '1' });
	return b;
}
const unrouted = (b: BoardModel, net: string): string[] => analyzeNet(b, net).issues.filter((i) => i.kind === 'unrouted').map((i) => i.message);

test('连通：T 形接头、过孔焊环压在焊盘边上、走线从焊盘上穿过，都算连上', () => {
	// 从 GOOD 走线中段接出一条支线到 R9（支线端点落在主线中间，不在主线端点上）
	const tee = withLoad(20, 27.5);
	tee.tracks.push({ id: 'trk-tee', net: 'GOOD', layer: L1, x1: 20, y1: 24, x2: 20, y2: 27.5, width: 0.25 });
	// 支线只到过孔，过孔焊环（半径 0.3）压到 R9 焊盘边上 0.05 mm，过孔中心不在焊盘里
	const ring = withLoad(20, 27.5);
	ring.tracks.push({ id: 'trk-ring', net: 'GOOD', layer: L1, x1: 20, y1: 24, x2: 20, y2: 26.95, width: 0.25 });
	ring.vias.push({ id: 'via-ring', net: 'GOOD', x: 20, y: 26.95, diameter: 0.6, drill: 0.3 });
	// R9 焊盘就在 GOOD 主线上，主线从它上面穿过去
	const thru = withLoad(25, 24);
	// 线头离过孔中心 0.4 mm：比过孔半径远，但线宽一半加上去就压在焊环上
	const near = demoBoard();
	const d = near.tracks.find((t) => t.net === 'DATA' && t.layer === L1 && t.x2 === 12)!;
	d.x2 = 11.6;
	const rows = [['T 形接头', tee, 'GOOD'], ['过孔焊环压焊盘', ring, 'GOOD'], ['走线穿过焊盘', thru, 'GOOD'], ['线头压过孔焊环', near, 'DATA']] as const;
	for (const [name, b, net] of rows) {
		const u = unrouted(b, net);
		console.log(`  ${name}：${u.length ? u.join('；') : '连通'}`);
		assert.deepEqual(u, [], `${name} 不应报没布通`);
	}
	// 拆开的走线沿用原 id，问题定位回编辑器仍是原来那条
	const a = analyzeNet(thru, 'GOOD');
	assert.equal(a.traces.filter((t) => t.id === thru.tracks.find((x) => x.net === 'GOOD')!.id).length, 2, '主线在 R9 处拆成两段');
});

test('参考平面：没参考的线头按长度定严重程度；稀疏信号层隔着找下一层平面', () => {
	// STUB：0.3 mm 焊盘出来 0.45 mm 就打 0.3 mm 过孔到 L4（焊盘和焊环不重叠），走一段再打孔回 L1；L1 两个线头下方的 L2 GND 挖空
	const b = demoBoard();
	const add = (des: string, x: number, net: string): void => {
		b.components.push({ id: `cmp-${des}`, designator: des, layer: L1, x, y: 27, padIds: [`pad-${des}`] });
		b.pads.push({ id: `pad-${des}`, net, layer: L1, x, y: 27, shape: sq(x, 27, 0.15), componentId: `cmp-${des}`, designator: des, number: '1' });
	};
	add('U3', 15, 'STUB');
	add('U4', 25.45, 'STUB');
	b.tracks.push(
		{ id: 'stub-a', net: 'STUB', layer: L1, x1: 15, y1: 27, x2: 15.45, y2: 27, width: 0.15 },
		{ id: 'stub-b', net: 'STUB', layer: L4, x1: 15.45, y1: 27, x2: 25, y2: 27, width: 0.15 },
		{ id: 'stub-c', net: 'STUB', layer: L1, x1: 25, y1: 27, x2: 25.45, y2: 27, width: 0.15 },
	);
	b.vias.push({ id: 'stub-v1', net: 'STUB', x: 15.45, y: 27, diameter: 0.3, drill: 0.15 }, { id: 'stub-v2', net: 'STUB', x: 25, y: 27, diameter: 0.3, drill: 0.15 });
	const gnd = b.areas.find((a) => a.net === 'GND')!.regions[0];
	gnd.holes.push(sq(15.2, 27, 0.9), sq(25.2, 27, 0.9));
	const r = analyzeNet(b, 'STUB');
	const nr = r.issues.find((i) => i.kind === 'no-reference')!;
	console.log(`  焊盘出线无参考：${nr.severity}，${nr.message}`);
	assert.equal(nr.severity, 'low', '1 mm 以内的焊盘出线不算严重问题');
	assert.ok(Math.abs(nr.lengthMm! - 0.9) < 1e-6);

	// L3 换成稀疏的信号层（只在角上留一小块 3V3），L4 上的 DATA 隔着 L3 以 L2 GND 为参考
	const s = demoBoard();
	s.areas.find((a) => a.net === '3V3')!.regions = [{ outer: [30, 20, 39.5, 20, 39.5, 29.5, 30, 29.5], holes: [] }];
	const data = analyzeNet(s, 'DATA');
	const l4 = data.refs.find((x) => x.layer === L4)!;
	console.log(`  L3 稀疏时 L4 的参考：${l4.refs.map((x) => `${x.name}（${x.net}）`).join(' + ') || '无'}，ΔL ${data.metrics.deltaLnH?.toFixed(3)} nH`);
	assert.deepEqual(l4.refs.map((x) => x.layerId), [L2]);
	assert.ok(!data.issues.some((i) => i.kind === 'no-reference'));
	// 对照：L2 是大面积铺铜的平面层，CLK 下方的开槽照常报跨分割，不会隔着 L2 去找 L3
	const clk = analyzeNet(demoBoard(), 'CLK');
	assert.deepEqual(clk.refs.find((x) => x.layer === L1)!.refs.map((x) => x.layerId), [L2]);
	assert.ok(clk.issues.some((i) => i.kind === 'split-crossing' && i.severity === 'high'));
	void L3;
});

test('同层多网络铺铜：电容焊盘落在隔壁网络的铜皮上时，回流注入点仍吸附到自己网络的铜皮', () => {
	// L3 上在去耦电容 C1 旁边挖出一块 1V8 铺铜：C1 的 3V3 焊盘 (29.8, 11) 落进 1V8 铜皮，离 3V3 铺铜边缘 0.2 mm
	const b = demoBoard();
	const pwr = b.areas.find((a) => a.net === '3V3')!;
	pwr.regions[0].holes.push([29.6, 9, 32, 9, 32, 13, 29.6, 13]);
	const via3v3 = b.vias.find((v) => v.net === '3V3' && Math.abs(v.x - 29.8) < 1e-6)!;
	const anti: number[] = [];
	for (let k = 0; k < 24; k++) anti.push(via3v3.x + 0.55 * Math.cos((k * Math.PI) / 12), via3v3.y + 0.55 * Math.sin((k * Math.PI) / 12));
	b.areas.push({ id: 'pour-1v8', net: '1V8', layer: L3, regions: [{ outer: [29.75, 9.15, 31.85, 9.15, 31.85, 12.85, 29.75, 12.85], holes: [anti] }], kind: 'pour' });
	const base = analyzeNet(demoBoard(), 'DATA').metrics.deltaLnH!;
	const r = analyzeNet(b, 'DATA');
	console.log(`  C1 的 3V3 焊盘压在 1V8 铜皮上：ΔL ${r.metrics.deltaLnH?.toFixed(3) ?? '不可算'} nH（原板 ${base.toFixed(3)}），问题 ${r.issues.filter((i) => i.severity === 'high').map((i) => i.kind).join('、')}`);
	assert.ok(!r.issues.some((i) => i.kind === 'disconnected'), '不应把 3V3 的回流注入到 1V8 铜皮上而误报不连通');
	assert.ok(Math.abs(r.metrics.deltaLnH! / base - 1) < 0.15, 'ΔL 与原板相近');
});

