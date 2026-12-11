/**
 * 把一次回流分析渲染成一张带透明通道的位图（彩色查看模式用）：
 * turbo 色标热力图（弱电流处透明）+ 带方向箭头的流线 + 本网络走线描边 + 回流注入/转移点 + 问题编号。
 * 位图的左上角对应分析区域的 (x0, y0 + 高)，一个像素 = 1/pxPerMm 毫米。
 */
import type { NetAnalysis } from '../../../core/src/analyze.ts';
import { heatBitmap, buildStreamlines, SEV_COLOR } from '../shared/viz.ts';

export interface OsdImage {
	canvas: HTMLCanvasElement;
	/** 左上角（mm，Y 向上坐标系里是 y 最大的一边） */
	x: number;
	yTop: number;
	widthMm: number;
	heightMm: number;
	pxPerMm: number;
}

export interface PaintOptions {
	/** 位图长边最多多少像素 */
	maxPixels?: number;
	streams?: boolean;
	markers?: boolean;
}

export function paintOsdImage(a: NetAnalysis, plane: number, opts: PaintOptions = {}): OsdImage | null {
	if (!a.grid.nx || !a.planes[plane]) return null;
	const g = a.grid;
	const w = (g.nx - 1) * g.d;
	const h = (g.ny - 1) * g.d;
	const maxPx = opts.maxPixels ?? 1280;
	const s = Math.max(6, Math.min(30, maxPx / Math.max(w, h)));
	const W = Math.max(8, Math.ceil(w * s));
	const H = Math.max(8, Math.ceil(h * s));
	const cv = document.createElement('canvas');
	cv.width = W;
	cv.height = H;
	const ctx = cv.getContext('2d')!;
	const X = (xmm: number): number => (xmm - g.x0) * s;
	const Y = (ymm: number): number => (g.y0 + h - ymm) * s;
	// 线宽等随分辨率缩放（以 12 px/mm 为基准）
	const k = Math.max(0.7, s / 12);

	const bm = heatBitmap(a, plane, 'osd');
	if (bm) {
		const src = document.createElement('canvas');
		src.width = bm.w;
		src.height = bm.h;
		const sg = src.getContext('2d')!;
		const img = sg.createImageData(bm.w, bm.h);
		img.data.set(bm.data);
		sg.putImageData(img, 0, 0);
		ctx.imageSmoothingEnabled = true;
		ctx.imageSmoothingQuality = 'high';
		ctx.drawImage(src, 0, 0, W, H);
	}

	if (opts.streams !== false) {
		ctx.lineCap = 'round';
		ctx.lineJoin = 'round';
		const spacing = 46 * k;
		for (const st of buildStreamlines(a, plane, 200)) {
			const strength = Math.min(1, 1 + Math.log10(st.s) / 2);
			const n = st.pts.length / 2;
			ctx.beginPath();
			ctx.moveTo(X(st.pts[0]), Y(st.pts[1]));
			for (let i = 1; i < n; i++) ctx.lineTo(X(st.pts[2 * i]), Y(st.pts[2 * i + 1]));
			ctx.strokeStyle = `rgba(0,0,0,${(0.3 * strength).toFixed(2)})`;
			ctx.lineWidth = 2.4 * k;
			ctx.stroke();
			ctx.strokeStyle = `rgba(255,255,255,${(0.3 + 0.55 * strength).toFixed(2)})`;
			ctx.lineWidth = 1.1 * k;
			ctx.stroke();
			// 方向箭头：沿流线每隔一段画一个小三角，指向电流方向
			let acc = spacing * 0.5;
			for (let i = 1; i < n; i++) {
				const x1 = X(st.pts[2 * i - 2]);
				const y1 = Y(st.pts[2 * i - 1]);
				const x2 = X(st.pts[2 * i]);
				const y2 = Y(st.pts[2 * i + 1]);
				const seg = Math.hypot(x2 - x1, y2 - y1);
				acc += seg;
				if (acc < spacing || seg === 0) continue;
				acc = 0;
				const ang = Math.atan2(y2 - y1, x2 - x1);
				const r = 3.6 * k;
				ctx.beginPath();
				ctx.moveTo(x2 + r * Math.cos(ang), y2 + r * Math.sin(ang));
				ctx.lineTo(x2 + r * Math.cos(ang + 2.5), y2 + r * Math.sin(ang + 2.5));
				ctx.lineTo(x2 + r * Math.cos(ang - 2.5), y2 + r * Math.sin(ang - 2.5));
				ctx.closePath();
				ctx.fillStyle = `rgba(255,255,255,${(0.45 + 0.5 * strength).toFixed(2)})`;
				ctx.fill();
				ctx.strokeStyle = 'rgba(0,0,0,0.35)';
				ctx.lineWidth = 0.6 * k;
				ctx.stroke();
			}
		}
	}

	if (opts.markers !== false) {
		// 本网络走线：白色细描边，标出"信号在哪"
		ctx.strokeStyle = 'rgba(255,255,255,0.95)';
		ctx.lineWidth = 1.3 * k;
		ctx.lineCap = 'round';
		for (const t of a.traces) {
			if (!t.current) continue;
			ctx.beginPath();
			ctx.moveTo(X(t.x1), Y(t.y1));
			ctx.lineTo(X(t.x2), Y(t.y2));
			ctx.stroke();
		}
		// 回流注入点（青）/ 换层转移点（绿）
		const pl = a.planes[plane];
		for (const src of a.sources) {
			if (src.layerId !== pl.layerId) continue;
			const r = Math.max(4, 7 * Math.sqrt(Math.min(1, Math.abs(src.current)))) * k;
			ctx.beginPath();
			ctx.arc(X(src.x), Y(src.y), r, 0, Math.PI * 2);
			ctx.strokeStyle = 'rgba(0,0,0,0.5)';
			ctx.lineWidth = 3.4 * k;
			ctx.stroke();
			ctx.strokeStyle = src.kind === 'transfer' ? '#2ed573' : '#70f0ff';
			ctx.lineWidth = 2 * k;
			ctx.stroke();
		}
		// 问题编号（与控制条里的列表编号一致）
		a.issues.forEach((iss, i) => {
			if (iss.severity === 'low') return;
			const px = X(iss.x);
			const py = Y(iss.y);
			ctx.beginPath();
			ctx.arc(px, py, 9 * k, 0, Math.PI * 2);
			ctx.fillStyle = SEV_COLOR[iss.severity];
			ctx.fill();
			ctx.strokeStyle = 'rgba(0,0,0,0.65)';
			ctx.lineWidth = 1.2 * k;
			ctx.stroke();
			ctx.fillStyle = '#111';
			ctx.font = `bold ${Math.round(11 * k)}px system-ui, sans-serif`;
			ctx.textAlign = 'center';
			ctx.textBaseline = 'middle';
			ctx.fillText(String(i + 1), px, py + 0.5 * k);
		});
	}
	return { canvas: cv, x: g.x0, yTop: g.y0 + h, widthMm: w, heightMm: h, pxPerMm: s };
}
