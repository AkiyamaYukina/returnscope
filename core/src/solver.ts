/**
 * 多参考平面耦合的准静态磁场（MQS）回流求解器。
 *
 * 每个平面 i 的面电流 K_i = K_dc,i + curl(ψ_i ẑ)：
 *   K_dc 为直流特解（承载源/汇之间的净电流），ψ 为无散的修正（涡流/感性重分布）。
 * 在铜上满足 Rs·curl(K) + jω·Bz_total = 0；离散后（节点通量形式）：
 *   Rs·(Lψ)_n + jω·c0·Σ_j [K_{z_ij} ∗ L ψ_j]_n = −jω·Φext_n ,  c0 = μ0·d²/4π
 * 两边除以 jω·c0 得复对称系统 (S − jηL)ψ = −Φext，η = Rs/(ω·c0)，ω→∞ 为纯电感极限。
 * 孔洞组的 ψ 为常数，对组求和即绕孔法拉第条件；板外 ψ = 0。
 */
import { FFT2D, nextPow2 } from './fft.ts';
import { kernelSpectrum } from './kernel.ts';
import { type Grid, circulation, rasterizeFilament } from './grid.ts';
import { buildTopology, type Topology, type FaceCuts } from './topology.ts';
import { solveDc, type DcResult, type DcSource } from './dc.ts';

export const MU0 = 4e-7 * Math.PI;
export const RHO_CU = 1.72e-8;

export interface PlaneInput {
	/** 平面高度（m），只用到相对距离 */
	z: number;
	/** 铜单元掩码（1 = 铜） */
	copper: Uint8Array;
	/** 直流注入（流入为正，每个铜块净和为 0） */
	sources: DcSource[];
	/** 铜厚（m），用于方阻与趋肤效应 */
	thickness: number;
	label?: string;
	/** 比单元还窄的缝切断的网格边（见 cuts.ts） */
	cuts?: FaceCuts;
}

export interface CurrentPath {
	/** 路径所在高度（m） */
	z: number;
	/** 沿路径方向的电流（A） */
	current: number;
	/** 折线 [x0,y0,x1,y1,...]（m） */
	points: ArrayLike<number>;
}

export interface SolveOptions {
	/** Hz；Infinity = 纯电感极限；0 = 直流 */
	freq: number;
	tol?: number;
	maxIter?: number;
	precond?: 'fft' | 'jacobi';
	/** 复用已算好的直流特解（与 planes 一一对应；几何与注入不变时直流解与频率无关） */
	dc?: DcResult[];
}

export interface PlaneSolution {
	z: number;
	label?: string;
	/** 总边电流（实部/虚部），布局见 grid.ts */
	fxr: Float64Array;
	fxi: Float64Array;
	fyr: Float64Array;
	fyi: Float64Array;
	dc: DcResult;
	topo: Topology;
	rs: number;
}

export interface SolveResult {
	grid: Grid;
	freq: number;
	planes: PlaneSolution[];
	iterations: number;
	residual: number;
	converged: boolean;
	timings: Record<string, number>;
}

export function sheetResistance(freq: number, thickness: number, rho = RHO_CU): number {
	if (!(freq > 0) || !Number.isFinite(freq)) return rho / thickness;
	const delta = Math.sqrt(rho / (Math.PI * freq * MU0));
	return rho / (delta * (1 - Math.exp(-thickness / delta)));
}

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

export class SolverContext {
	readonly grid: Grid;
	readonly fft: FFT2D;
	/** 5 点拉普拉斯的频谱 4 − 2cos − 2cos */
	readonly lhat: Float64Array;
	private readonly spectra = new Map<string, Float64Array>();

