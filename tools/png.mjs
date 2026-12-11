// 极简 RGBA PNG 编码器（Node）
import zlib from 'node:zlib';

let table;
function crc32(buf) {
	table ??= Array.from({ length: 256 }, (_, n) => {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
		return c >>> 0;
	});
	let crc = 0xFFFFFFFF;
	for (const b of buf) crc = table[(crc ^ b) & 0xFF] ^ (crc >>> 8);
	return (crc ^ 0xFFFFFFFF) >>> 0;
}

/** rgba: Uint8Array(w*h*4)，行序自上而下 */
export function encodePng(w, h, rgba) {
	const raw = Buffer.alloc((w * 4 + 1) * h);
	for (let y = 0; y < h; y++) {
		raw[y * (w * 4 + 1)] = 0;
		Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
	}
	const chunk = (type, data) => {
		const len = Buffer.alloc(4);
		len.writeUInt32BE(data.length);
		const td = Buffer.concat([Buffer.from(type), data]);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(td));
		return Buffer.concat([len, td, crc]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(w, 0);
	ihdr.writeUInt32BE(h, 4);
	ihdr[8] = 8;
	ihdr[9] = 6;
	return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/** 解码 8 位、非隔行的 RGB / RGBA PNG，返回 { w, h, rgba } */
export function decodePng(buf) {
	let p = 8;
	let w = 0;
	let h = 0;
	let ct = 6;
	const idat = [];
	while (p < buf.length) {
		const len = buf.readUInt32BE(p);
		const type = buf.toString('ascii', p + 4, p + 8);
		const data = buf.subarray(p + 8, p + 8 + len);
		if (type === 'IHDR') {
			w = data.readUInt32BE(0);
			h = data.readUInt32BE(4);
			ct = data[9];
			if (data[8] !== 8 || (ct !== 2 && ct !== 6) || data[12] !== 0) throw new Error('只支持 8 位非隔行 RGB/RGBA PNG');
		}
		if (type === 'IDAT') idat.push(data);
		p += 12 + len;
	}
	const bpp = ct === 6 ? 4 : 3;
	const raw = zlib.inflateSync(Buffer.concat(idat));
	const stride = w * bpp + 1;
	const img = Buffer.alloc(w * h * bpp);
	for (let y = 0; y < h; y++) {
		const f = raw[y * stride];
		const row = y * w * bpp;
		for (let x = 0; x < w * bpp; x++) {
			const cur = raw[y * stride + 1 + x];
			const a = x >= bpp ? img[row + x - bpp] : 0;
			const b = y > 0 ? img[row - w * bpp + x] : 0;
			const c = x >= bpp && y > 0 ? img[row - w * bpp + x - bpp] : 0;
			let v;
			if (f === 0) v = cur;
			else if (f === 1) v = cur + a;
			else if (f === 2) v = cur + b;
			else if (f === 3) v = cur + ((a + b) >> 1);
			else {
				const pp = a + b - c;
				const pa = Math.abs(pp - a);
				const pb = Math.abs(pp - b);
				const pc = Math.abs(pp - c);
				v = cur + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
			}
			img[row + x] = v & 255;
		}
	}
	const rgba = new Uint8Array(w * h * 4);
	for (let i = 0; i < w * h; i++) {
		rgba[i * 4] = img[i * bpp];
		rgba[i * 4 + 1] = img[i * bpp + 1];
		rgba[i * 4 + 2] = img[i * bpp + 2];
		rgba[i * 4 + 3] = bpp === 4 ? img[i * bpp + 3] : 255;
	}
	return { w, h, rgba };
}
