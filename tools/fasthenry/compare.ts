/**
 * 与 FastHenry（MIT 的三维准静态电感提取器，业界常用的参考解）对照附加电感 ΔL。
 *
 * 几何与 core/test/metrics.test.ts 的案例 6 相同：6.35 mm 见方、35 μm 厚的铜平面，走线离平面 0.2 mm、长 4.33 mm，
 * 三种平面：实心、走线下方横穿一条 0.3 × 3 mm 的封闭开槽、同样的槽一直开到板边。
 * FastHenry 侧：平面按均匀网格离散（-n 控制每边段数），走线为 0.05 mm 宽的导体，末端竖直连到平面，端口在起点；
 * 取 1 GHz（感性极限已经达到）的 Im(Z)/ω 为环路电感。两种平面相减，走线自感、竖直段都抵消，得到 ΔL。
 * 本工具侧：同一几何用 MQS 面电流求解器（高频极限）算平面电感项之差。
 *
 * 用法：node tools/fasthenry/compare.ts --fasthenry <fasthenry 可执行文件> [-n 127] [--out .cache/fasthenry] [--check 5]
 *   --check p：任一 ΔL 与 FastHenry 相差超过 p% 时以退出码 1 结束（CI 用）
 * FastHenry 不随仓库分发：源码见 https://github.com/ediloren/FastHenry2 （master 分支，Windows 下可用 MSVC 编译，见 README）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { SolverContext, solve } from '../../core/src/solver.ts';
import { planeInductanceTerm } from '../../core/src/metrics.ts';
import { microstripScene, slotMask, splitToEdgeMask, MM } from '../../core/test/fixtures.ts';

const args = process.argv.slice(2);
const opt = (k: string, d?: string): string | undefined => {
	const i = args.indexOf(k);
	return i >= 0 ? args[i + 1] : d;
};
const exe = opt('--fasthenry', process.env.FASTHENRY);
const N = Number(opt('-n', '127'));
const out = path.resolve(opt('--out', '.cache/fasthenry')!);
if (!exe) {
	console.error('需要 --fasthenry <可执行文件路径>（或环境变量 FASTHENRY）');
	process.exit(2);
}

const size = 6.35;
const h = 0.2;
const base = microstripScene({ h: h * MM });
const yT = base.yT / MM;
const [xa, , xb] = base.paths[0].points.map((v) => v / MM);
const FREQ = 1e9;

interface Case {
	key: string;
	name: string;
	/** FastHenry 开孔（mm）：节点落在矩形内即删除，矩形取比槽各收半格，删出来的缝宽与槽宽一致 */
	holes: Array<[number, number, number, number]>;
	mask?: (x: number, y: number) => boolean;
}
const pitch = size / N;
const shrink = (x0: number, x1: number): [number, number] => [x0 + pitch / 2, x1 - pitch / 2];
const cases: Case[] = [
	{ key: 'solid', name: '实心平面', holes: [] },
	{ key: 'slot', name: '封闭开槽 0.3 × 3 mm', holes: [[...shrink(3.0, 3.3), ...shrink(yT - 1.5, yT + 1.5)] as [number, number, number, number]].map(([a, b, c, d]) => [a, c, b, d]), mask: slotMask(base.yT) },
	// 开孔矩形的角必须落在平面内：上边界取在板边上，最上一排节点也删掉，槽才真正通到板边
	{ key: 'split', name: '开槽通到板边', holes: [[...shrink(3.0, 3.3), yT - 1.5 + pitch / 2, size] as [number, number, number, number]].map(([a, b, c, d]) => [a, c, b, d]), mask: splitToEdgeMask(base.yT) },
];

