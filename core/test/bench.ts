/** 手动基准：node core/test/bench.ts */
import { SolverContext, solve } from '../src/solver.ts';
import { microstripScene, slotMask, splitToEdgeMask, profileX, imageDensityCellAvg, MM } from './fixtures.ts';

const sc = microstripScene();
const ctx = new SolverContext(sc.grid);
const h = 0.2 * MM;
const d = sc.grid.d;
const fmt = (r: ReturnType<typeof solve>) => `${r.iterations} it, res ${r.residual.toExponential(1)}, dc ${r.timings.dc.toFixed(0)} ms, rhs ${r.timings.rhs.toFixed(0)} ms, mqs ${r.timings.mqs.toFixed(0)} ms, total ${r.timings.total.toFixed(0)} ms`;

for (const precond of ['fft', 'jacobi'] as const) {
	const r = solve(ctx, sc.planes, sc.paths, { freq: Infinity, precond });
	const prof = profileX(sc.grid, r.planes[0].fxr, sc.iMid);
	let tot = 0;
	let errMax = 0;
	const peak = imageDensityCellAvg(sc.yT, sc.yT, h, d);
	for (let j = 0; j < prof.length; j++) {
		tot += -prof[j];
		const y = (j + 0.5) * d;
		errMax = Math.max(errMax, Math.abs(-prof[j] / d - imageDensityCellAvg(y, sc.yT, h, d)) / peak);
	}
	console.log(`[HF ${precond}] ${fmt(r)} | total ${tot.toFixed(5)} | maxdev ${(errMax * 100).toFixed(2)}%`);
}
for (const f of [1e3, 1e4, 1e5, 1e6]) {
	for (const precond of ['fft', 'jacobi'] as const) {
		const r = solve(ctx, sc.planes, sc.paths, { freq: f, precond });
		const prof = profileX(sc.grid, r.planes[0].fxr, sc.iMid);
		const profi = profileX(sc.grid, r.planes[0].fxi, sc.iMid);
		let u = 0;
		for (let j = 0; j < prof.length; j++) if (Math.abs((j + 0.5) * d - sc.yT) < 3 * h) u += Math.hypot(prof[j], profi[j]);
		console.log(`[${f} Hz ${precond}] ${fmt(r)} | ±3h ${(u * 100).toFixed(1)}%`);
	}
}
for (const [name, mask] of [['slot', slotMask(sc.yT)], ['split', splitToEdgeMask(sc.yT)]] as const) {
	const s2 = microstripScene({ mask });
	for (const precond of ['fft', 'jacobi'] as const) {
		const r = solve(ctx, s2.planes, s2.paths, { freq: Infinity, precond });
		const prof = profileX(s2.grid, r.planes[0].fxr, s2.iMid);
		let tot = 0;
		for (const v of prof) tot += -v;
		console.log(`[${name} HF ${precond}] groups ${r.planes[0].topo.nGroups} | ${fmt(r)} | total ${tot.toFixed(5)}`);
	}
	const r2 = solve(ctx, s2.planes, s2.paths, { freq: 1e5, precond: 'fft' });
	console.log(`[${name} 100kHz fft] ${fmt(r2)}`);
}
