// ReturnScope 可行性原型：参考平面准静态磁场(MQS)面电流求解器
// 模型：薄导体片 K = K_dc + curl(psi z)，在铜上满足 Rs*curl(K) + jw*Bz_total = 0，
// 孔洞(反焊盘/开槽)内 psi 为常数（磁通量子化条件自动满足），板外 psi = 0。
// 离散：psi 在网格节点，电流在网格边；磁耦合核用 FFT 做非周期卷积。
import fs from 'node:fs';
import zlib from 'node:zlib';
import { performance } from 'node:perf_hooks';

const MU0 = 4e-7 * Math.PI;

// ---------------- FFT (radix-2, 2D) ----------------
class FFT2D {
	constructor(M) {
		this.M = M;
		const bits = Math.log2(M);
		this.rev = new Uint32Array(M);
		for (let i = 0; i < M; i++) {
			let r = 0; let x = i;
			for (let b = 0; b < bits; b++) { r = (r << 1) | (x & 1); x >>= 1; }
			this.rev[i] = r;
		}
		this.cos = new Float64Array(M / 2); this.sin = new Float64Array(M / 2);
		for (let i = 0; i < M / 2; i++) { this.cos[i] = Math.cos(2 * Math.PI * i / M); this.sin[i] = Math.sin(2 * Math.PI * i / M); }
		this.tr = new Float64Array(M); this.ti = new Float64Array(M);
	}

	fft1(re, im, inv) {
		const n = this.M; const rev = this.rev;
		for (let i = 0; i < n; i++) {
			const j = rev[i];
			if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
		}
		for (let size = 2; size <= n; size <<= 1) {
			const half = size >> 1; const step = n / size;
			for (let i = 0; i < n; i += size) {
				for (let j = 0, k = 0; j < half; j++, k += step) {
					const wr = this.cos[k]; const wi = inv ? this.sin[k] : -this.sin[k];
					const a = i + j; const b = a + half;
					const xr = re[b] * wr - im[b] * wi; const xi = re[b] * wi + im[b] * wr;
					re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
				}
			}
		}
	}

	fft2(re, im, inv) {
		const M = this.M; const tr = this.tr; const ti = this.ti;
		for (let y = 0; y < M; y++) {
			const o = y * M;
			for (let x = 0; x < M; x++) { tr[x] = re[o + x]; ti[x] = im[o + x]; }
			this.fft1(tr, ti, inv);
			for (let x = 0; x < M; x++) { re[o + x] = tr[x]; im[o + x] = ti[x]; }
		}
		for (let x = 0; x < M; x++) {
			for (let y = 0; y < M; y++) { tr[y] = re[y * M + x]; ti[y] = im[y * M + x]; }
			this.fft1(tr, ti, inv);
			for (let y = 0; y < M; y++) { re[y * M + x] = tr[y]; im[y * M + x] = ti[y]; }
		}
		if (inv) { const s = 1 / (M * M); for (let i = 0; i < M * M; i++) { re[i] *= s; im[i] *= s; } }
	}
}

// ---------------- 磁耦合核：两 D×D 方格间 1/sqrt(r²+h²) 的平均 ----------------
const SELF0 = 4 * Math.log(1 + Math.SQRT2) - (4 / 3) * (Math.SQRT2 - 1); // 单位方格自身 <1/R>
function kernVal(p, q, h, D) {
	const dx = p * D; const dy = q * D; const r2 = dx * dx + dy * dy;
	if (Math.max(Math.abs(p), Math.abs(q)) > 5) {
		const s = r2 + h * h;
		return 1 / Math.sqrt(s) + (D * D / 12) * (r2 - 2 * h * h) / s ** 2.5;
	}
	if (p === 0 && q === 0 && h === 0) return SELF0 / D;
	const n = (Math.abs(p) <= 1 && Math.abs(q) <= 1) ? 160 : 48;
	let sum = 0;
	for (let su = -1; su <= 1; su += 2) {
		for (let sv = -1; sv <= 1; sv += 2) {
			for (let a = 0; a < n; a++) {
				const tu = (a + 0.5) / n; const u = su * tu * D; const wu = 1 - tu;
				const X = dx + u;
				for (let b = 0; b < n; b++) {
					const tv = (b + 0.5) / n; const Y = dy + sv * tv * D;
					sum += wu * (1 - tv) / Math.sqrt(X * X + Y * Y + h * h);
				}
			}
		}
	}
	return sum / (n * n);
}