function inp(c: Case): string {
	const f = (v: number): string => v.toFixed(5);
	return [
		`* 回流透视 ΔL 对照：${c.key}`,
		'.units mm',
		'.default sigma=5.8e4 nhinc=1 nwinc=1',
		`g1 x1=0 y1=0 z1=0 x2=${f(size)} y2=0 z2=0 x3=${f(size)} y3=${f(size)} z3=0 thick=0.035 seg1=${N} seg2=${N}`,
		...c.holes.map(([x0, y0, x1, y1]) => `+ hole rect (${f(x0)},${f(y0)},0,${f(x1)},${f(y1)},0)`),
		`+ nGA (${f(xa)},${f(yT)},0)`,
		`+ nGB (${f(xb)},${f(yT)},0)`,
		`nTA x=${f(xa)} y=${f(yT)} z=${f(h)}`,
		`nTB x=${f(xb)} y=${f(yT)} z=${f(h)}`,
		`Etr nTA nTB w=0.05 h=0.02`,
		// 末端竖直段：从走线落到平面上 nGB 所在的节点（节点名不分大小写，且必须以 N 开头）
		`nVB x=${f(xb)} y=${f(yT)} z=0.0175`,
		`Ev nTB nVB w=0.05 h=0.05 wx=1 wy=0 wz=0`,
		'.equiv nVB nGB',
		'.external nTA nGA',
		`.freq fmin=${FREQ} fmax=${FREQ} ndec=1`,
		'.end',
		'',
	].join('\n');
}

/** Zc.mat 里最后一个频点的 1×1 阻抗 → 电感（H） */
function inductance(file: string): number {
	const txt = fs.readFileSync(file, 'utf8');
	const m = [...txt.matchAll(/Impedance matrix for frequency = ([\d.e+-]+)\s+1 x 1\s+([\d.e+-]+)\s+([+-][\d.e+-]+)j/g)].at(-1);
	if (!m) throw new Error(`读不出阻抗：${file}`);
	return Number(m[3]) / (2 * Math.PI * Number(m[1]));
}

const ctx = new SolverContext(base.grid);
const lTrace = planeInductanceTerm(ctx, [], base.paths, 1);
const ours = (mask?: Case['mask']): number => {
	const sc = microstripScene({ h: h * MM, mask });
	const r = solve(ctx, sc.planes, sc.paths, { freq: Infinity });
	return planeInductanceTerm(ctx, r.planes, sc.paths, 1) - lTrace;
};

fs.mkdirSync(out, { recursive: true });
const rows: Array<{ key: string; name: string; fh: number; ours: number; ms: number }> = [];
for (const c of cases) {
	const dir = path.join(out, `${c.key}-n${N}`);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'case.inp'), inp(c));
	const t = Date.now();
	execFileSync(exe, ['case.inp'], { cwd: dir, stdio: 'ignore', timeout: 3600_000 });
	rows.push({ key: c.key, name: c.name, fh: inductance(path.join(dir, 'Zc.mat')), ours: ours(c.mask), ms: Date.now() - t });
	console.error(`  ${c.name}：FastHenry ${(rows.at(-1)!.ms / 1000).toFixed(1)} s`);
}
const solid = rows[0];
const nH = (v: number): string => (v * 1e9).toFixed(3);
const lines = [
	`FastHenry 平面网格 ${N} × ${N}（${(pitch * 1000).toFixed(0)} μm），${FREQ / 1e9} GHz；本工具 ${base.grid.nx - 1} × ${base.grid.ny - 1} 网格（${(base.grid.d / MM * 1000).toFixed(0)} μm），高频极限`,
	'',
	'| 平面 | FastHenry 环路电感 (nH) | FastHenry ΔL (nH) | 本工具 ΔL (nH) | 相差 |',
	'|---|---|---|---|---|',
	...rows.map((r) => {
		const dFh = r.fh - solid.fh;
		const dUs = r.ours - solid.ours;
		return `| ${r.name} | ${nH(r.fh)} | ${r === solid ? '—' : nH(dFh)} | ${r === solid ? '—' : nH(dUs)} | ${r === solid ? '—' : `${((dUs / dFh - 1) * 100).toFixed(1)}%`} |`;
	}),
];
console.log(lines.join('\n'));
fs.writeFileSync(path.join(out, `result-n${N}.json`), JSON.stringify({ N, freq: FREQ, rows }, null, 1));
const limit = opt('--check');
if (limit !== undefined) {
	const worst = Math.max(...rows.slice(1).map((r) => Math.abs((r.ours - solid.ours) / (r.fh - solid.fh) - 1) * 100));
	if (worst > Number(limit)) {
		console.error(`ΔL 与 FastHenry 最多相差 ${worst.toFixed(1)}%，超过 ${limit}%`);
		process.exit(1);
	}
}
