/**
 * 直流（最小电阻路径）解：铜单元中心电位，单元间单位电导，诺依曼边界。
 * 返回各网格边上的电流（A）。均匀铜皮下电流分布与方阻无关。
 */
import type { Grid } from './grid.ts';
import type { Topology, FaceCuts } from './topology.ts';

export interface DcSource {
	/** 注入单元索引 */
	cell: number;
	/** 注入电流（A），流入平面为正 */
	current: number;
}

export interface DcResult {
	fx: Float64Array;
	fy: Float64Array;
	iterations: number;
	ok: boolean;
	/** 'source-not-on-copper' | 'disconnected' */
	error?: string;
	/** 每个铜块的净注入（A），用于诊断"源与汇不在同一铜块" */
	imbalance?: number[];
}

export function solveDc(
	g: Grid,
	copper: Uint8Array,
	topo: Topology,
	sources: DcSource[],
	tol = 1e-10,
	maxIter = 100000,
	cuts?: FaceCuts,
): DcResult {
	const { nx, ny } = g;
	const C = nx - 1;
	const R = ny - 1;
	const n = C * R;
	const fx = new Float64Array(nx * R);
	const fy = new Float64Array(C * ny);
	const b = new Float64Array(n);
	const compSum = new Float64Array(topo.nComp);
	let total = 0;
	for (const s of sources) {
		if (s.current === 0) continue;
		if (s.cell < 0 || s.cell >= n || !copper[s.cell]) {
			return { fx, fy, iterations: 0, ok: false, error: 'source-not-on-copper' };
		}
		b[s.cell] += s.current;
		compSum[topo.cellComp[s.cell]] += s.current;
		total += Math.abs(s.current);
	}
	if (total === 0) return { fx, fy, iterations: 0, ok: true };
	for (let k = 0; k < topo.nComp; k++) {
		if (Math.abs(compSum[k]) > 1e-9 * total) {
			return { fx, fy, iterations: 0, ok: false, error: 'disconnected', imbalance: Array.from(compSum) };
		}
	}

	// 邻接位掩码：1 左 2 右 4 下 8 上（被窄缝切断的边不相邻）
	const cx = cuts?.cutX;
	const cy = cuts?.cutY;
	const nb = new Uint8Array(n);
	const deg = new Float64Array(n);
	for (let c = 0; c < n; c++) {
		if (!copper[c]) continue;
		const i = c % C;
		const j = (c - i) / C;
		let m = 0;
		let k = 0;
		if (i > 0 && copper[c - 1] && !(cx && cx[j * nx + i])) {
			m |= 1;
			k++;
		}
		if (i < C - 1 && copper[c + 1] && !(cx && cx[j * nx + i + 1])) {
			m |= 2;
			k++;
		}
		if (j > 0 && copper[c - C] && !(cy && cy[j * C + i])) {
			m |= 4;
			k++;
		}
		if (j < R - 1 && copper[c + C] && !(cy && cy[(j + 1) * C + i])) {
			m |= 8;
			k++;
		}
		nb[c] = m;
		deg[c] = k || 1;
	}
	const apply = (x: Float64Array, y: Float64Array): void => {
		for (let c = 0; c < n; c++) {
			const m = nb[c];
			if (!copper[c]) {
				y[c] = 0;
				continue;
			}
			const xc = x[c];
			let s = 0;
			if (m & 1) s += xc - x[c - 1];
			if (m & 2) s += xc - x[c + 1];
			if (m & 4) s += xc - x[c - C];
			if (m & 8) s += xc - x[c + C];
			y[c] = s;
		}
	};
	const phi = new Float64Array(n);
	const r = Float64Array.from(b);
	const z = new Float64Array(n);
	const p = new Float64Array(n);
	const Ap = new Float64Array(n);
	let bn = 0;
	for (let c = 0; c < n; c++) bn += b[c] * b[c];
	bn = Math.sqrt(bn);
	let rz = 0;
	for (let c = 0; c < n; c++) {
		z[c] = copper[c] ? r[c] / deg[c] : 0;
		p[c] = z[c];
		rz += r[c] * z[c];
	}
	let it = 0;
	for (; it < maxIter; it++) {
		apply(p, Ap);
		let pAp = 0;
		for (let c = 0; c < n; c++) pAp += p[c] * Ap[c];
		if (pAp === 0) break;
		const a = rz / pAp;
		let rr = 0;
		for (let c = 0; c < n; c++) {
			phi[c] += a * p[c];
			r[c] -= a * Ap[c];
			rr += r[c] * r[c];
		}
		if (Math.sqrt(rr) <= tol * bn) break;
		let rz2 = 0;
		for (let c = 0; c < n; c++) {
			z[c] = copper[c] ? r[c] / deg[c] : 0;
			rz2 += r[c] * z[c];
		}
		const beta = rz2 / rz;
		rz = rz2;
		for (let c = 0; c < n; c++) p[c] = z[c] + beta * p[c];
	}
	for (let j = 0; j < R; j++) {
		for (let i = 1; i < C; i++) {
			const a = j * C + i - 1;
			if (copper[a] && copper[a + 1] && !(cx && cx[j * nx + i])) fx[j * nx + i] = phi[a] - phi[a + 1];
		}
	}
	for (let j = 1; j < R; j++) {
		for (let i = 0; i < C; i++) {
			const a = (j - 1) * C + i;
			if (copper[a] && copper[a + C] && !(cy && cy[j * C + i])) fy[j * C + i] = phi[a] - phi[a + C];
		}
	}
	return { fx, fy, iterations: it + 1, ok: true };
}
