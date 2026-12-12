/**
 * 由回流解计算工程指标：
 *  - 单元面电流密度（显示用）
 *  - 等效回流路径长度：∫|K|dA / I（理想情况下≈走线长度，绕行时变长）
 *  - 磁偶极矩 m 与等效环路面积 A = |m|/I（差模辐射的直接来源）
 *  - 磁能与附加环路电感 ΔL（与"理想参考平面"同网格解相减，走线自感相消）
 *  - 差模辐射估算与 CISPR 32 B 类限值
 */
import type { Grid } from './grid.ts';
import { rasterizeFilament, cellAt, cellCenter } from './grid.ts';
import { MU0, type SolverContext, type PlaneSolution, type CurrentPath } from './solver.ts';

export interface CellField {
	/** 单元中心面电流密度实部/虚部 (A/m) */
	kxr: Float64Array;
	kyr: Float64Array;
	kxi: Float64Array;
	kyi: Float64Array;
	/** 峰值幅度 √(|Kx|²+|Ky|²) (A/m) */
	mag: Float32Array;
	max: number;
}

export function cellField(g: Grid, p: PlaneSolution): CellField {
	const { nx, ny, d } = g;
	const C = nx - 1;
	const R = ny - 1;
	const n = C * R;
	const kxr = new Float64Array(n);
	const kyr = new Float64Array(n);
	const kxi = new Float64Array(n);
	const kyi = new Float64Array(n);
	const mag = new Float32Array(n);
	const inv = 1 / (2 * d);
	let max = 0;
	for (let j = 0; j < R; j++) {
		for (let i = 0; i < C; i++) {
			const c = j * C + i;
			const a = j * nx + i;
			kxr[c] = (p.fxr[a] + p.fxr[a + 1]) * inv;
			kxi[c] = (p.fxi[a] + p.fxi[a + 1]) * inv;
			kyr[c] = (p.fyr[c] + p.fyr[c + C]) * inv;
			kyi[c] = (p.fyi[c] + p.fyi[c + C]) * inv;
			const m = Math.sqrt(kxr[c] * kxr[c] + kxi[c] * kxi[c] + kyr[c] * kyr[c] + kyi[c] * kyi[c]);
			mag[c] = m;
			if (m > max) max = m;
		}
	}
	return { kxr, kyr, kxi, kyi, mag, max };
}

/** 等效回流路径长度 ∫|K|dA / I（m） */
export function returnPathLength(g: Grid, f: CellField, current: number): number {
	let s = 0;
	for (let c = 0; c < f.mag.length; c++) s += f.mag[c];
	return (s * g.d * g.d) / Math.abs(current);
}

/** 三维电流元：从 (x,y,za) 到 (x,y,zb) 的竖直电流，或任意直线段 */
export interface Segment3 {
	x1: number;
	y1: number;
	z1: number;
	x2: number;
	y2: number;
	z2: number;
	current: number;
}

/**
 * 闭合电流系统的磁偶极矩 m = ½∮ r × I dl（A·m²），系统闭合时与原点 (ox, oy) 无关。
 * planes 取实部（高频极限下解为实数）；closures 为竖直过孔、连接段等其余电流元。
 * rasterPaths：走线按求解器看到的网格离散位置计（电流落在单元行/列中心），两端补"精确端点 ↔ 单元中心"连接段。
 * 回流是跟着离散后的走线走的；走线若按精确位置计，两者最多错开半格，乘上走线长度就是一块假的投影面积。
 */
