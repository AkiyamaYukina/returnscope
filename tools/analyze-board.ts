/** 开发工具：对一份板模型 JSON 跑全网络回流分析。用法：node tools/analyze-board.ts <board.json> [网络1,网络2] [最大节点数] */
import fs from 'node:fs';
import { analyzeNet, listSignalNets } from '../core/src/analyze.ts';
const board = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const nets = listSignalNets(board);
const pick = process.argv[3] ? process.argv[3].split(',') : nets;
const rows = [];
const t0 = performance.now();
for (const n of pick) {
	const t = performance.now();
	try {
		const r = analyzeNet(board, n, { maxNodes: Number(process.argv[4] ?? 96) });
		rows.push({ net: n, ok: r.ok, dL: r.metrics.deltaLnH, area: r.metrics.loopAreaMm2, len: r.metrics.traceLengthMm, detour: r.metrics.detourMm, grid: `${r.grid.nx}x${r.grid.ny}@${r.grid.d.toFixed(3)}`, it: r.solve.iterations, ms: performance.now() - t, refs: r.refs.map((x) => `${x.layer}>${x.refs.map((y) => `${y.layerId}:${y.net}(${(y.coverage * 100).toFixed(0)}%)`).join('+')}`).join(' '), issues: r.issues.map((i) => `${i.kind}/${i.severity[0]}`).join(','), warn: r.warnings.join('|') });
	}
	catch (e) {
		rows.push({ net: n, ok: false, err: String((e as Error).stack ?? e).slice(0, 300), ms: performance.now() - t });
	}
}
for (const r of rows) console.log(r.err ? `${r.net}: ERROR ${r.err}` : `${r.net.padEnd(16)} ${r.ok ? 'ok ' : 'NO '} ΔL ${r.dL === undefined ? '  —  ' : r.dL.toFixed(2).padStart(6)} nH  面积 ${(r.area ?? 0).toFixed(1).padStart(6)}  长 ${r.len.toFixed(1).padStart(6)}  绕 ${r.detour.toFixed(1).padStart(6)}  ${r.grid.padEnd(16)} ${String(r.it).padStart(4)}it ${r.ms.toFixed(0).padStart(5)}ms  [${r.refs}]  ${r.issues}  ${r.warn}`);
console.log(`共 ${rows.length} 个网络，${((performance.now() - t0) / 1000).toFixed(1)} s；失败 ${rows.filter((r) => r.err).length}，不可解 ${rows.filter((r) => !r.err && !r.ok).length}`);
