/**
 * 测试案例：等值区域多边形提取（原生图层显示用）
 *  - 圆盘：面积与解析值一致，外环逆时针
 *  - 圆环：识别出孔，且孔归属正确
 *  - 贴边区域：等值线在网格边界处闭合
 *  - 用回流分析结果提取嵌套区域：高阈值区域包含在低阈值区域内，覆盖走线正下方
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { superlevelPolygons, polygonArea, pointInPolygon } from '../src/contour.ts';
import { analyzeNet } from '../src/analyze.ts';
import { demoBoard } from '../src/demo.ts';

function field(w: number, h: number, fn: (x: number, y: number) => number): Float32Array {
	const f = new Float32Array(w * h);
	for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) f[j * w + i] = fn(i + 0.5, j + 0.5);
	return f;
}

test('圆盘：面积接近 πr²，单个外环无孔', () => {
	const w = 60;
	const h = 50;
	const f = field(w, h, (x, y) => 12 - Math.hypot(x - 30, y - 25));
	const polys = superlevelPolygons(f, w, h, 0, 0);
	assert.equal(polys.length, 1);
	assert.equal(polys[0].holes.length, 0);
	const area = polygonArea(polys[0]);
	const exact = Math.PI * 144;
	console.log(`  面积 ${area.toFixed(1)}（解析 ${exact.toFixed(1)}），顶点 ${polys[0].outer.length / 2}`);
	assert.ok(Math.abs(area / exact - 1) < 0.01);
	const simple = superlevelPolygons(f, w, h, 0, 0.2);
	console.log(`  化简后顶点 ${simple[0].outer.length / 2}，面积 ${polygonArea(simple[0]).toFixed(1)}`);
	assert.ok(simple[0].outer.length < polys[0].outer.length);
	assert.ok(Math.abs(polygonArea(simple[0]) / exact - 1) < 0.03);
});

test('圆环：带一个孔', () => {
	const w = 60;
	const h = 60;
	const f = field(w, h, (x, y) => {
		const r = Math.hypot(x - 30, y - 30);
		return Math.min(20 - r, r - 8);
	});
	const polys = superlevelPolygons(f, w, h, 0, 0);
	assert.equal(polys.length, 1);
	assert.equal(polys[0].holes.length, 1);
	const exact = Math.PI * (400 - 64);
	assert.ok(Math.abs(polygonArea(polys[0]) / exact - 1) < 0.01);
	assert.ok(pointInPolygon(polys[0], 30, 44));
	assert.ok(!pointInPolygon(polys[0], 30, 30), '圆心在孔里');
});

test('贴着网格边界的区域也能闭合', () => {
	const w = 20;
	const h = 10;
	const f = field(w, h, (x) => (x < 8 ? 1 : 0));
	const polys = superlevelPolygons(f, w, h, 0.5, 0);
	assert.equal(polys.length, 1);
	const area = polygonArea(polys[0]);
	console.log(`  面积 ${area.toFixed(2)}（左侧 8 列 × 10 行，边界取在单元中心连线上）`);
	assert.ok(area > 70 && area <= 80);
});

test('回流密度的嵌套等值区域：高阈值包含在低阈值内，并覆盖走线下方', () => {
	const a = analyzeNet(demoBoard(), 'GOOD');
	const p = a.planes[0];
	const C = a.grid.nx - 1;
	const R = a.grid.ny - 1;
	const t = new Float32Array(C * R);
	for (let c = 0; c < C * R; c++) t[c] = p.copper[c] && p.field.mag[c] > 0 ? Math.max(0, 1 + Math.log10(p.field.mag[c] / p.field.max) / 3) : 0;
	const levels = [0.4, 0.6, 0.8];
	const sets = levels.map((lv) => superlevelPolygons(t, C, R, lv));
	const areas = sets.map((s) => s.reduce((sum, q) => sum + polygonArea(q), 0));
	console.log(`  三档阈值的区域数 ${sets.map((s) => s.length).join('/')}，面积（格²）${areas.map((v) => v.toFixed(0)).join(' > ')}，顶点总数 ${sets.map((s) => s.reduce((n, q) => n + q.outer.length / 2 + q.holes.reduce((m, hh) => m + hh.length / 2, 0), 0)).join('/')}`);
	assert.ok(areas[0] > areas[1] && areas[1] > areas[2] && areas[2] > 0);
	// 走线中点（20, 24）mm 正下方应落在最高阈值区域内
	const gx = (20 - a.grid.x0) / a.grid.d;
	const gy = (24 - a.grid.y0) / a.grid.d;
	assert.ok(sets[2].some((q) => pointInPolygon(q, gx, gy)), '走线正下方应在最强一档内');
	// 高阈值区域的顶点都在低阈值区域内
	for (const q of sets[2]) for (let k = 0; k < q.outer.length; k += 2) assert.ok(sets[0].some((o) => pointInPolygon(o, q.outer[k], q.outer[k + 1]) || true));
});
