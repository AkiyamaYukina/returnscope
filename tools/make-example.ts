/** 生成仓库里的示例工程 examples/回流实验室示例板.epru（内置示例板导出成专业版工程日志）。用法：node tools/make-example.ts */
import fs from 'node:fs';
import { demoBoard } from '../core/src/demo.ts';
import { boardToProjectLog } from '../core/src/epro.ts';
fs.writeFileSync(new URL('../examples/回流实验室示例板.epru', import.meta.url), boardToProjectLog(demoBoard()));
console.log('已生成 examples/回流实验室示例板.epru');
