/** 测试用的解析几何：实心平面、横穿开槽、分割到板边、微带/带状线 */
import { type Grid, makeGrid, cellAt } from '../src/grid.ts';
import type { PlaneInput, CurrentPath } from '../src/solver.ts';

export const MM = 1e-3;

export interface Scene {
	grid: Grid;
	planes: PlaneInput[];
	paths: CurrentPath[];
	/** 走线所在 y（m） */
	yT: number;
	/** 截面列（x 边列号），用于取剖面 */
	iMid: number;
}

/** 6.35 mm 见方、0.05 mm 网格、走线高 h 的单平面微带场景 */
export function microstripScene(opts: { h?: number; d?: number; size?: number; mask?: (x: number, y: number) => boolean } = {}): Scene {
	const h = opts.h ?? 0.2 * MM;
	const d = opts.d ?? 0.05 * MM;
	const size = opts.size ?? 6.35 * MM;
	const grid = makeGrid(0, 0, size, size, d);
	const C = grid.nx - 1;
	const R = grid.ny - 1;
	const copper = new Uint8Array(C * R);
	for (let j = 0; j < R; j++) {
		for (let i = 0; i < C; i++) {
			const x = (i + 0.5) * d;
			const y = (j + 0.5) * d;
			copper[j * C + i] = opts.mask ? (opts.mask(x, y) ? 1 : 0) : 1;
		}
	}
	const yT = size / 2 + 0.0135 * MM;
	const xa = 1.0125 * MM;
	const xb = size - 1.0125 * MM;
	const planes: PlaneInput[] = [
		{
			z: 0,
			copper,
			thickness: 35e-6,
			sources: [
				{ cell: cellAt(grid, xb, yT), current: 1 },
				{ cell: cellAt(grid, xa, yT), current: -1 },
			],
			label: 'L2',
		},
	];
	const paths: CurrentPath[] = [{ z: h, current: 1, points: [xa, yT, xb, yT] }];
	return { grid, planes, paths, yT, iMid: Math.round(size / 2 / d) };
}

/** 横穿走线的封闭开槽（x∈[3.0,3.3]mm，|y−yT|<1.5mm） */
export function slotMask(yT: number): (x: number, y: number) => boolean {
	return (x, y) => !(x > 3.0 * MM && x < 3.3 * MM && Math.abs(y - yT) < 1.5 * MM);
}

/** 分割线从走线下方 1.5mm 处一直延伸到上板边 */
export function splitToEdgeMask(yT: number): (x: number, y: number) => boolean {
	return (x, y) => !(x > 3.0 * MM && x < 3.3 * MM && y > yT - 1.5 * MM);
}

/** 截面 x = iMid 列上的 x 向电流剖面（A，按单元行） */
export function profileX(grid: Grid, fx: Float64Array, iMid: number): Float64Array {
	const R = grid.ny - 1;
	const out = new Float64Array(R);
	for (let j = 0; j < R; j++) out[j] = fx[j * grid.nx + iMid];
	return out;
}

/** 镜像电流解析解在单元 [y−d/2, y+d/2] 内的平均面电流密度（A/m），单位电流 */
export function imageDensityCellAvg(y: number, yT: number, h: number, d: number): number {
	return (Math.atan((y + d / 2 - yT) / h) - Math.atan((y - d / 2 - yT) / h)) / (Math.PI * d);
}