	constructor(grid: Grid) {
		this.grid = grid;
		const mx = nextPow2(2 * grid.nx - 1);
		const my = nextPow2(2 * grid.ny - 1);
		this.fft = new FFT2D(mx, my);
		this.lhat = new Float64Array(mx * my);
		for (let ky = 0; ky < my; ky++) {
			const cy = 2 - 2 * Math.cos((2 * Math.PI * ky) / my);
			for (let kx = 0; kx < mx; kx++) this.lhat[ky * mx + kx] = cy + 2 - 2 * Math.cos((2 * Math.PI * kx) / mx);
		}
	}

	/** 平面间距 h 的核频谱（缓存） */
	kernel(h: number): Float64Array {
		const key = (Math.abs(h) / this.grid.d).toPrecision(9);
		let s = this.spectra.get(key);
		if (!s) {
			s = kernelSpectrum(this.fft, this.grid.nx, this.grid.ny, Math.abs(h), this.grid.d);
			this.spectra.set(key, s);
		}
		return s;
	}

	/** 节点场 → FFT 缓冲（前 ny 行有数据） */
	loadNodes(field: Float64Array, re: Float64Array, im: Float64Array, fieldIm?: Float64Array): void {
		const { nx, ny } = this.grid;
		const mx = this.fft.mx;
		re.fill(0);
		im.fill(0);
		for (let j = 0; j < ny; j++) {
			const o = j * mx;
			const s = j * nx;
			for (let i = 0; i < nx; i++) {
				re[o + i] = field[s + i];
				if (fieldIm) im[o + i] = fieldIm[s + i];
			}
		}
		this.fft.forward(re, im, ny);
	}
}

