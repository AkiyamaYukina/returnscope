/** 性能边界：网格规模—耗时—精度（node core/test/perf.ts） */
import { SolverContext, solve } from '../src/solver.ts';
import { microstripScene, profileX, imageDensityCellAvg, MM } from './fixtures.ts';

const h = 0.2 * MM;
const size = 6.35 * MM;
console.log('| 节点数 | 网格 d (mm) | d/h | 核构建 (ms) | 直流 (ms) | 高频求解 (ms) | 迭代 | 100 kHz 求解 (ms) | 峰值偏差 | 分布最大偏差 |');
console.log('|---|---|---|---|---|---|---|---|---|---|');
for (const n of [32, 48, 64, 96, 128, 192, 256]) {
	const d = size / (n - 1);
	const sc = microstripScene({ h, d, size });
	const t0 = performance.now();
	const ctx = new SolverContext(sc.grid);
	ctx.kernel(0);
	ctx.kernel(h);
	const tk = performance.now() - t0;
	const r = solve(ctx, sc.planes, sc.paths, { freq: Infinity });
	const r2 = solve(ctx, sc.planes, sc.paths, { freq: 1e5 });
	const prof = profileX(sc.grid, r.planes[0].fxr, Math.round(size / 2 / d));
	const peakAna = imageDensityCellAvg(sc.yT, sc.yT, h, d);
	let peak = 0;
	let dev = 0;
	for (let j = 0; j < prof.length; j++) {
		const k = -prof[j] / d;
		peak = Math.max(peak, k);
		dev = Math.max(dev, Math.abs(k - imageDensityCellAvg((j + 0.5) * d, sc.yT, h, d)) / peakAna);
	}
	console.log(`| ${sc.grid.nx}×${sc.grid.ny} | ${(d * 1e3).toFixed(3)} | ${(d / h).toFixed(2)} | ${tk.toFixed(0)} | ${r.timings.dc.toFixed(0)} | ${r.timings.mqs.toFixed(0)} | ${r.iterations} | ${r2.timings.mqs.toFixed(0)} | ${((peak / peakAna - 1) * 100).toFixed(1)}% | ${(dev * 100).toFixed(1)}% |`);
}
