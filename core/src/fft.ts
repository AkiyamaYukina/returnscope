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

	/**
	 * 列方向 FFT：对所有列同时做同一蝶形（整行运算），内存连续访问；
	 * 比逐列跨步拷贝快数倍（剖析显示列变换曾占总耗时 44%）。
	 */
	private columns(re: Float64Array, im: Float64Array, inverse: boolean): void {
		const { mx, my } = this;
		const t = this.ty;
		const rev = t.rev;
		for (let y = 0; y < my; y++) {
			const r = rev[y];
			if (r <= y) continue;
			const a = y * mx;
			const b = r * mx;
			for (let x = 0; x < mx; x++) {
				let tmp = re[a + x];
				re[a + x] = re[b + x];
				re[b + x] = tmp;
				tmp = im[a + x];
				im[a + x] = im[b + x];
				im[b + x] = tmp;
			}
		}
		const sgn = inverse ? 1 : -1;
		for (let size = 2; size <= my; size <<= 1) {
			const half = size >> 1;
			const step = my / size;
			for (let i = 0; i < my; i += size) {
				for (let j = 0, k = 0; j < half; j++, k += step) {
					const wr = t.cos[k];
					const wi = sgn * t.sin[k];
					const a = (i + j) * mx;
					const b = a + half * mx;
					if (k === 0) {
						for (let x = 0; x < mx; x++) {
							const xr = re[b + x];
							const xi = im[b + x];
							re[b + x] = re[a + x] - xr;
							im[b + x] = im[a + x] - xi;
							re[a + x] += xr;
							im[a + x] += xi;
						}
						continue;
					}
					for (let x = 0; x < mx; x++) {
						const br = re[b + x];
						const bi = im[b + x];
						const xr = br * wr - bi * wi;
						const xi = br * wi + bi * wr;
						re[b + x] = re[a + x] - xr;
						im[b + x] = im[a + x] - xi;
						re[a + x] += xr;
						im[a + x] += xi;
					}
				}
			}
		}
	}
}
