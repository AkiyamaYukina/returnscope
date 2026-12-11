/**
 * 网格约定（单位：米）
 *  - 节点 (i,j)：i∈[0,nx)，j∈[0,ny)，坐标 (x0+i·d, y0+j·d)，索引 j·nx+i
 *  - 单元 (i,j)：i∈[0,nx−1)，j∈[0,ny−1)，索引 j·(nx−1)+i
 *  - x 边 fx(i,j)：竖直网格线 x=x0+i·d 上、节点 (i,j)→(i,j+1) 之间的边，存"沿 +x 穿过该边的电流"(A)，
 *    索引 j·nx+i（j<ny−1）。它隔开单元 (i−1,j) 与 (i,j)。
 *  - y 边 fy(i,j)：水平网格线 y=y0+j·d 上、节点 (i,j)→(i+1,j) 之间的边，存"沿 +y 穿过该边的电流"(A)，
 *    索引 j·(nx−1)+i（i<nx−1）。它隔开单元 (i,j−1) 与 (i,j)。
 *  - 流函数 ψ 在节点上：fx(i,j) = ψ(i,j+1) − ψ(i,j)，fy(i,j) = ψ(i,j) − ψ(i+1,j)
 */

export interface Grid {
	x0: number;
	y0: number;
	d: number;
	nx: number;
	ny: number;
}

export function makeGrid(xmin: number, ymin: number, xmax: number, ymax: number, d: number): Grid {
	const nx = Math.max(3, Math.ceil((xmax - xmin) / d) + 1);
	const ny = Math.max(3, Math.ceil((ymax - ymin) / d) + 1);
	return { x0: xmin, y0: ymin, d, nx, ny };
}

export const cellCount = (g: Grid): number => (g.nx - 1) * (g.ny - 1);
export const nodeCount = (g: Grid): number => g.nx * g.ny;
export const fxCount = (g: Grid): number => g.nx * (g.ny - 1);
export const fyCount = (g: Grid): number => (g.nx - 1) * g.ny;

/** 点所在单元，越界返回 −1 */
export function cellAt(g: Grid, x: number, y: number): number {
	const i = Math.floor((x - g.x0) / g.d);
	const j = Math.floor((y - g.y0) / g.d);
	if (i < 0 || j < 0 || i >= g.nx - 1 || j >= g.ny - 1) return -1;
	return j * (g.nx - 1) + i;
}

export function cellCenter(g: Grid, c: number): [number, number] {
	const C = g.nx - 1;
	const i = c % C;
	const j = (c - i) / C;
	return [g.x0 + (i + 0.5) * g.d, g.y0 + (j + 0.5) * g.d];
}

/**
 * 节点环量 Γ(i,j) = fy(i,j) − fx(i,j) − fy(i−1,j) + fx(i,j−1)
 * （绕节点对偶单元逆时针的电流环量，等于 −d²·∇²ψ 的离散形式）
 */
export function circulation(g: Grid, fx: Float64Array, fy: Float64Array, out?: Float64Array): Float64Array {
	const { nx, ny } = g;
	const C = nx - 1;
	const res = out ?? new Float64Array(nx * ny);
	for (let j = 0; j < ny; j++) {
		for (let i = 0; i < nx; i++) {
			let s = 0;
			if (i < C) s += fy[j * C + i];
			if (j < ny - 1) s -= fx[j * nx + i];
			if (i > 0) s -= fy[j * C + i - 1];
			if (j > 0) s += fx[(j - 1) * nx + i];
			res[j * nx + i] = s;
		}
	}
	return res;
}

/**
 * 把一条细丝电流路径（折线，points = [x0,y0,x1,y1,...]）记为网格边上的穿越电流。
 * 采用半开区间计数，折线顶点恰在网格线上时不重复计数。
 */
export function rasterizeFilament(
	g: Grid,
	points: ArrayLike<number>,
	current: number,
	fx: Float64Array,
	fy: Float64Array,
): void {
	const { x0, y0, d, nx, ny } = g;
	const C = nx - 1;
	for (let k = 0; k + 3 < points.length; k += 2) {
		const xa = points[k];
		const ya = points[k + 1];
		const xb = points[k + 2];
		const yb = points[k + 3];
		// 竖直网格线（x 边）
		if (xb !== xa) {
			const lo = Math.min(xa, xb);
			const hi = Math.max(xa, xb);
			const sgn = xb > xa ? 1 : -1;
			const i0 = Math.floor((lo - x0) / d) + 1;
			const i1 = Math.floor((hi - x0) / d);
			for (let i = Math.max(i0, 0); i <= Math.min(i1, nx - 1); i++) {
				const X = x0 + i * d;
				const y = ya + ((X - xa) * (yb - ya)) / (xb - xa);
				const j = Math.floor((y - y0) / d);
				if (j >= 0 && j < ny - 1) fx[j * nx + i] += sgn * current;
			}
		}
		// 水平网格线（y 边）
		if (yb !== ya) {
			const lo = Math.min(ya, yb);
			const hi = Math.max(ya, yb);
			const sgn = yb > ya ? 1 : -1;
			const j0 = Math.floor((lo - y0) / d) + 1;
			const j1 = Math.floor((hi - y0) / d);
			for (let j = Math.max(j0, 0); j <= Math.min(j1, ny - 1); j++) {
				const Y = y0 + j * d;
				const x = xa + ((Y - ya) * (xb - xa)) / (yb - ya);
				const i = Math.floor((x - x0) / d);
				if (i >= 0 && i < C) fy[j * C + i] += sgn * current;
			}
		}
	}
}

/** 单元中心的面电流密度 (A/m)：取左右 x 边、上下 y 边的平均 */
export function cellDensity(
	g: Grid,
	fx: Float64Array,
	fy: Float64Array,
	outX: Float64Array,
	outY: Float64Array,
): void {
	const { nx, ny, d } = g;
	const C = nx - 1;
	const inv = 1 / (2 * d);
	for (let j = 0; j < ny - 1; j++) {
		for (let i = 0; i < C; i++) {
			outX[j * C + i] = (fx[j * nx + i] + fx[j * nx + i + 1]) * inv;
			outY[j * C + i] = (fy[j * C + i] + fy[(j + 1) * C + i]) * inv;
		}
	}
}