function kernelFFT(fft, N, h, D) {
	const M = fft.M; const re = new Float64Array(M * M); const im = new Float64Array(M * M);
	for (let q = -N + 1; q < N; q++) {
		for (let p = -N + 1; p < N; p++) re[((q + M) % M) * M + ((p + M) % M)] = kernVal(p, q, h, D);
	}
	fft.fft2(re, im, false);
	return re; // 核对称 → 频谱为实数
}

// ---------------- 问题构建 ----------------
function buildTopology(N, cu) {
	const C = N - 1; // cells per side
	const lab = new Int32Array(C * C).fill(-2); // -2 未访问, -1 铜, >=0 非铜连通域
	let nLab = 0; const touchesBorder = [];
	const stack = [];
	for (let c = 0; c < C * C; c++) {
		if (cu[c]) { lab[c] = -1; continue; }
		if (lab[c] !== -2) continue;
		const L = nLab++; let border = false; lab[c] = L; stack.push(c);
		while (stack.length) {
			const k = stack.pop(); const i = k % C; const j = (k / C) | 0;
			if (i === 0 || j === 0 || i === C - 1 || j === C - 1) border = true;
			for (let dj = -1; dj <= 1; dj++) {
				for (let di = -1; di <= 1; di++) {
					const ii = i + di; const jj = j + dj;
					if (ii < 0 || jj < 0 || ii >= C || jj >= C) continue;
					const kk = jj * C + ii;
					if (!cu[kk] && lab[kk] === -2) { lab[kk] = L; stack.push(kk); }
				}
			}
		}
		touchesBorder.push(border);
	}
	// 组编号：外部(含接触边界的空洞) → -1；封闭空洞 → 0..G-1
	const groupOf = new Int32Array(nLab); let G = 0;
	for (let L = 0; L < nLab; L++) groupOf[L] = touchesBorder[L] ? -1 : G++;
	// 节点变量
	const nodeVar = new Int32Array(N * N); let F = 0;
	const isGroupNode = new Int32Array(N * N).fill(-1);
	for (let j = 0; j < N; j++) {
		for (let i = 0; i < N; i++) {
			let state = 'free'; let g = -1;
			for (let dj = -1; dj <= 0; dj++) {
				for (let di = -1; di <= 0; di++) {
					const ci = i + di; const cj = j + dj;
					if (ci < 0 || cj < 0 || ci >= C || cj >= C) { state = 'outer'; continue; }
					const l = lab[cj * C + ci];
					if (l >= 0) { const gg = groupOf[l]; if (gg < 0) state = 'outer'; else if (state !== 'outer') { state = 'group'; g = gg; } }
				}
			}
			const n = j * N + i;
			if (state === 'outer') nodeVar[n] = -1;
			else if (state === 'group') { isGroupNode[n] = g; nodeVar[n] = -1000 - g; }
			else nodeVar[n] = F++;
		}
	}
	for (let n = 0; n < N * N; n++) if (nodeVar[n] <= -1000) nodeVar[n] = F + (-1000 - nodeVar[n]);
	return { F, G, nodeVar, isGroupNode };
}