export function magneticMoment(
	g: Grid,
	planesIn: Array<Pick<PlaneSolution, 'z' | 'fxr' | 'fyr'>>,
	pathsIn: CurrentPath[],
	closuresIn: Segment3[],
	ox: number,
	oy: number,
	rasterPaths = false,
): [number, number, number] {
	const { nx, ny, d, x0, y0 } = g;
	const C = nx - 1;
	let mx = 0;
	let my = 0;
	let mz = 0;
	const planes = [...planesIn];
	let paths = pathsIn;
	const closures = [...closuresIn];
	if (rasterPaths) {
		const byZ = new Map<number, { z: number; fxr: Float64Array; fyr: Float64Array }>();
		for (const p of pathsIn) {
			const n = p.points.length;
			if (n < 4) continue;
			let e = byZ.get(p.z);
			if (!e) {
				e = { z: p.z, fxr: new Float64Array(nx * (ny - 1)), fyr: new Float64Array(C * ny) };
				byZ.set(p.z, e);
			}
			rasterizeFilament(g, p.points, p.current, e.fxr, e.fyr);
			const a = cellAt(g, p.points[0], p.points[1]);
			const b = cellAt(g, p.points[n - 2], p.points[n - 1]);
			if (a >= 0) {
				const [xc, yc] = cellCenter(g, a);
				closures.push({ x1: p.points[0], y1: p.points[1], z1: p.z, x2: xc, y2: yc, z2: p.z, current: p.current });
			}
			if (b >= 0) {
				const [xc, yc] = cellCenter(g, b);
				closures.push({ x1: xc, y1: yc, z1: p.z, x2: p.points[n - 2], y2: p.points[n - 1], z2: p.z, current: p.current });
			}
		}
		planes.push(...byZ.values());
		paths = [];
	}
	for (const p of planes) {
		const z = p.z;
		// x 边：位于 (x_i, y_j + d/2)，电流元 F·d·x̂
		for (let j = 0; j < ny - 1; j++) {
			const y = y0 + (j + 0.5) * d - oy;
			for (let i = 0; i < nx; i++) {
				const F = p.fxr[j * nx + i];
				if (F === 0) continue;
				my += 0.5 * F * d * z;
				mz -= 0.5 * F * d * y;
			}
		}
		// y 边：位于 (x_i + d/2, y_j)，电流元 F·d·ŷ
		for (let j = 0; j < ny; j++) {
			for (let i = 0; i < C; i++) {
				const F = p.fyr[j * C + i];
				if (F === 0) continue;
				const x = x0 + (i + 0.5) * d - ox;
				mx -= 0.5 * F * d * z;
				mz += 0.5 * F * d * x;
			}
		}
	}
	const addSeg = (xa: number, ya: number, za: number, xb: number, yb: number, zb: number, I: number): void => {
		const rx = (xa + xb) / 2 - ox;
		const ry = (ya + yb) / 2 - oy;
		const rz = (za + zb) / 2;
		const dx = xb - xa;
		const dy = yb - ya;
		const dz = zb - za;
		mx += 0.5 * I * (ry * dz - rz * dy);
		my += 0.5 * I * (rz * dx - rx * dz);
		mz += 0.5 * I * (rx * dy - ry * dx);
	};
	for (const p of paths) {
		const pts = p.points;
		for (let k = 0; k + 3 < pts.length; k += 2) addSeg(pts[k], pts[k + 1], p.z, pts[k + 2], pts[k + 3], p.z, p.current);
	}
	for (const s of closures) addSeg(s.x1, s.y1, s.z1, s.x2, s.y2, s.z2, s.current);
	return [mx, my, mz];
}

/**
 * 磁能相关的回路电感项（高频极限，实数解）：
 *   L = (2/I²)·[ ½ Σ_t Σ_t' E(t,t') + Σ_t Σ_i E(t,p_i) + ½ Σ_i Σ_j E(p_i,p_j) ]
 *   E(a,b) = (μ0/4π)·d²·Σ_e a_e·(K_{|za−zb|} ∗ b)_e   （x、y 两族边分别计算）
 * 走线项按同一网格离散（细丝的方格平均自感），只用于与"理想参考平面"同网格解相减得附加电感 ΔL；
 * 竖直过孔电流与水平电流无互感，不在此项内。
 * 内积用 Parseval 在频域完成，只需正变换。
 */
/**
 * 竖直电流段（信号过孔、端点地孔、平面间回流转移的过孔/电容引线）的部分电感：
 * 平行细丝互部分电感的闭式解（Neumann 积分，PEEC），自身项取过孔半径作细丝间距（高频表面电流）。
 * 平面上的水平电流与竖直段正交，互部分电感为零，所以回路电感 = 水平项（planeInductanceTerm）+ 本项。
 * 段坐标单位 m；返回 Σ_i Σ_j I_i·I_j·M_ij / I²（H）。
 * 校核：平行板腔内两过孔（t = 1.08 mm、r = 0.15 mm）水平项 + 本项与解析 (μ0·t/π)·acosh(s/2r) 相差 5–10%（偏大）。
 */
export function verticalInductance(segs: Segment3[], current: number, radius = 0.15e-3): number {
	const F = (u: number, rho: number): number => u * Math.asinh(u / rho) - Math.hypot(u, rho);
	const vs: Array<{ x: number; y: number; lo: number; hi: number; i: number }> = [];
	for (const s of segs) {
		if (Math.abs(s.x1 - s.x2) > 1e-9 || Math.abs(s.y1 - s.y2) > 1e-9 || Math.abs(s.z1 - s.z2) < 1e-12 || !s.current) continue;
		vs.push({ x: s.x1, y: s.y1, lo: Math.min(s.z1, s.z2), hi: Math.max(s.z1, s.z2), i: s.current * Math.sign(s.z2 - s.z1) });
	}
	let w = 0;
	for (const a of vs) {
		for (const b of vs) {
			const rho = Math.max(Math.hypot(a.x - b.x, a.y - b.y), radius);
			const m = (MU0 / (4 * Math.PI)) * (F(a.hi - b.lo, rho) - F(a.lo - b.lo, rho) - F(a.hi - b.hi, rho) + F(a.lo - b.hi, rho));
			w += a.i * b.i * m;
		}
	}
	return w / (current * current);
}