export function solve(ctx: SolverContext, planes: PlaneInput[], paths: CurrentPath[], opts: SolveOptions): SolveResult {
	const t0 = now();
	const T: Record<string, number> = {};
	const g = ctx.grid;
	const { nx, ny, d } = g;
	const C = nx - 1;
	const fft = ctx.fft;
	const { mx } = fft;
	const MM = fft.size;
	const P = planes.length;
	const freq = opts.freq;
	const tol = opts.tol ?? 1e-6;
	const maxIter = opts.maxIter ?? 2000;

	// 1) 拓扑 + 直流特解
	const topos = planes.map((p) => buildTopology(g, p.copper, p.cuts));
	const dcs = planes.map((p, i) => (opts.dc && opts.dc.length === P ? opts.dc[i] : solveDc(g, p.copper, topos[i], p.sources, undefined, undefined, p.cuts)));
	T.dc = now() - t0;

	// 2) 外场通量 Φext_i = Σ_j K_{|zi−zj|}∗Γdc_j + Σ_z K_{|zi−z|}∗Γpath_z
	let t1 = now();
	const srcSpec: Array<{ z: number; re: Float64Array; im: Float64Array }> = [];
	for (let j = 0; j < P; j++) {
		const re = new Float64Array(MM);
		const im = new Float64Array(MM);
		ctx.loadNodes(circulation(g, dcs[j].fx, dcs[j].fy), re, im);
		srcSpec.push({ z: planes[j].z, re, im });
	}
	const byZ = new Map<number, { fx: Float64Array; fy: Float64Array }>();
	for (const p of paths) {
		let f = byZ.get(p.z);
		if (!f) {
			f = { fx: new Float64Array(nx * (ny - 1)), fy: new Float64Array(C * ny) };
			byZ.set(p.z, f);
		}
		rasterizeFilament(g, p.points, p.current, f.fx, f.fy);
	}
	for (const [z, f] of byZ) {
		const re = new Float64Array(MM);
		const im = new Float64Array(MM);
		ctx.loadNodes(circulation(g, f.fx, f.fy), re, im);
		srcSpec.push({ z, re, im });
	}
	const phiExt: Float64Array[] = [];
	{
		const ar = new Float64Array(MM);
		const ai = new Float64Array(MM);
		for (let i = 0; i < P; i++) {
			ar.fill(0);
			ai.fill(0);
			for (const s of srcSpec) {
				const k = ctx.kernel(planes[i].z - s.z);
				for (let q = 0; q < MM; q++) {
					ar[q] += k[q] * s.re[q];
					ai[q] += k[q] * s.im[q];
				}
			}
			fft.inverse(ar, ai, ny);
			const out = new Float64Array(nx * ny);
			for (let j = 0; j < ny; j++) for (let i2 = 0; i2 < nx; i2++) out[j * nx + i2] = ar[j * mx + i2];
			phiExt.push(out);
		}
	}
	T.rhs = now() - t1;

	// 3) 未知量布局
	const off = new Int32Array(P + 1);
	for (let i = 0; i < P; i++) off[i + 1] = off[i] + topos[i].nFree + topos[i].nGroups;
	const N = off[P];
	const rsArr = planes.map((p) => sheetResistance(freq, p.thickness));
	const c0 = (MU0 * d * d) / (4 * Math.PI);
	const eta = planes.map((_, i) => (Number.isFinite(freq) && freq > 0 ? rsArr[i] / (2 * Math.PI * freq * c0) : 0));

	const xr = new Float64Array(N);
	const xi = new Float64Array(N);
	let iterations = 0;
	let residual = 0;
	let converged = true;
	t1 = now();
	if (freq !== 0 && N > 0) {
		const br = new Float64Array(N);
		const bi = new Float64Array(N);
		for (let i = 0; i < P; i++) {
			const nv = topos[i].nodeVar;
			const o = off[i];
			const ph = phiExt[i];
			for (let n = 0; n < nx * ny; n++) {
				const v = nv[n];
				if (v >= 0) br[o + v] -= ph[n];
			}
		}
		// 实测：有限频率下 FFT 块预条件把迭代从 ~200 次降到 ~15 次；纯电感极限下 Jacobi 对孔洞更稳
		const precond = opts.precond ?? (Number.isFinite(freq) ? 'fft' : 'jacobi');
		const res = cocg(ctx, planes, topos, off, eta, br, bi, xr, xi, tol, maxIter, precond);
		iterations = res.iterations;
		residual = res.residual;
		converged = res.converged;
	}
	T.mqs = now() - t1;

	// 4) 组装总电流
	const sols: PlaneSolution[] = planes.map((p, i) => {
		const topo = topos[i];
		const nv = topo.nodeVar;
		const o = off[i];
		const psr = new Float64Array(nx * ny);
		const psi = new Float64Array(nx * ny);
		for (let n = 0; n < nx * ny; n++) {
			const v = nv[n];
			if (v >= 0) {
				psr[n] = xr[o + v];
				psi[n] = xi[o + v];
			}
		}
		const fxr = Float64Array.from(dcs[i].fx);
		const fxi = new Float64Array(fxr.length);
		const fyr = Float64Array.from(dcs[i].fy);
		const fyi = new Float64Array(fyr.length);
		for (let j = 0; j < ny - 1; j++) {
			for (let ii = 0; ii < nx; ii++) {
				const k = j * nx + ii;
				fxr[k] += psr[k + nx] - psr[k];
				fxi[k] += psi[k + nx] - psi[k];
			}
		}
		for (let j = 0; j < ny; j++) {
			for (let ii = 0; ii < C; ii++) {
				const k = j * C + ii;
				const n = j * nx + ii;
				fyr[k] += psr[n] - psr[n + 1];
				fyi[k] += psi[n] - psi[n + 1];
			}
		}
		return { z: p.z, label: p.label, fxr, fxi, fyr, fyi, dc: dcs[i], topo, rs: rsArr[i] };
	});
	T.total = now() - t0;
	return { grid: g, freq, planes: sols, iterations, residual, converged, timings: T };
}

