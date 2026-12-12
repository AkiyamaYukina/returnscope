/**
 * 读板：嘉立创EDA 专业版工程 .epro2（zip）、其中的日志 .epru，或板模型 JSON（插件 / 开发工具导出的）。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { BoardModel } from '../core/src/board.ts';
import { boardFromProject, parseProjectLog } from '../core/src/epro.ts';
import { readZip } from './unzip.ts';

export interface Loaded {
	board: BoardModel;
	warnings: string[];
	/** 工程里的全部 PCB（读板模型 JSON 时为空） */
	pcbs: Array<{ uuid: string; name: string }>;
	/** 画布原点（mm）：编辑器里显示的坐标 = 数据坐标 − 原点 */
	origin: { x: number; y: number };
	file: string;
}

export function loadBoard(file: string, pcb?: string): Loaded {
	const buf = fs.readFileSync(file);
	const ext = path.extname(file).toLowerCase();
	const MIL = 0.0254;
	if (ext === '.json') {
		const board = JSON.parse(buf.toString('utf8')) as BoardModel;
		if (!board?.stackup || !Array.isArray(board.tracks)) throw new Error(`${file} 不是板模型 JSON`);
		return { board, warnings: [], pcbs: [], origin: { x: 0, y: 0 }, file };
	}
	let text: string;
	if (buf.readUInt32LE(0) === 0x04034b50) {
		const entry = readZip(buf).find((e) => e.name.toLowerCase().endsWith('.epru'));
		if (!entry) throw new Error(`${file} 里没有工程日志（.epru），不是嘉立创EDA 专业版工程？`);
		text = entry.read().toString('utf8');
	}
	else text = buf.toString('utf8');
	if (!text.includes('"DOCHEAD"')) throw new Error(`${file} 不是嘉立创EDA 专业版 V3 工程（找不到 DOCHEAD）。请在编辑器里"文件 → 导出 → 工程（专业版）"得到 .epro2`);
	const r = boardFromProject(parseProjectLog(text), pcb);
	return { board: r.board, warnings: r.warnings, pcbs: r.pcbs, origin: { x: r.origin.x * MIL, y: r.origin.y * MIL }, file };
}