// DC：铜格中心电位，诺依曼边界，CG
function solveDC(N, cu, src) {
	const C = N - 1; const n = C * C;
	const phi = new Float64Array(n); const r = new Float64Array(n); const z = new Float64Array(n);
	const p = new Float64Array(n); const Ap = new Float64Array(n); const diag = new Float64Array(n);
	for (let c = 0; c < n; c++) {
		if (!cu[c]) continue; const i = c % C; const j = (c / C) | 0; let d = 0;
		if (i > 0 && cu[c - 1]) d++; if (i < C - 1 && cu[c + 1]) d++;
		if (j > 0 && cu[c - C]) d++; if (j < C - 1 && cu[c + C]) d++;
		diag[c] = d || 1;
	}
	for (const [c, I] of src) r[c] += I;
	const apply = (x, y) => {
		for (let c = 0; c < n; c++) {
			if (!cu[c]) { y[c] = 0; continue; }
			const i = c % C; const j = (c / C) | 0; let s = 0;
			if (i > 0 && cu[c - 1]) s += x[c] - x[c - 1];
			if (i < C - 1 && cu[c + 1]) s += x[c] - x[c + 1];
			if (j > 0 && cu[c - C]) s += x[c] - x[c - C];
			if (j < C - 1 && cu[c + C]) s += x[c] - x[c + C];
			y[c] = s;
		}
	};
	const bn = Math.hypot(...r); let rz = 0;
	for (let c = 0; c < n; c++) { z[c] = cu[c] ? r[c] / diag[c] : 0; p[c] = z[c]; rz += r[c] * z[c]; }
	let it = 0;
	for (; it < 20000; it++) {
		apply(p, Ap); let pAp = 0; for (let c = 0; c < n; c++) pAp += p[c] * Ap[c];
		const a = rz / pAp; let rr = 0;
		for (let c = 0; c < n; c++) { phi[c] += a * p[c]; r[c] -= a * Ap[c]; rr += r[c] * r[c]; }
		if (Math.sqrt(rr) < 1e-10 * bn) break;
		let rz2 = 0; for (let c = 0; c < n; c++) { z[c] = cu[c] ? r[c] / diag[c] : 0; rz2 += r[c] * z[c]; }
		const b = rz2 / rz; rz = rz2; for (let c = 0; c < n; c++) p[c] = z[c] + b * p[c];
	}
	// 边电流（单位 A，Rs 归一化为 1）
	const Fx = new Float64Array(N * C); const Fy = new Float64Array(C * N);
	for (let j = 0; j < C; j++) {
		for (let i = 1; i < C; i++) { const a = j * C + i - 1; const b = a + 1; if (cu[a] && cu[b]) Fx[j * N + i] = phi[a] - phi[b]; }
	}
	for (let j = 1; j < C; j++) {
		for (let i = 0; i < C; i++) { const a = (j - 1) * C + i; const b = a + C; if (cu[a] && cu[b]) Fy[j * C + i] = phi[a] - phi[b]; }
	}
	return { Fx, Fy, iters: it };
}

// 走线细丝 → 边穿越电流
function rasterTrace(N, D, segs, I, Fx, Fy) {
	const C = N - 1;
	for (const [x1, y1, x2, y2] of segs) {
		const sx = Math.sign(x2 - x1); const sy = Math.sign(y2 - y1);
		const ia = Math.ceil(Math.min(x1, x2) / D); const ib = Math.floor(Math.max(x1, x2) / D);
		for (let i = ia; i <= ib; i++) {
			if (i <= 0 || i >= N - 1 || x1 === x2) continue;
			const t = (i * D - x1) / (x2 - x1); const y = y1 + t * (y2 - y1); const j = Math.floor(y / D);
			if (j >= 0 && j < C) Fx[j * N + i] += I * sx;
		}
		const ja = Math.ceil(Math.min(y1, y2) / D); const jb = Math.floor(Math.max(y1, y2) / D);
		for (let j = ja; j <= jb; j++) {
			if (j <= 0 || j >= N - 1 || y1 === y2) continue;
			const t = (j * D - y1) / (y2 - y1); const x = x1 + t * (x2 - x1); const i = Math.floor(x / D);
			if (i >= 0 && i < C) Fy[j * C + i] += I * sy;
		}
	}
}

function circulation(N, Fx, Fy, out) {
	const C = N - 1;
	for (let j = 0; j < N; j++) {
		for (let i = 0; i < N; i++) {
			let g = 0;
			if (i < C) g += Fy[j * C + i];
			if (j < C) g -= Fx[j * N + i];
			if (i > 0) g -= Fy[j * C + i - 1];
			if (j > 0) g += Fx[(j - 1) * N + i];
			out[j * N + i] = g;
		}
	}
	return out;
}

