/**
 * 测试案例 4–5：参考平面不连续
 *  4. 封闭开槽横穿走线：回流不能穿槽，只能绕到槽两端
 *  5. 分割延伸到板边：回流只能从分割的另一端绕回
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SolverContext, solve } from '../src/solver.ts';
import { microstripScene, slotMask, splitToEdgeMask, MM } from './fixtures.ts';

/** 槽中心列 x≈3.15mm 上的 x 向电流按 y 分布 */
function slotColumn(sc: ReturnType<typeof microstripScene>, fx: Float64Array): { y: number; f: number }[] {
	const i = Math.round(3.15 * MM / sc.grid.d);
	const out: { y: number; f: number }[] = [];
	for (let j = 0; j < sc.grid.ny - 1; j++) out.push({ y: (j + 0.5) * sc.grid.d, f: -fx[j * sc.grid.nx + i] });
	return out;
}

test('封闭开槽：槽内无电流，高频回流集中在槽两端', () => {
	const base = microstripScene();
	const sc = microstripScene({ mask: slotMask(base.yT) });
	const ctx = new SolverContext(sc.grid);
	for (const freq of [0, Infinity]) {
		const r = solve(ctx, sc.planes, sc.paths, { freq });
		assert.ok(r.converged);
		assert.equal(r.planes[0].topo.nGroups, 1, '开槽应识别为 1 个封闭孔洞');
		const col = slotColumn(sc, r.planes[0].fxr);
		let total = 0;
		let inSlot = 0;
		let nearEnds = 0;
		for (const { y, f } of col) {
			total += f;
			const dy = Math.abs(y - sc.yT);
			if (dy < 1.5 * MM) inSlot += Math.abs(f);
			if (dy > 1.5 * MM && dy < 2.0 * MM) nearEnds += f;
		}
		console.log(`  ${freq === 0 ? 'DC' : '高频'}：截面总回流 ${total.toFixed(5)}，槽内 ${inSlot.toExponential(1)}，槽端 0.5mm 内 ${(nearEnds * 100).toFixed(1)}%`);
		assert.ok(Math.abs(total - 1) < 1e-3, '总回流守恒');
		assert.ok(inSlot < 1e-9, '槽内不应有电流');
		if (freq !== 0) assert.ok(nearEnds > 0.6, '高频回流应紧贴槽端绕行（>60% 在槽端 0.5mm 内）');
	}
});

test('分割到板边：回流只能从分割下端绕回', () => {
	const base = microstripScene();
	const sc = microstripScene({ mask: splitToEdgeMask(base.yT) });
	const ctx = new SolverContext(sc.grid);
	const r = solve(ctx, sc.planes, sc.paths, { freq: Infinity });
	assert.ok(r.converged);
	assert.equal(r.planes[0].topo.nGroups, 0, '通到板边的分割不是封闭孔洞');
	const col = slotColumn(sc, r.planes[0].fxr);
	let below = 0;
	let total = 0;
	for (const { y, f } of col) {
		total += f;
		if (y < sc.yT - 1.5 * MM) below += f;
	}
	console.log(`  截面总回流 ${total.toFixed(5)}，从分割下端绕过 ${(below * 100).toFixed(2)}%`);
	assert.ok(Math.abs(total - 1) < 1e-3);
	assert.ok(Math.abs(below - 1) < 1e-3, '全部回流应从分割下端绕过');
});
