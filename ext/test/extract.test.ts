/**
 * 测试案例：宿主数据提取（模拟 eda 对象，接口形状取自官方类型包 @jlceda/pro-api-types）
 * 板模型 → 模拟宿主（mil、getState_*、多边形源数组、板框拆成独立线段）→ extractBoard → 应与原板等价
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { demoBoard } from '../../core/src/demo.ts';
import { analyzeNet, listSignalNets } from '../../core/src/analyze.ts';
import { makeMockEda } from '../src/panel/mock-eda.ts';
import { extractBoard, readSelection, locate } from '../src/panel/extract.ts';

test('提取层：模拟宿主往返后几何、叠层与分析结果一致', async () => {
	const src = demoBoard();
	const host = makeMockEda(src);
	(globalThis as unknown as { eda: unknown }).eda = host.eda;
	const { board, warnings } = await extractBoard();
	console.log(`  走线 ${board.tracks.length}/${src.tracks.length}，过孔 ${board.vias.length}/${src.vias.length}，焊盘 ${board.pads.length}/${src.pads.length}，铜皮 ${board.areas.length}/${src.areas.length}，板框 ${board.outline.length}；警告：${warnings.join('；') || '无'}`);
	assert.equal(board.tracks.length, src.tracks.length);
	assert.equal(board.vias.length, src.vias.length);
	assert.equal(board.pads.length, src.pads.length);
	assert.equal(board.components.length, src.components.length);
	assert.equal(board.areas.length, src.areas.length);
	assert.equal(board.outline.length, 1, '4 条独立线段应串成 1 个闭合板框');
	assert.equal(warnings.length, 0);
	// 叠层：mil → mm 换算后层高一致
	assert.equal(board.stackup.source, 'eda');
	board.stackup.copper.forEach((c, i) => {
		assert.equal(c.id, src.stackup.copper[i].id);
		assert.ok(Math.abs(c.z - src.stackup.copper[i].z) < 1e-9, `${c.name} 层高应一致`);
	});
	assert.deepEqual(listSignalNets(board), listSignalNets(src));
	// 同一网络的分析指标应一致
	for (const net of ['CLK', 'DATA']) {
		const a = analyzeNet(src, net);
		const b = analyzeNet(board, net);
		console.log(`  ${net}：ΔL 原板 ${a.metrics.deltaLnH!.toFixed(4)} / 提取 ${b.metrics.deltaLnH!.toFixed(4)} nH；问题 ${a.issues.map((i) => i.kind).join(',')} / ${b.issues.map((i) => i.kind).join(',')}`);
		assert.ok(Math.abs(a.metrics.deltaLnH! - b.metrics.deltaLnH!) < 0.02, `${net} 的 ΔL 应一致`);
		assert.deepEqual(b.issues.map((i) => i.kind), a.issues.map((i) => i.kind));
	}
});

test('选中读取与画布定位', async () => {
	const host = makeMockEda(demoBoard());
	(globalThis as unknown as { eda: unknown }).eda = host.eda;
	assert.deepEqual(await readSelection(), { net: undefined, trackIds: [] });
	host.select('DATA');
	const sel = await readSelection();
	assert.equal(sel.net, 'DATA');
	assert.equal(sel.trackIds.length, 3);
	await locate(20, 18, 3, 'trk1');
	const [l, r, t, b] = host.navigations[0];
	assert.ok(Math.abs((l + r) / 2 - 20 / 0.0254) < 1e-6 && Math.abs((t + b) / 2 - 18 / 0.0254) < 1e-6, '定位中心应换算为 mil');
	assert.ok(t > b && r > l);
});