// ---------------- MQS 求解 ----------------
// eta = Rs/(w*c0)，c0 = mu0*D²/4π；eta=0 为高频(纯电感)极限
function solveMQS(ctx, top, bvec, eta, tol = 1e-6) {
	const { N, fft, Shat } = ctx; const M = fft.M;
	const { F, G, nodeVar } = top; const nx = F + G;
	const cplx = eta !== 0;
	const re = new Float64Array(M * M); const im = new Float64Array(M * M);
	// x 为复数：实部/虚部分开
	const xr = new Float64Array(nx); const xi = new Float64Array(nx);
	const applyA = (pr, pi, yr, yi) => {
		re.fill(0); im.fill(0);
		for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) { const v = nodeVar[j * N + i]; if (v >= 0) { re[j * M + i] = pr[v]; im[j * M + i] = pi[v]; } }
		// 电阻项需要 L*psi（实空间 5 点）
		let Lr; let Li;
		if (cplx) {
			Lr = new Float64Array(N * N); Li = new Float64Array(N * N);
			for (let j = 1; j < N - 1; j++) {
				for (let i = 1; i < N - 1; i++) {
					const k = j * M + i;
					Lr[j * N + i] = 4 * re[k] - re[k - 1] - re[k + 1] - re[k - M] - re[k + M];
					Li[j * N + i] = 4 * im[k] - im[k - 1] - im[k + 1] - im[k - M] - im[k + M];
				}
			}
		}
		fft.fft2(re, im, false);
		for (let k = 0; k < M * M; k++) { re[k] *= Shat[k]; im[k] *= Shat[k]; }
		fft.fft2(re, im, true);
		yr.fill(0); yi.fill(0);
		for (let j = 0; j < N; j++) {
			for (let i = 0; i < N; i++) {
				const v = nodeVar[j * N + i]; if (v < 0) continue;
				let ar = re[j * M + i]; let ai = im[j * M + i];
				if (cplx) { ar += eta * Li[j * N + i]; ai -= eta * Lr[j * N + i]; } // (S - j*eta*L) psi
				yr[v] += ar; yi[v] += ai;
			}
		}
	};
	// Jacobi 预条件：对角元
	const dg = ctx.diag(top, eta);
	const br = bvec; const bi = new Float64Array(nx);
	const rr = Float64Array.from(br); const ri = new Float64Array(nx);
	const zr = new Float64Array(nx); const zi = new Float64Array(nx);
	const pr = new Float64Array(nx); const pi = new Float64Array(nx);
	const qr = new Float64Array(nx); const qi = new Float64Array(nx);
	const precond = () => { for (let k = 0; k < nx; k++) { const dr = dg.r[k]; const di = dg.i[k]; const den = dr * dr + di * di; zr[k] = (rr[k] * dr + ri[k] * di) / den; zi[k] = (ri[k] * dr - rr[k] * di) / den; } };
	precond(); pr.set(zr); pi.set(zi);
	// COCG（复对称；eta=0 时退化为实 CG）
	let rho_r = 0; let rho_i = 0; for (let k = 0; k < nx; k++) { rho_r += rr[k] * zr[k] - ri[k] * zi[k]; rho_i += rr[k] * zi[k] + ri[k] * zr[k]; }
	let bn = 0; for (let k = 0; k < nx; k++) bn += br[k] * br[k] + bi[k] * bi[k]; bn = Math.sqrt(bn);
	let it = 0; let res = 1;
	for (; it < 3000; it++) {
		applyA(pr, pi, qr, qi);
		let d_r = 0; let d_i = 0; for (let k = 0; k < nx; k++) { d_r += pr[k] * qr[k] - pi[k] * qi[k]; d_i += pr[k] * qi[k] + pi[k] * qr[k]; }
		const den = d_r * d_r + d_i * d_i; const ar = (rho_r * d_r + rho_i * d_i) / den; const ai = (rho_i * d_r - rho_r * d_i) / den;
		let rn = 0;
		for (let k = 0; k < nx; k++) {
			xr[k] += ar * pr[k] - ai * pi[k]; xi[k] += ar * pi[k] + ai * pr[k];
			rr[k] -= ar * qr[k] - ai * qi[k]; ri[k] -= ar * qi[k] + ai * qr[k];
			rn += rr[k] * rr[k] + ri[k] * ri[k];
		}
		res = Math.sqrt(rn) / bn;
		if (res < tol) break;
		precond();
		let n_r = 0; let n_i = 0; for (let k = 0; k < nx; k++) { n_r += rr[k] * zr[k] - ri[k] * zi[k]; n_i += rr[k] * zi[k] + ri[k] * zr[k]; }
		const d2 = rho_r * rho_r + rho_i * rho_i; const br_ = (n_r * rho_r + n_i * rho_i) / d2; const bi_ = (n_i * rho_r - n_r * rho_i) / d2;
		rho_r = n_r; rho_i = n_i;
		for (let k = 0; k < nx; k++) { const tr = pr[k]; const ti = pi[k]; pr[k] = zr[k] + br_ * tr - bi_ * ti; pi[k] = zi[k] + br_ * ti + bi_ * tr; }
	}
	return { xr, xi, iters: it + 1, res };
}