/** 复对称预条件共轭正交共轭梯度（COCG）。η 全为 0 时退化为实 CG。 */
function cocg(
	ctx: SolverContext,
	planes: PlaneInput[],
	topos: Topology[],
	off: Int32Array,
	eta: number[],
	br: Float64Array,
	bi: Float64Array,
	xr: Float64Array,
	xi: Float64Array,
	tol: number,
	maxIter: number,
	precond: 'fft' | 'jacobi',
): { iterations: number; residual: number; converged: boolean } {
	const g = ctx.grid;
	const { nx, ny } = g;
	const fft = ctx.fft;
	const { mx } = fft;
	const MM = fft.size;
	const P = planes.length;
	const N = off[P];
	const NN = nx * ny;
	const lhat = ctx.lhat;
	// S_ij 频谱 = K̂_{|zi−zj|}·L̂
	const S: Float64Array[][] = [];
	for (let i = 0; i < P; i++) {
		S.push([]);
		for (let j = 0; j < P; j++) {
			const k = ctx.kernel(planes[i].z - planes[j].z);
			const s = new Float64Array(MM);
			for (let q = 0; q < MM; q++) s[q] = k[q] * lhat[q];
			S[i].push(s);
		}
	}
	const bufR: Float64Array[] = [];
	const bufI: Float64Array[] = [];
	const outR: Float64Array[] = [];
	const outI: Float64Array[] = [];
	for (let i = 0; i < P; i++) {
		bufR.push(new Float64Array(MM));
		bufI.push(new Float64Array(MM));
		outR.push(new Float64Array(MM));
		outI.push(new Float64Array(MM));
	}
	const lpr = new Float64Array(NN);
	const lpi = new Float64Array(NN);
	const anyEta = eta.some((e) => e !== 0);

	// 把未知量展开到 FFT 缓冲（spread=true 时组值均分到各节点，用于预条件）
	const expand = (vr: Float64Array, vi: Float64Array, i: number, spread: boolean): void => {
		const re = bufR[i];
		const im = bufI[i];
		re.fill(0);
		im.fill(0);
		const nv = topos[i].nodeVar;
		const nf = topos[i].nFree;
		const gs = topos[i].groupSize;
		const o = off[i];
		for (let j = 0; j < ny; j++) {
			for (let ii = 0; ii < nx; ii++) {
				const v = nv[j * nx + ii];
				if (v < 0) continue;
				let ar = vr[o + v];
				let ai = vi[o + v];
				if (spread && v >= nf) {
					const s = gs[v - nf];
					ar /= s;
					ai /= s;
				}
				re[j * mx + ii] = ar;
				im[j * mx + ii] = ai;
			}
		}
	};

	const applyA = (pr: Float64Array, pi: Float64Array, yr: Float64Array, yi: Float64Array): void => {
		for (let i = 0; i < P; i++) {
			expand(pr, pi, i, false);
			fft.forward(bufR[i], bufI[i], ny);
		}
		yr.fill(0);
		yi.fill(0);
		for (let i = 0; i < P; i++) {
			const or = outR[i];
			const oi = outI[i];
			or.fill(0);
			oi.fill(0);
			for (let j = 0; j < P; j++) {
				const s = S[i][j];
				const r = bufR[j];
				const im = bufI[j];
				for (let q = 0; q < MM; q++) {
					or[q] += s[q] * r[q];
					oi[q] += s[q] * im[q];
				}
			}
			fft.inverse(or, oi, ny);
		}
		for (let i = 0; i < P; i++) {
			const nv = topos[i].nodeVar;
			const o = off[i];
			const or = outR[i];
			const oi = outI[i];
			for (let j = 0; j < ny; j++) {
				for (let ii = 0; ii < nx; ii++) {
					const v = nv[j * nx + ii];
					if (v < 0) continue;
					yr[o + v] += or[j * mx + ii];
					yi[o + v] += oi[j * mx + ii];
				}
			}
		}
		if (anyEta) {
			// 电阻项 −jη·Lψ（实空间 5 点，ψ 在板外/孔洞取约束值）
			for (let i = 0; i < P; i++) {
				const e = eta[i];
				if (e === 0) continue;
				const nv = topos[i].nodeVar;
				const o = off[i];
				for (let n = 0; n < NN; n++) {
					const v = nv[n];
					lpr[n] = v >= 0 ? pr[o + v] : 0;
					lpi[n] = v >= 0 ? pi[o + v] : 0;
				}
				for (let j = 0; j < ny; j++) {
					for (let ii = 0; ii < nx; ii++) {
						const n = j * nx + ii;
						const v = nv[n];
						if (v < 0) continue;
						let lr = 4 * lpr[n];
						let li = 4 * lpi[n];
						if (ii > 0) {
							lr -= lpr[n - 1];
							li -= lpi[n - 1];
						}
						if (ii < nx - 1) {
							lr -= lpr[n + 1];
							li -= lpi[n + 1];
						}
						if (j > 0) {
							lr -= lpr[n - nx];
							li -= lpi[n - nx];
						}
						if (j < ny - 1) {
							lr -= lpr[n + nx];
							li -= lpi[n + nx];
						}
						yr[o + v] += e * li;
						yi[o + v] -= e * lr;
					}
				}
			}
		}
	};

	// ---- 预条件器 ----
	let applyM: (rr: Float64Array, ri: Float64Array, zr: Float64Array, zi: Float64Array) => void;
	if (precond === 'fft') {
		// 每个波数 k 上的 P×P 块逆：[K̂_ij − j·diag(η)]⁻¹ / L̂(k)
		const invR: Float64Array[][] = [];
		const invI: Float64Array[][] = [];
		for (let i = 0; i < P; i++) {
			invR.push([]);
			invI.push([]);
			for (let j = 0; j < P; j++) {
				invR[i].push(new Float64Array(MM));
				invI[i].push(new Float64Array(MM));
			}
		}
		const Kij: Float64Array[][] = [];
		for (let i = 0; i < P; i++) {
			Kij.push([]);
			for (let j = 0; j < P; j++) Kij[i].push(ctx.kernel(planes[i].z - planes[j].z));
		}
		const lmin = lhat[1] > 0 ? lhat[1] : 1;
		const ar = new Float64Array(P * P);
		const ai = new Float64Array(P * P);
		const er = new Float64Array(P * P);
		const ei = new Float64Array(P * P);
		for (let q = 0; q < MM; q++) {
			const l = Math.max(lhat[q], lmin);
			for (let i = 0; i < P; i++) {
				for (let j = 0; j < P; j++) {
					ar[i * P + j] = Kij[i][j][q] * l;
					ai[i * P + j] = i === j ? -eta[i] * l : 0;
				}
			}
			complexInverse(P, ar, ai, er, ei);
			for (let i = 0; i < P; i++) {
				for (let j = 0; j < P; j++) {
					invR[i][j][q] = er[i * P + j];
					invI[i][j][q] = ei[i * P + j];
				}
			}
		}
		applyM = (rr, ri, zr, zi) => {
			for (let i = 0; i < P; i++) {
				expand(rr, ri, i, true);
				fft.forward(bufR[i], bufI[i], ny);
			}
			for (let i = 0; i < P; i++) {
				const or = outR[i];
				const oi = outI[i];
				or.fill(0);
				oi.fill(0);
				for (let j = 0; j < P; j++) {
					const mr = invR[i][j];
					const mi = invI[i][j];
					const sr = bufR[j];
					const si = bufI[j];
					for (let q = 0; q < MM; q++) {
						or[q] += mr[q] * sr[q] - mi[q] * si[q];
						oi[q] += mr[q] * si[q] + mi[q] * sr[q];
					}
				}
				fft.inverse(or, oi, ny);
			}
			zr.fill(0);
			zi.fill(0);
			for (let i = 0; i < P; i++) {
				const nv = topos[i].nodeVar;
				const nf = topos[i].nFree;
				const gs = topos[i].groupSize;
				const o = off[i];
				const or = outR[i];
				const oi = outI[i];
				for (let j = 0; j < ny; j++) {
					for (let ii = 0; ii < nx; ii++) {
						const v = nv[j * nx + ii];
						if (v < 0) continue;
						if (v >= nf) {
							const s = gs[v - nf];
							zr[o + v] += or[j * mx + ii] / s;
							zi[o + v] += oi[j * mx + ii] / s;
						}
						else {
							zr[o + v] = or[j * mx + ii];
							zi[o + v] = oi[j * mx + ii];
						}
					}
				}
			}
		};
	}
	else {
		const dr = new Float64Array(N);
		const di = new Float64Array(N);
		for (let i = 0; i < P; i++) {
			// 实空间 S_ii(Δ) 用于对角元
			const re = Float64Array.from(S[i][i]);
			const im = new Float64Array(MM);
			fft.inverse(re, im);
			const my = fft.my;
			const sAt = (dx: number, dy: number): number => re[((dy + my) % my) * mx + ((dx + mx) % mx)];
			const topo = topos[i];
			const nv = topo.nodeVar;
			const o = off[i];
			const members: number[][] = Array.from({ length: topo.nGroups }, () => []);
			for (let n = 0; n < NN; n++) {
				const v = nv[n];
				if (v < 0) continue;
				if (v < topo.nFree) {
					dr[o + v] = sAt(0, 0);
					di[o + v] = -eta[i] * 4;
				}
				else members[v - topo.nFree].push(n);
			}
			for (let gi = 0; gi < topo.nGroups; gi++) {
				const mem = members[gi];
				const set = new Set(mem);
				let s = 0;
				let ext = 0;
				for (const a of mem) {
					const ax = a % nx;
					const ay = (a - ax) / nx;
					for (const b of mem) {
						const dx = (b % nx) - ax;
						const dy = ((b - (b % nx)) / nx) - ay;
						if (Math.abs(dx) <= 32 && Math.abs(dy) <= 32) s += sAt(dx, dy);
					}
					for (const nb of [a - 1, a + 1, a - nx, a + nx]) if (!set.has(nb)) ext++;
				}
				dr[o + topo.nFree + gi] = s;
				di[o + topo.nFree + gi] = -eta[i] * ext;
			}
		}
		applyM = (rr, ri, zr, zi) => {
			for (let k = 0; k < N; k++) {
				const a = dr[k];
				const b = di[k];
				const den = a * a + b * b || 1;
				zr[k] = (rr[k] * a + ri[k] * b) / den;
				zi[k] = (ri[k] * a - rr[k] * b) / den;
			}
		};
	}

	// ---- COCG 主循环 ----
	const rr = Float64Array.from(br);
	const ri = Float64Array.from(bi);
	const zr = new Float64Array(N);
	const zi = new Float64Array(N);
	const pr = new Float64Array(N);
	const pi = new Float64Array(N);
	const qr = new Float64Array(N);
	const qi = new Float64Array(N);
	let bn = 0;
	for (let k = 0; k < N; k++) bn += br[k] * br[k] + bi[k] * bi[k];
	bn = Math.sqrt(bn);
	if (bn === 0) return { iterations: 0, residual: 0, converged: true };
	applyM(rr, ri, zr, zi);
	pr.set(zr);
	pi.set(zi);
	let rhoR = 0;
	let rhoI = 0;
	for (let k = 0; k < N; k++) {
		rhoR += rr[k] * zr[k] - ri[k] * zi[k];
		rhoI += rr[k] * zi[k] + ri[k] * zr[k];
	}
	let it = 0;
	let res = 1;
	for (; it < maxIter; it++) {
		applyA(pr, pi, qr, qi);
		let dR = 0;
		let dI = 0;
		for (let k = 0; k < N; k++) {
			dR += pr[k] * qr[k] - pi[k] * qi[k];
			dI += pr[k] * qi[k] + pi[k] * qr[k];
		}
		const den = dR * dR + dI * dI;
		if (den === 0) break;
		const aR = (rhoR * dR + rhoI * dI) / den;
		const aI = (rhoI * dR - rhoR * dI) / den;
		let rn = 0;
		for (let k = 0; k < N; k++) {
			xr[k] += aR * pr[k] - aI * pi[k];
			xi[k] += aR * pi[k] + aI * pr[k];
			rr[k] -= aR * qr[k] - aI * qi[k];
			ri[k] -= aR * qi[k] + aI * qr[k];
			rn += rr[k] * rr[k] + ri[k] * ri[k];
		}
		res = Math.sqrt(rn) / bn;
		if (res < tol) {
			it++;
			break;
		}
		applyM(rr, ri, zr, zi);
		let nR = 0;
		let nI = 0;
		for (let k = 0; k < N; k++) {
			nR += rr[k] * zr[k] - ri[k] * zi[k];
			nI += rr[k] * zi[k] + ri[k] * zr[k];
		}
		const d2 = rhoR * rhoR + rhoI * rhoI;
		const bR = (nR * rhoR + nI * rhoI) / d2;
		const bI = (nI * rhoR - nR * rhoI) / d2;
		rhoR = nR;
		rhoI = nI;
		for (let k = 0; k < N; k++) {
			const tr = pr[k];
			const ti = pi[k];
			pr[k] = zr[k] + bR * tr - bI * ti;
			pi[k] = zi[k] + bR * ti + bI * tr;
		}
	}
	return { iterations: it, residual: res, converged: res < tol };
}

