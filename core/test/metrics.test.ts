/**
 * 测试案例 6：电感与偶极矩指标
 *  - 实心平面上的平面电感项应等于"走线与镜像"互感的相反数（镜像法）
 *  - 开槽、分割引入的附加电感 ΔL > 0，且单侧分割（只能单边绕行）比封闭开槽更大
 *  - 实心平面微带的等效环路面积 ≈ 走线长 × 介质厚
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SolverContext, solve } from '../src/solver.ts';
import { planeInductanceTerm, magneticMoment, loopEField, dBuV, cispr32ClassB3m } from '../src/metrics.ts';
import { microstripScene, slotMask, splitToEdgeMask, MM } from './fixtures.ts';

const h = 0.2 * MM;
const MU0 = 4e-7 * Math.PI;

/** 两平行等长细丝互感（长 l，间距 s） */
function mutualParallel(l: number, s: number): number {
	return (MU0 / (2 * Math.PI)) * l * (Math.log(l / s + Math.sqrt(1 + (l * l) / (s * s))) - Math.sqrt(1 + (s * s) / (l * l)) + s / l);
}

test('平面电感项 vs 镜像法，开槽/分割的附加电感 ΔL', () => {
	const base = microstripScene({ h });
	const ctx = new SolverContext(base.grid);
	const pts = base.paths[0].points;
	const len = pts[2] - pts[0];
	// 走线自身项（无平面），从总量中扣除后即为"平面项"
	const lTrace = planeInductanceTerm(ctx, [], base.paths, 1);
	const lplane = (sc: ReturnType<typeof microstripScene>): number => {
		const r = solve(ctx, sc.planes, sc.paths, { freq: Infinity });
		assert.ok(r.converged);
		return planeInductanceTerm(ctx, r.planes, sc.paths, 1) - lTrace;
	};
	const l0 = lplane(base);
	const ana = -mutualParallel(len, 2 * h);
	const lSlot = lplane(microstripScene({ h, mask: slotMask(base.yT) }));
	const lSplit = lplane(microstripScene({ h, mask: splitToEdgeMask(base.yT) }));
	const nH = (v: number): string => (v * 1e9).toFixed(3);
	console.log(`  平面项：实心 ${nH(l0)} nH（镜像法 −M = ${nH(ana)} nH）；ΔL 开槽 +${nH(lSlot - l0)} nH，分割到板边 +${nH(lSplit - l0)} nH`);
	assert.ok(Math.abs(l0 / ana - 1) < 0.1, '实心平面的平面电感项应与镜像法相差 <10%');
	assert.ok(lSlot - l0 > 0.05e-9, '封闭开槽应带来 >0.05 nH 的附加电感');
	assert.ok(lSplit - l0 > lSlot - l0, '单侧分割的附加电感应大于封闭开槽');
});

test('实心平面微带的等效环路面积 ≈ 长 × 高，辐射估算量级合理', () => {
	const sc = microstripScene({ h });
	const ctx = new SolverContext(sc.grid);
	const r = solve(ctx, sc.planes, sc.paths, { freq: Infinity });
	const pts = sc.paths[0].points;
	const [xa, ya, xb] = [pts[0], pts[1], pts[2]];
	// 闭合：受端竖直向下、源端竖直向上（注入点就在走线端点正下方）
	const closures = [
		{ x1: xb, y1: ya, z1: h, x2: xb, y2: ya, z2: 0, current: 1 },
		{ x1: xa, y1: ya, z1: 0, x2: xa, y2: ya, z2: h, current: 1 },
	];
	const m = magneticMoment(sc.grid, r.planes, sc.paths, closures, (xa + xb) / 2, ya);
	const area = Math.hypot(...m);
	const ideal = (xb - xa) * h;
	const e100 = dBuV(loopEField(100e6, area * 1e-3));
	console.log(`  |m|/I = ${(area * 1e6).toFixed(4)} mm²（长×高 ${(ideal * 1e6).toFixed(4)} mm²）；1 mA @100MHz 3m 估算 ${e100.toFixed(1)} dBμV/m（B 类限值 ${cispr32ClassB3m(100e6)}）`);
	assert.ok(Math.abs(area / ideal - 1) < 0.1, '等效环路面积应接近 长×高');
	assert.ok(e100 < 40, '理想微带 1 mA 应远低于限值');
});
