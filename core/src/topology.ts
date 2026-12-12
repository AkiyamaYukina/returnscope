/**
 * 平面拓扑：
 *  - 网格边"闭合"（不能过电流）的情形：两侧任一单元非铜、位于网格外框、或被比单元还窄的缝切断（cuts，见 cuts.ts）。
 *    闭合边两端节点的 ψ 必须相等，于是按闭合边对节点做并查集：含外框节点的连通组 ψ = 0；其余含闭合边的连通组
 *    （反焊盘、封闭开槽、窄缝）ψ 为待求常数 —— 孔洞内无电流，且离散方程对组求和后自动给出"绕孔磁通"条件（法拉第定律）。
 *    不碰任何闭合边的节点是自由节点。只有非铜单元时，这与"非铜单元按 8 连通分组"完全等价。
 *  - 铜单元经未切断的边 4 连通分块，用于检查 DC 回流是否有导通路径。
 */
import type { Grid } from './grid.ts';

export interface Topology {
	/** 自由节点数 */
	nFree: number;
	/** 封闭孔洞组数 */
	nGroups: number;
	/** 每个节点对应的未知量：−1 = ψ 固定为 0；[0,nFree) 自由；[nFree,nFree+nGroups) 孔洞组 */
	nodeVar: Int32Array;
	/** 每个孔洞组的节点数 */
	groupSize: Int32Array;
	/** 每个铜单元所属铜块编号，非铜为 −1 */
	cellComp: Int32Array;
	nComp: number;
}

/** 两个铜单元之间被窄缝切断的网格边（索引与 fx / fy 相同，见 grid.ts），1 = 切断 */
export interface FaceCuts {
	/** x 边 j·nx+i：竖直网格线上，隔开单元 (i−1,j) 与 (i,j) */
	cutX: Uint8Array;
	/** y 边 j·(nx−1)+i：水平网格线上，隔开单元 (i,j−1) 与 (i,j) */
	cutY: Uint8Array;
}

export function buildTopology(g: Grid, copper: Uint8Array, cuts?: FaceCuts): Topology {
	const { nx, ny } = g;
	const C = nx - 1;
	const R = ny - 1;
	const NN = nx * ny;
	const OUT = NN;
	const parent = new Int32Array(NN + 1);
	for (let k = 0; k <= NN; k++) parent[k] = k;
	const find = (a: number): number => {
		while (parent[a] !== a) {
			parent[a] = parent[parent[a]];
			a = parent[a];
		}
		return a;
	};
	const union = (a: number, b: number): void => {
		const ra = find(a);
		const rb = find(b);
		if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
	};
	const touched = new Uint8Array(NN);
	const cx = cuts?.cutX;
	const cy = cuts?.cutY;
	// x 边：节点 (i,j)–(i,j+1)
	for (let j = 0; j < R; j++) {
		for (let i = 0; i < nx; i++) {
			const a = j * nx + i;
			const b = a + nx;
			let shut = true;
			if (i === 0 || i === nx - 1) union(a, OUT);
			else shut = !copper[j * C + i - 1] || !copper[j * C + i] || (!!cx && cx[a] === 1);
			if (shut) {
				union(a, b);
				touched[a] = 1;
				touched[b] = 1;
			}
		}
	}
	// y 边：节点 (i,j)–(i+1,j)
	for (let j = 0; j < ny; j++) {
		for (let i = 0; i < C; i++) {
			const a = j * nx + i;
			const b = a + 1;
			let shut = true;
			if (j === 0 || j === ny - 1) union(a, OUT);
			else shut = !copper[(j - 1) * C + i] || !copper[j * C + i] || (!!cy && cy[j * C + i] === 1);
			if (shut) {
				union(a, b);
				touched[a] = 1;
				touched[b] = 1;
			}
		}
	}
	const rootOut = find(OUT);
	const nodeVar = new Int32Array(NN);
	const gid = new Int32Array(NN + 1).fill(-1);
	let nFree = 0;
	let nGroups = 0;
	for (let n = 0; n < NN; n++) {
		if (!touched[n]) {
			nodeVar[n] = nFree++;
			continue;
		}
		const r = find(n);
		if (r === rootOut) {
			nodeVar[n] = -1;
			continue;
		}
		if (gid[r] < 0) gid[r] = nGroups++;
		nodeVar[n] = -2 - gid[r];
	}
	const groupSize = new Int32Array(nGroups);
	for (let n = 0; n < NN; n++) {
		if (nodeVar[n] <= -2) {
			const gg = -2 - nodeVar[n];
			nodeVar[n] = nFree + gg;
			groupSize[gg]++;
		}
	}

	// 铜块：经未切断的边 4 连通
	const cellComp = new Int32Array(C * R).fill(-1);
	const stack: number[] = [];
	let nComp = 0;
	for (let c = 0; c < C * R; c++) {
		if (!copper[c] || cellComp[c] >= 0) continue;
		const id = nComp++;
		cellComp[c] = id;
		stack.push(c);
		while (stack.length) {
			const k = stack.pop() as number;
			const i = k % C;
			const j = (k - i) / C;
			const visit = (n: number): void => {
				if (copper[n] && cellComp[n] < 0) {
					cellComp[n] = id;
					stack.push(n);
				}
			};
			if (i > 0 && !(cx && cx[j * nx + i])) visit(k - 1);
			if (i < C - 1 && !(cx && cx[j * nx + i + 1])) visit(k + 1);
			if (j > 0 && !(cy && cy[j * C + i])) visit(k - C);
			if (j < R - 1 && !(cy && cy[(j + 1) * C + i])) visit(k + C);
		}
	}
	return { nFree, nGroups, nodeVar, groupSize, cellComp, nComp };
}