function makeContext(N, D) {
	const M = 2 * N; const fft = new FFT2D(M);
	const t0 = performance.now();
	const K0 = kernelFFT(fft, N, 0, D);
	const Shat = new Float64Array(M * M);
	for (let ky = 0; ky < M; ky++) for (let kx = 0; kx < M; kx++) Shat[ky * M + kx] = K0[ky * M + kx] * (4 - 2 * Math.cos(2 * Math.PI * kx / M) - 2 * Math.cos(2 * Math.PI * ky / M));
	// 实空间 S(d)，用于组对角元
	const re = Float64Array.from(Shat); const im = new Float64Array(M * M); fft.fft2(re, im, true);
	const Sreal = (dx, dy) => re[((dy + M) % M) * M + ((dx + M) % M)];
	const kTime = performance.now() - t0;
	const ctx = { N, D, M, fft, K0, Shat, Sreal, kTime, kernCache: new Map() };
	ctx.kernH = (h) => { if (!ctx.kernCache.has(h)) ctx.kernCache.set(h, kernelFFT(fft, N, h, D)); return ctx.kernCache.get(h); };
	ctx.diag = (top, eta) => {
		const nx = top.F + top.G; const r = new Float64Array(nx); const i = new Float64Array(nx);
		const s0 = Sreal(0, 0);
		const members = Array.from({ length: top.G }, () => []);
		for (let n = 0; n < N * N; n++) { const v = top.nodeVar[n]; if (v >= 0 && v < top.F) { r[v] = s0; i[v] = -eta * 4; } else if (v >= top.F) members[v - top.F].push(n); }
		for (let g = 0; g < top.G; g++) {
			const mem = members[g]; let s = 0; let lsum = 0;
			const set = new Set(mem);
			for (const a of mem) {
				const ai = a % N; const aj = (a / N) | 0;
				for (const b of mem) { const dx = (b % N) - ai; const dy = ((b / N) | 0) - aj; if (Math.abs(dx) <= 24 && Math.abs(dy) <= 24) s += Sreal(dx, dy); }
				for (const nb of [a - 1, a + 1, a - N, a + N]) if (!set.has(nb)) lsum += 1; // 组外邻边数 = 组的 L 对角
			}
			r[top.F + g] = s; i[top.F + g] = -eta * lsum;
		}
		return { r, i };
	};
	return ctx;
}

// 卷积工具：conv(核谱, 节点场)
function convolve(ctx, Khat, field) {
	const { N, M, fft } = ctx; const re = new Float64Array(M * M); const im = new Float64Array(M * M);
	for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) re[j * M + i] = field[j * N + i];
	fft.fft2(re, im, false); for (let k = 0; k < M * M; k++) { re[k] *= Khat[k]; im[k] *= Khat[k]; }
	fft.fft2(re, im, true);
	const out = new Float64Array(N * N); for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) out[j * N + i] = re[j * M + i];
	return out;
}