/** P×P 复矩阵求逆（高斯-约当，P 很小） */
function complexInverse(P: number, ar: Float64Array, ai: Float64Array, outR: Float64Array, outI: Float64Array): void {
	if (P === 1) {
		const den = ar[0] * ar[0] + ai[0] * ai[0];
		outR[0] = ar[0] / den;
		outI[0] = -ai[0] / den;
		return;
	}
	const W = 2 * P;
	const mr = new Float64Array(P * W);
	const mi = new Float64Array(P * W);
	for (let i = 0; i < P; i++) {
		for (let j = 0; j < P; j++) {
			mr[i * W + j] = ar[i * P + j];
			mi[i * W + j] = ai[i * P + j];
		}
		mr[i * W + P + i] = 1;
	}
	for (let c = 0; c < P; c++) {
		let piv = c;
		let best = 0;
		for (let r = c; r < P; r++) {
			const m = Math.hypot(mr[r * W + c], mi[r * W + c]);
			if (m > best) {
				best = m;
				piv = r;
			}
		}
		if (piv !== c) {
			for (let k = 0; k < W; k++) {
				let t = mr[c * W + k];
				mr[c * W + k] = mr[piv * W + k];
				mr[piv * W + k] = t;
				t = mi[c * W + k];
				mi[c * W + k] = mi[piv * W + k];
				mi[piv * W + k] = t;
			}
		}
		const pr = mr[c * W + c];
		const pim = mi[c * W + c];
		const den = pr * pr + pim * pim;
		const ir = pr / den;
		const ii = -pim / den;
		for (let k = 0; k < W; k++) {
			const a = mr[c * W + k];
			const b = mi[c * W + k];
			mr[c * W + k] = a * ir - b * ii;
			mi[c * W + k] = a * ii + b * ir;
		}
		for (let r = 0; r < P; r++) {
			if (r === c) continue;
			const fr = mr[r * W + c];
			const fi = mi[r * W + c];
			if (fr === 0 && fi === 0) continue;
			for (let k = 0; k < W; k++) {
				const a = mr[c * W + k];
				const b = mi[c * W + k];
				mr[r * W + k] -= fr * a - fi * b;
				mi[r * W + k] -= fr * b + fi * a;
			}
		}
	}
	for (let i = 0; i < P; i++) {
		for (let j = 0; j < P; j++) {
			outR[i * P + j] = mr[i * W + P + j];
			outI[i * P + j] = mi[i * W + P + j];
		}
	}
}
