/**
 * 二维基 2 复数 FFT（行优先存储 index = y * mx + x）。
 * 支持输入/输出行裁剪：非周期卷积时数据只占前 ny 行，可跳过全零行的变换。
 */

interface Tables {
	n: number;
	rev: Uint32Array;
	cos: Float64Array;
	sin: Float64Array;
}

function isPow2(n: number): boolean {
	return n > 0 && (n & (n - 1)) === 0;
}

export function nextPow2(n: number): number {
	let p = 1;
	while (p < n) p <<= 1;
	return p;
}

function makeTables(n: number): Tables {
	const bits = Math.round(Math.log2(n));
	const rev = new Uint32Array(n);
	for (let i = 0; i < n; i++) {
		let r = 0;
		let x = i;
		for (let b = 0; b < bits; b++) {
			r = (r << 1) | (x & 1);
			x >>= 1;
		}
		rev[i] = r;
	}
	const half = Math.max(1, n >> 1);
	const cos = new Float64Array(half);
	const sin = new Float64Array(half);
	for (let i = 0; i < half; i++) {
		cos[i] = Math.cos((2 * Math.PI * i) / n);
		sin[i] = Math.sin((2 * Math.PI * i) / n);
	}
	return { n, rev, cos, sin };
}

/** 原位一维 FFT，作用于 re/im 的 [off, off+n) 区间（连续存储）。 */
function fft1(re: Float64Array, im: Float64Array, off: number, t: Tables, inverse: boolean): void {
	const n = t.n;
	const rev = t.rev;
	for (let i = 0; i < n; i++) {
		const j = rev[i];
		if (j > i) {
			const a = off + i;
			const b = off + j;
			let tmp = re[a];
			re[a] = re[b];
			re[b] = tmp;
			tmp = im[a];
			im[a] = im[b];
			im[b] = tmp;
		}
	}
	const cos = t.cos;
	const sin = t.sin;
	const sgn = inverse ? 1 : -1;
	for (let size = 2; size <= n; size <<= 1) {
		const half = size >> 1;
		const step = n / size;
		for (let i = 0; i < n; i += size) {
			for (let j = 0, k = 0; j < half; j++, k += step) {
				const wr = cos[k];
				const wi = sgn * sin[k];
				const a = off + i + j;
				const b = a + half;
				const xr = re[b] * wr - im[b] * wi;
				const xi = re[b] * wi + im[b] * wr;
				re[b] = re[a] - xr;
				im[b] = im[a] - xi;
				re[a] += xr;
				im[a] += xi;
			}
		}
	}
}

export class FFT2D {
	readonly mx: number;
	readonly my: number;
	readonly size: number;
	private readonly tx: Tables;
	private readonly ty: Tables;
	private readonly colRe: Float64Array;
	private readonly colIm: Float64Array;

	constructor(mx: number, my: number) {
		if (!isPow2(mx) || !isPow2(my)) throw new Error(`FFT 尺寸必须为 2 的幂：${mx}x${my}`);
		this.mx = mx;
		this.my = my;
		this.size = mx * my;
		this.tx = makeTables(mx);
		this.ty = makeTables(my);
		this.colRe = new Float64Array(my);
		this.colIm = new Float64Array(my);
	}

	/** 正变换；rowsWithData 之后的行视为全零（跳过行变换）。 */
	forward(re: Float64Array, im: Float64Array, rowsWithData: number = this.my): void {
		const { mx, my } = this;
		for (let y = 0; y < rowsWithData; y++) fft1(re, im, y * mx, this.tx, false);
		this.columns(re, im, false);
		void my;
	}

	/** 逆变换（含 1/(mx·my) 归一化）；只计算并归一化前 rowsNeeded 行。 */
	inverse(re: Float64Array, im: Float64Array, rowsNeeded: number = this.my): void {
		const { mx } = this;
		this.columns(re, im, true);
		const s = 1 / this.size;
		for (let y = 0; y < rowsNeeded; y++) {
			const off = y * mx;
			fft1(re, im, off, this.tx, true);
			for (let x = 0; x < mx; x++) {
				re[off + x] *= s;
				im[off + x] *= s;
			}
		}
	}

	private columns(re: Float64Array, im: Float64Array, inverse: boolean): void {
		const { mx, my } = this;
		const cr = this.colRe;
		const ci = this.colIm;
		for (let x = 0; x < mx; x++) {
			for (let y = 0, k = x; y < my; y++, k += mx) {
				cr[y] = re[k];
				ci[y] = im[k];
			}
			fft1(cr, ci, 0, this.ty, inverse);
			for (let y = 0, k = x; y < my; y++, k += mx) {
				re[k] = cr[y];
				im[k] = ci[y];
			}
		}
	}
}