export function planeInductanceTerm(ctx: SolverContext, planes: PlaneSolution[], paths: CurrentPath[], current: number): number {
	const g = ctx.grid;
	const { nx, ny, d } = g;
	const C = nx - 1;
	const fft = ctx.fft;
	const { mx } = fft;
	const MM = fft.size;
	type Spec = { z: number; xr: Float64Array; xi: Float64Array; yr: Float64Array; yi: Float64Array };
	const load = (z: number, fx: Float64Array, fy: Float64Array): Spec => {
		const xr = new Float64Array(MM);
		const xi = new Float64Array(MM);
		const yr = new Float64Array(MM);
		const yi = new Float64Array(MM);
		for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx; i++) xr[j * mx + i] = fx[j * nx + i];
		for (let j = 0; j < ny; j++) for (let i = 0; i < C; i++) yr[j * mx + i] = fy[j * C + i];
		fft.forward(xr, xi, ny - 1);
		fft.forward(yr, yi, ny);
		return { z, xr, xi, yr, yi };
	};
	const ps = planes.map((p) => load(p.z, p.fxr, p.fyr));
	const byZ = new Map<number, { fx: Float64Array; fy: Float64Array }>();
	for (const p of paths) {
		let f = byZ.get(p.z);
		if (!f) {
			f = { fx: new Float64Array(nx * (ny - 1)), fy: new Float64Array(C * ny) };
			byZ.set(p.z, f);
		}
		rasterizeFilament(g, p.points, p.current, f.fx, f.fy);
	}
	const ts = [...byZ].map(([z, f]) => load(z, f.fx, f.fy));
	const E = (a: Spec, b: Spec): number => {
		const k = ctx.kernel(a.z - b.z);
		let s = 0;
		for (let q = 0; q < MM; q++) {
			s += k[q] * (a.xr[q] * b.xr[q] + a.xi[q] * b.xi[q] + a.yr[q] * b.yr[q] + a.yi[q] * b.yi[q]);
		}
		return ((MU0 / (4 * Math.PI)) * d * d * s) / MM;
	};
	let W = 0;
	for (const a of ts) for (const b of ts) W += 0.5 * E(a, b);
	for (const t of ts) for (const p of ps) W += E(t, p);
	for (const a of ps) for (const b of ps) W += 0.5 * E(a, b);
	return (2 * W) / (current * current);
}

// ---------------- 辐射估算 ----------------

const C0 = 299792458;

/**
 * 小环差模辐射最大场强（V/m），按 3 m 法电波暗室/开阔场含地面反射（×2，即 Ott 公式 263e−16·f²·A·I/r）。
 * mAbs = |m|（A·m²，对应电流 I 时的偶极矩）
 */
export function loopEField(freq: number, mAbs: number, r = 3): number {
	const k = (2 * Math.PI * freq) / C0;
	return 2 * 30 * k * k * mAbs / r;
}

export const dBuV = (vPerM: number): number => 20 * Math.log10(vPerM * 1e6);

/**
 * 共模辐射估算（V/m）：回流路径上的附加电感 ΔL 产生压降 V = 2πf·ΔL·I（"地弹"），它驱动连在板上的线缆，
 * 共模电流 I_cm = V / Z_cm 从线缆辐射：E ≈ 1.26e-6·f·ℓ·I_cm / r（Ott，短单极子天线）。
 * 默认线缆 1 m、共模阻抗 150 Ω、3 m 法。实际超标多由它主导；只看量级和改前改后的变化。
 */
export function cableCmEField(freq: number, deltaL: number, current: number, cableLen = 1, r = 3, zcm = 150): number {
	const icm = (2 * Math.PI * freq * deltaL * current) / zcm;
	return (1.26e-6 * freq * cableLen * icm) / r;
}

/** CISPR 32 B 类 3 m 辐射限值（dBμV/m），30 MHz–1 GHz 准峰值、1–6 GHz 平均值 */
export function cispr32ClassB3m(freq: number): number | null {
	if (freq < 30e6) return null;
	if (freq <= 230e6) return 40;
	if (freq <= 1e9) return 47;
	if (freq <= 3e9) return 50;
	if (freq <= 6e9) return 54;
	return null;
}

/**
 * 梯形波（占空比 duty、上升时间 tr、峰值电流 ipk、基频 f0）第 n 次谐波电流幅度（A）。
 * |I_n| = 2·ipk·duty·|sinc(nπ·duty)|·|sinc(nπ·tr·f0)|
 */
export function trapezoidHarmonic(n: number, f0: number, ipk: number, tr: number, duty = 0.5): number {
	const sinc = (x: number): number => (x === 0 ? 1 : Math.sin(x) / x);
	return 2 * ipk * duty * Math.abs(sinc(n * Math.PI * duty)) * Math.abs(sinc(n * Math.PI * tr * f0));
}