// 完整一次分析：返回总边电流（复数）与统计
function analyze(ctx, cu, { segs, I = 1, h, viaA, viaB, freq = Infinity, Rs = 0 }) {
	const { N, D } = ctx; const C = N - 1;
	const T = {}; let t = performance.now();
	const top = buildTopology(N, cu); T.topo = performance.now() - t; t = performance.now();
	const cellOf = ([x, y]) => Math.floor(y / D) * C + Math.floor(x / D);
	const dc = solveDC(N, cu, [[cellOf(viaB), +I], [cellOf(viaA), -I]]); T.dc = performance.now() - t; t = performance.now();
	// 外场：DC 片电流环量 + 走线环量（高度 h）
	const Gp = circulation(N, dc.Fx, dc.Fy, new Float64Array(N * N));
	const tFx = new Float64Array(N * C); const tFy = new Float64Array(C * N); rasterTrace(N, D, segs, I, tFx, tFy);
	const Gt = circulation(N, tFx, tFy, new Float64Array(N * N));
	const phiP = convolve(ctx, ctx.K0, Gp); const phiT = convolve(ctx, ctx.kernH(h), Gt);
	const b = new Float64Array(top.F + top.G);
	for (let n = 0; n < N * N; n++) { const v = top.nodeVar[n]; if (v >= 0) b[v] -= phiP[n] + phiT[n]; }
	T.rhs = performance.now() - t; t = performance.now();
	let eta = 0;
	if (Number.isFinite(freq)) { const c0 = MU0 * D * D / (4 * Math.PI); eta = Rs / (2 * Math.PI * freq * c0); }
	const sol = (freq === 0) ? { xr: new Float64Array(top.F + top.G), xi: new Float64Array(top.F + top.G), iters: 0, res: 0 } : solveMQS(ctx, top, b, eta);
	T.solve = performance.now() - t;
	// 组装总电流
	const psiR = new Float64Array(N * N); const psiI = new Float64Array(N * N);
	for (let n = 0; n < N * N; n++) { const v = top.nodeVar[n]; if (v >= 0) { psiR[n] = sol.xr[v]; psiI[n] = sol.xi[v]; } }
	const Fx = { r: new Float64Array(N * C), i: new Float64Array(N * C) }; const Fy = { r: new Float64Array(C * N), i: new Float64Array(C * N) };
	for (let j = 0; j < C; j++) for (let i = 0; i < N; i++) { const k = j * N + i; Fx.r[k] = dc.Fx[k] + psiR[(j + 1) * N + i] - psiR[j * N + i]; Fx.i[k] = psiI[(j + 1) * N + i] - psiI[j * N + i]; }
	for (let j = 0; j < N; j++) for (let i = 0; i < C; i++) { const k = j * C + i; Fy.r[k] = dc.Fy[k] + psiR[j * N + i] - psiR[j * N + i + 1]; Fy.i[k] = psiI[j * N + i] - psiI[j * N + i + 1]; }
	return { Fx, Fy, top, dcIters: dc.iters, iters: sol.iters, res: sol.res, T };
}

// ---------------- PNG 输出（|K| 对数色标） ----------------
function crc32(buf) { let c; const t = crc32.t || (crc32.t = Array.from({ length: 256 }, (_, n) => { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; })); let crc = 0xFFFFFFFF; for (const b of buf) crc = t[(crc ^ b) & 0xFF] ^ (crc >>> 8); return (crc ^ 0xFFFFFFFF) >>> 0; }
function png(w, h, rgb) {
	const raw = Buffer.alloc((w * 3 + 1) * h); for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3); }
	const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); };
	const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
	return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
function turbo(t) { t = Math.min(1, Math.max(0, t)); const r = 0.1357 + t * (4.5974 - t * (42.3277 - t * (130.5887 - t * (150.5666 - t * 58.1375)))); const g = 0.0914 + t * (2.1856 + t * (4.8052 - t * (14.0195 - t * (4.2109 + t * 2.7747)))); const b = 0.1067 + t * (12.5925 - t * (60.1097 - t * (109.0745 - t * (88.5066 - t * 26.8183)))); return [r, g, b].map((v) => Math.round(255 * Math.min(1, Math.max(0, v)))); }
function renderPanels(file, ctx, panels, scale = 2) {
	const { N } = ctx; const C = N - 1; const W = C * scale; const H = C * scale; const gap = 6;
	const totalW = panels.length * W + (panels.length - 1) * gap; const buf = Buffer.alloc(totalW * H * 3, 255);
	panels.forEach(({ res, cu, segs }, pi) => {
		const mag = new Float64Array(C * C); let mx = 0;
		for (let j = 0; j < C; j++) {
			for (let i = 0; i < C; i++) {
				const kxr = (res.Fx.r[j * ctx.N + i] + res.Fx.r[j * ctx.N + i + 1]) / 2; const kxi = (res.Fx.i[j * ctx.N + i] + res.Fx.i[j * ctx.N + i + 1]) / 2;
				const kyr = (res.Fy.r[j * C + i] + res.Fy.r[(j + 1) * C + i]) / 2; const kyi = (res.Fy.i[j * C + i] + res.Fy.i[(j + 1) * C + i]) / 2;
				const m = Math.sqrt(kxr * kxr + kxi * kxi + kyr * kyr + kyi * kyi); mag[j * C + i] = m; if (m > mx) mx = m;
			}
		}
		for (let j = 0; j < C; j++) {
			for (let i = 0; i < C; i++) {
				let col;
				if (!cu[j * C + i]) col = [40, 40, 40];
				else { const v = mag[j * C + i] / mx; col = turbo(v > 0 ? 1 + Math.log10(v) / 3 : 0); }
				for (let sy = 0; sy < scale; sy++) for (let sx = 0; sx < scale; sx++) { const X = pi * (W + gap) + i * scale + sx; const Y = (C - 1 - j) * scale + sy; const o = (Y * totalW + X) * 3; buf[o] = col[0]; buf[o + 1] = col[1]; buf[o + 2] = col[2]; }
			}
		}
		for (const [x1, y1, x2, y2] of segs) { // 走线画白色
			const n = 400; for (let s = 0; s <= n; s++) { const x = x1 + (x2 - x1) * s / n; const y = y1 + (y2 - y1) * s / n; const X = pi * (W + gap) + Math.round(x / ctx.D * scale); const Y = Math.round((C - y / ctx.D) * scale); if (X >= 0 && Y >= 0 && Y < H) { const o = (Y * totalW + X) * 3; buf[o] = 255; buf[o + 1] = 255; buf[o + 2] = 255; } }
		}
	});
	fs.writeFileSync(file, png(totalW, H, buf));
}

