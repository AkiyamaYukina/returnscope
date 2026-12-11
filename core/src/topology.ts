/**
 * 平面拓扑：
 *  - 非铜单元按 8 连通分组；接触网格边界（板外）的组 ψ = 0，其余封闭孔洞（反焊盘、封闭开槽）ψ 为待求常数
 *    —— 孔洞内无电流，且离散方程对组求和后自动给出"绕孔磁通"条件（法拉第定律）。
 *  - 铜单元按 4 连通分块，用于检查 DC 回流是否有导通路径。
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

export function buildTopology(g: Grid, copper: Uint8Array): Topology {
	const { nx, ny } = g;
	const C = nx - 1;
	const R = ny - 1;
	const nCells = C * R;
	// 非铜单元 8 连通标记
	const lab = new Int32Array(nCells).fill(-2);
	const stack: number[] = [];
	const borderOfLabel: boolean[] = [];
	let nLab = 0;
	for (let c = 0; c < nCells; c++) {
		if (copper[c]) {
			lab[c] = -1;
			continue;
		}
		if (lab[c] !== -2) continue;
		const L = nLab++;
		let border = false;
		lab[c] = L;
		stack.push(c);
		while (stack.length) {
			const k = stack.pop() as number;
			const i = k % C;
			const j = (k - i) / C;
			if (i === 0 || j === 0 || i === C - 1 || j === R - 1) border = true;
			for (let dj = -1; dj <= 1; dj++) {
				const jj = j + dj;
				if (jj < 0 || jj >= R) continue;
				for (let di = -1; di <= 1; di++) {
					const ii = i + di;
					if (ii < 0 || ii >= C) continue;
					const kk = jj * C + ii;
					if (!copper[kk] && lab[kk] === -2) {
						lab[kk] = L;
						stack.push(kk);
					}
				}
			}
		}
		borderOfLabel.push(border);
	}
	const groupOfLabel = new Int32Array(nLab);
	let nGroups = 0;
	for (let L = 0; L < nLab; L++) groupOfLabel[L] = borderOfLabel[L] ? -1 : nGroups++;

	// 节点变量
	const nodeVar = new Int32Array(nx * ny);
	let nFree = 0;
	const groupNodeTag = new Int32Array(nx * ny).fill(-1);
	for (let j = 0; j < ny; j++) {
		for (let i = 0; i < nx; i++) {
			let outer = false;
			let grp = -1;
			for (let dj = -1; dj <= 0; dj++) {
				for (let di = -1; di <= 0; di++) {
					const ci = i + di;
					const cj = j + dj;
					if (ci < 0 || cj < 0 || ci >= C || cj >= R) {
						outer = true;
						continue;
					}
					const l = lab[cj * C + ci];
					if (l >= 0) {
						const gg = groupOfLabel[l];
						if (gg < 0) outer = true;
						else grp = gg;
					}
				}
			}
			const n = j * nx + i;
			if (outer) nodeVar[n] = -1;
			else if (grp >= 0) {
				nodeVar[n] = -1;
				groupNodeTag[n] = grp;
			}
			else nodeVar[n] = nFree++;
		}
	}
	const groupSize = new Int32Array(nGroups);
	for (let n = 0; n < nx * ny; n++) {
		const gg = groupNodeTag[n];
		if (gg >= 0) {
			nodeVar[n] = nFree + gg;
			groupSize[gg]++;
		}
	}

	// 铜块 4 连通
	const cellComp = new Int32Array(nCells).fill(-1);
	let nComp = 0;
	for (let c = 0; c < nCells; c++) {
		if (!copper[c] || cellComp[c] >= 0) continue;
		const id = nComp++;
		cellComp[c] = id;
		stack.push(c);
		while (stack.length) {
			const k = stack.pop() as number;
			const i = k % C;
			const j = (k - i) / C;
			if (i > 0 && copper[k - 1] && cellComp[k - 1] < 0) {
				cellComp[k - 1] = id;
				stack.push(k - 1);
			}
			if (i < C - 1 && copper[k + 1] && cellComp[k + 1] < 0) {
				cellComp[k + 1] = id;
				stack.push(k + 1);
			}
			if (j > 0 && copper[k - C] && cellComp[k - C] < 0) {
				cellComp[k - C] = id;
				stack.push(k - C);
			}
			if (j < R - 1 && copper[k + C] && cellComp[k + C] < 0) {
				cellComp[k + C] = id;
				stack.push(k + C);
			}
		}
	}
	return { nFree, nGroups, nodeVar, groupSize, cellComp, nComp };
}
