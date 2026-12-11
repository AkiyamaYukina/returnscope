/**
 * 测试案例 1–3：与解析解对照（立项验证项 ①）
 *  1. 微带线：高频回流分布 vs 镜像电流解 J(x) = I/(πh)·1/(1+(x/h)²)
 *  2. 频率扫描：回流从"最小电阻"（DC 铺满整板）过渡到"最小电感"（贴在走线下方）
 *  3. 带状线：两参考平面各分一半，分布 vs J(x) = (I/2b)/cosh(πx/b)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SolverContext, solve } from '../src/solver.ts';
import { cellAt, makeGrid } from '../src/grid.ts';
import { microstripScene, profileX, imageDensityCellAvg, MM } from './fixtures.ts';

const h = 0.2 * MM;

function fractionNear(prof: Float64Array, profI: Float64Array | null, yT: number, d: number, w: number): number {
	let s = 0;
	for (let j = 0; j < prof.length; j++) {
		if (Math.abs((j + 0.5) * d - yT) < w) s += profI ? Math.hypot(prof[j], profI[j]) : Math.abs(prof[j]);
	}
	return s;
}

test('微带线高频回流：守恒、峰值、分布与镜像电流解析解一致', () => {
	const sc = microstripScene({ h });
	const ctx = new SolverContext(sc.grid);
	const r = solve(ctx, sc.planes, sc.paths, { freq: Infinity });
	assert.ok(r.converged, '求解应收敛');
	const d = sc.grid.d;
	const prof = profileX(sc.grid, r.planes[0].fxr, sc.iMid);
	let total = 0;
	let maxDev = 0;
	let peakNum = 0;
	const peakAna = imageDensityCellAvg(sc.yT, sc.yT, h, d);
	for (let j = 0; j < prof.length; j++) {
		const y = (j + 0.5) * d;
		const k = -prof[j] / d;
		total += -prof[j];
		peakNum = Math.max(peakNum, k);
		maxDev = Math.max(maxDev, Math.abs(k - imageDensityCellAvg(y, sc.yT, h, d)) / peakAna);
	}
	const frac = fractionNear(prof, null, sc.yT, d, 3 * h);
	const fracAna = (2 / Math.PI) * Math.atan(3);
	console.log(`  总回流 ${total.toFixed(6)} A；峰值 数值/解析 ${(peakNum / peakAna).toFixed(4)}；分布最大偏差 ${(maxDev * 100).toFixed(2)}%；±3h 占比 ${(frac * 100).toFixed(1)}%（解析 ${(fracAna * 100).toFixed(1)}%）；${r.iterations} 次迭代 ${r.timings.total.toFixed(0)} ms`);
	assert.ok(Math.abs(total - 1) < 1e-3, `总量守恒误差应 <0.1%，实际 ${total}`);
	assert.ok(Math.abs(peakNum / peakAna - 1) < 0.03, '峰值偏差应 <3%');
	assert.ok(maxDev < 0.1, `分布偏差应 <10%，实际 ${(maxDev * 100).toFixed(2)}%`);
	assert.ok(Math.abs(frac - fracAna) < 0.02, '±3h 内回流占比应与解析解相差 <2 个百分点');
});

test('频率扫描：DC 铺开、频率升高后收拢到走线下方', () => {
	const sc = microstripScene({ h });
	const ctx = new SolverContext(sc.grid);
	const d = sc.grid.d;
	const at = (freq: number): number => {
		const r = solve(ctx, sc.planes, sc.paths, { freq });
		assert.ok(r.converged, `${freq} Hz 应收敛`);
		const p = r.planes[0];
		return fractionNear(profileX(sc.grid, p.fxr, sc.iMid), profileX(sc.grid, p.fxi, sc.iMid), sc.yT, d, 3 * h);
	};
	const fDc = at(0);
	const f1k = at(1e3);
	const f100k = at(1e5);
	const f1M = at(1e6);
	const fHf = at(Infinity);
	console.log(`  ±3h 内回流占比：DC ${(fDc * 100).toFixed(1)}% → 1k ${(f1k * 100).toFixed(1)}% → 100k ${(f100k * 100).toFixed(1)}% → 1M ${(f1M * 100).toFixed(1)}% → ∞ ${(fHf * 100).toFixed(1)}%`);
	assert.ok(fDc < 0.35, 'DC 回流应铺开（±3h 内 <35%）');
	assert.ok(Math.abs(f1k - fDc) < 0.03, '1 kHz 应接近 DC');
	assert.ok(f100k > f1k + 0.05 && f1M > f100k + 0.1, '占比应随频率单调升高');
	assert.ok(Math.abs(f1M - fHf) < 0.03, '1 MHz 应接近纯电感极限');
});

test('带状线：两参考平面各承担一半回流，分布符合 sech 解析解', () => {
	const b = 0.4 * MM; // 两平面间距，走线居中
	const d = 0.05 * MM;
	const size = 6.35 * MM;
	const grid = makeGrid(0, 0, size, size, d);
	const C = grid.nx - 1;
	const copper = new Uint8Array(C * (grid.ny - 1)).fill(1);
	const yT = size / 2 + 0.0135 * MM;
	const xa = 1.0125 * MM;
	const xb = size - 1.0125 * MM;
	const src = (frac: number) => [
		{ cell: cellAt(grid, xb, yT), current: frac },
		{ cell: cellAt(grid, xa, yT), current: -frac },
	];
	const ctx = new SolverContext(grid);
	const r = solve(
		ctx,
		[
			{ z: b / 2, copper, sources: src(0.5), thickness: 17.5e-6, label: 'L2' },
			{ z: -b / 2, copper, sources: src(0.5), thickness: 17.5e-6, label: 'L3' },
		],
		[{ z: 0, current: 1, points: [xa, yT, xb, yT] }],
		{ freq: Infinity },
	);
	assert.ok(r.converged);
	const iMid = Math.round(size / 2 / d);
	let maxDev = 0;
	const peak = 1 / (2 * b);
	const totals: number[] = [];
	for (const pl of r.planes) {
		const prof = profileX(grid, pl.fxr, iMid);
		let t = 0;
		for (let j = 0; j < prof.length; j++) {
			const y = (j + 0.5) * d;
			t += -prof[j];
			// 单元平均：∫ (1/2b)/cosh(πx/b) dx = (1/2π)·atan(sinh(πx/b))
			const ana = ((Math.atan(Math.sinh((Math.PI * (y + d / 2 - yT)) / b)) - Math.atan(Math.sinh((Math.PI * (y - d / 2 - yT)) / b))) / (2 * Math.PI)) / d;
			maxDev = Math.max(maxDev, Math.abs(-prof[j] / d - ana) / peak);
		}
		totals.push(t);
	}
	console.log(`  上/下平面回流 ${totals.map((t) => t.toFixed(4)).join(' / ')} A；分布最大偏差 ${(maxDev * 100).toFixed(2)}%；${r.iterations} 次迭代 ${r.timings.total.toFixed(0)} ms`);
	for (const t of totals) assert.ok(Math.abs(t - 0.5) < 1e-3);
	assert.ok(maxDev < 0.1, `带状线分布偏差应 <10%，实际 ${(maxDev * 100).toFixed(2)}%`);
});