// ---------------- 测试 ----------------
const outDir = new URL('./out/', import.meta.url); fs.mkdirSync(outDir, { recursive: true });
const N = 128; const D = 0.05e-3; const h = 0.2e-3; // 网格 0.05mm，介质 0.2mm（≈JLC 7628 半固化片 L1-L2）
const ctx = makeContext(N, D); const C = N - 1;
console.log(`grid ${N}x${N} nodes, D=${D * 1e3}mm (${(C * D * 1e3).toFixed(2)}mm square), h=${h * 1e3}mm, kernel build ${ctx.kTime.toFixed(0)} ms`);
console.log(`self-kernel check: K(0,0,h=0)=${(ctx.Sreal(0, 0)).toExponential(4)} (S(0)); SELF0=${SELF0.toFixed(6)}`);
const yT = 3.1885e-3; const segs = [[1.0125e-3, yT, 5.3375e-3, yT]]; const viaA = [1.0125e-3, yT]; const viaB = [5.3375e-3, yT];
const solid = new Uint8Array(C * C).fill(1);

// 1) 实心平面：高频极限 vs 镜像电流解析解
const r1 = analyze(ctx, solid, { segs, h, viaA, viaB });
const iMid = Math.round(3.175e-3 / D); let tot = 0; let errMax = 0; let peakNum = 0;
const peakAna = 1 / (Math.PI * h);
for (let j = 0; j < C; j++) {
	const y = (j + 0.5) * D; const Knum = -r1.Fx.r[j * N + iMid] / D;
	// 解析式在格内取平均：(1/π)[atan((y+D/2-yT)/h)-atan((y-D/2-yT)/h)]/D
	const Kana = (Math.atan((y + D / 2 - yT) / h) - Math.atan((y - D / 2 - yT) / h)) / (Math.PI * D);
	tot += -r1.Fx.r[j * N + iMid]; errMax = Math.max(errMax, Math.abs(Knum - Kana) / peakAna); peakNum = Math.max(peakNum, Knum);
}
console.log(`[实心平面·高频] iters=${r1.iters} res=${r1.res.toExponential(1)} | 截面总回流=${tot.toFixed(4)} A (应为 1) | 峰值 数值/解析=${(peakNum / ((Math.atan(D / 2 / h) * 2) / (Math.PI * D))).toFixed(3)} | 分布最大偏差=${(errMax * 100).toFixed(2)}% of peak`);
console.log(`  耗时 ms: topo ${r1.T.topo.toFixed(1)}, DC ${r1.T.dc.toFixed(1)} (${r1.dcIters} it), RHS ${r1.T.rhs.toFixed(1)}, MQS ${r1.T.solve.toFixed(1)}`);
// 打印剖面几个点
const prof = []; for (const dy of [0, 1, 2, 4, 8, 16]) { const j = Math.floor(yT / D) + dy; const y = (j + 0.5) * D; prof.push(`${((y - yT) * 1e3).toFixed(3)}mm: 数值 ${(-r1.Fx.r[j * N + iMid] / D).toFixed(1)} / 解析 ${((Math.atan((y + D / 2 - yT) / h) - Math.atan((y - D / 2 - yT) / h)) / (Math.PI * D)).toFixed(1)} A/m`); }
console.log('  剖面: ' + prof.join(' | '));
const r1dc = analyze(ctx, solid, { segs, h, viaA, viaB, freq: 0 });
let dcUnder = 0; for (let j = 0; j < C; j++) { const y = (j + 0.5) * D; if (Math.abs(y - yT) < 3 * h) dcUnder += -r1dc.Fx.r[j * N + iMid]; }
let hfUnder = 0; for (let j = 0; j < C; j++) { const y = (j + 0.5) * D; if (Math.abs(y - yT) < 3 * h) hfUnder += -r1.Fx.r[j * N + iMid]; }
console.log(`  走线正下方 ±3h 内回流占比：DC ${(dcUnder * 100).toFixed(1)}%  vs  高频 ${(hfUnder * 100).toFixed(1)}%（解析 ${(200 / Math.PI * Math.atan(3)).toFixed(1)}%）`);

