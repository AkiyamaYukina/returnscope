/**
 * 测试案例：画布视图变换（叠加层对齐用）
 * 由编辑器坐标换算服务返回的两个点解出"板子 mm → 画布像素"的仿射变换：比例、平移、Y 翻转、X 镜像（翻转板子）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { xfFromPoints, sameXf, SCENE_MM } from '../src/osd/view.ts';

/** 模拟编辑器：场景坐标（10 mil）→ 画布 CSS 像素 */
function camera(pxPerMm: number, cx: number, cy: number, w: number, h: number, mirror = false) {
	return (sx: number, sy: number) => {
		const xmm = sx * SCENE_MM;
		const ymm = sy * SCENE_MM;
		return { x: w / 2 + (mirror ? -1 : 1) * (xmm - cx) * pxPerMm, y: h / 2 - (ymm - cy) * pxPerMm };
	};
}

test('视图变换：两点解出比例与平移，板子坐标落到正确像素', () => {
	for (const mirror of [false, true]) {
		const cam = camera(19.77, 90, 18, 1426, 860, mirror);
		const xf = xfFromPoints(cam(0, 0), cam(1000, 1000));
		assert.ok(xf);
		for (const [x, y] of [[57.3, 39.1], [113.5, 19.6], [90, 18]]) {
			const want = cam(x / SCENE_MM, y / SCENE_MM);
			assert.ok(Math.abs(xf.ax * x + xf.bx - want.x) < 1e-6 && Math.abs(xf.ay * y + xf.by - want.y) < 1e-6, `(${x}, ${y}) 应落在 (${want.x.toFixed(1)}, ${want.y.toFixed(1)})`);
		}
		assert.ok(xf.ay < 0, 'Y 向上的板子坐标在屏幕上向下翻转');
		assert.equal(xf.ax < 0, mirror, '翻转板子时 X 镜像');
	}
	assert.equal(xfFromPoints({ x: 1, y: 1 }, { x: 1, y: 1 }), null, '退化（比例为 0）应返回 null');
	assert.equal(xfFromPoints({ x: NaN, y: 0 }, { x: 1, y: 1 }), null);
	const a = xfFromPoints({ x: 0, y: 0 }, { x: 100, y: -100 });
	assert.ok(sameXf(a, xfFromPoints({ x: 0, y: 0 }, { x: 100, y: -100 })));
	assert.ok(!sameXf(a, xfFromPoints({ x: 0.5, y: 0 }, { x: 100.5, y: -100 })));
});