// 2) 中间频率：1oz 铜 Rs=0.49mΩ/□
const Rs = 1.72e-8 / 35e-6;
const freqs = [1e3, 1e4, 1e5, 1e6];
const fr = freqs.map((f) => { const r = analyze(ctx, solid, { segs, h, viaA, viaB, freq: f, Rs }); let u = 0; for (let j = 0; j < C; j++) { const y = (j + 0.5) * D; if (Math.abs(y - yT) < 3 * h) u += Math.hypot(r.Fx.r[j * N + iMid], r.Fx.i[j * N + iMid]); } return { f, r, u }; });
console.log('[频率扫描] ' + fr.map(({ f, r, u }) => `${f >= 1e6 ? f / 1e6 + 'MHz' : f / 1e3 + 'kHz'}: ±3h 内 ${(u * 100).toFixed(1)}% (${r.iters} it, ${r.T.solve.toFixed(0)} ms)`).join(' | '));
renderPanels(new URL('1_solid_DC_10kHz_100kHz_HF.png', outDir), ctx, [{ res: r1dc, cu: solid, segs }, { res: fr[1].r, cu: solid, segs }, { res: fr[2].r, cu: solid, segs }, { res: r1, cu: solid, segs }]);

// 3) 封闭开槽横穿走线（如一排过孔反焊盘连成的槽）
const slot = Uint8Array.from(solid); const slotEdge = Uint8Array.from(solid);
for (let j = 0; j < C; j++) {
	for (let i = 0; i < C; i++) {
		const x = (i + 0.5) * D; const y = (j + 0.5) * D;
		if (x > 3.0e-3 && x < 3.3e-3 && Math.abs(y - yT) < 1.5e-3) slot[j * C + i] = 0;
		if (x > 3.0e-3 && x < 3.3e-3 && y > yT - 1.5e-3) slotEdge[j * C + i] = 0; // 分割延伸到板边
	}
}
const r3 = analyze(ctx, slot, { segs, h, viaA, viaB }); const r3dc = analyze(ctx, slot, { segs, h, viaA, viaB, freq: 0 });
const r4 = analyze(ctx, slotEdge, { segs, h, viaA, viaB }); const r4dc = analyze(ctx, slotEdge, { segs, h, viaA, viaB, freq: 0 });
const crossTotal = (r) => { let s = 0; for (let j = 0; j < C; j++) s += -r.Fx.r[j * N + iMid]; return s; };
console.log(`[封闭开槽] 封闭孔洞组 G=${r3.top.G}, iters=${r3.iters}, MQS ${r3.T.solve.toFixed(0)} ms, 槽位截面总回流=${crossTotal(r3).toFixed(4)}`);
console.log(`[分割到板边] G=${r4.top.G}, iters=${r4.iters}, MQS ${r4.T.solve.toFixed(0)} ms, 槽位截面总回流=${crossTotal(r4).toFixed(4)}`);
renderPanels(new URL('2_slot_DC_HF__split_DC_HF.png', outDir), ctx, [{ res: r3dc, cu: slot, segs }, { res: r3, cu: slot, segs }, { res: r4dc, cu: slotEdge, segs }, { res: r4, cu: slotEdge, segs }]);

// 4) 规模/速度：N=256
for (const NN of [64, 256]) {
	const c2 = makeContext(NN, 6.35e-3 / (NN - 1)); const CC = NN - 1; const cu2 = new Uint8Array(CC * CC).fill(1);
	const rr = analyze(c2, cu2, { segs, h, viaA, viaB });
	console.log(`[规模] ${NN}x${NN}: 核 ${c2.kTime.toFixed(0)} ms, DC ${rr.T.dc.toFixed(0)} ms, MQS ${rr.T.solve.toFixed(0)} ms (${rr.iters} it)`);
}
