/**
 * 读 zip（.epro2 工程就是 zip）：只支持存储与 deflate 两种压缩，够用；不引入第三方依赖。
 */
import { inflateRawSync } from 'node:zlib';

export interface ZipEntry {
	name: string;
	size: number;
	read: () => Buffer;
}

export function readZip(buf: Buffer): ZipEntry[] {
	// 中央目录结束记录：从尾部往前找签名 0x06054b50
	let eocd = -1;
	for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
		if (buf.readUInt32LE(i) === 0x06054b50) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) throw new Error('不是 zip 文件（.epro2 工程应是 zip 压缩包）');
	const count = buf.readUInt16LE(eocd + 10);
	let p = buf.readUInt32LE(eocd + 16);
	const out: ZipEntry[] = [];
	for (let k = 0; k < count; k++) {
		if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip 中央目录损坏');
		const flags = buf.readUInt16LE(p + 8);
		const method = buf.readUInt16LE(p + 10);
		const csize = buf.readUInt32LE(p + 20);
		const usize = buf.readUInt32LE(p + 24);
		const nlen = buf.readUInt16LE(p + 28);
		const elen = buf.readUInt16LE(p + 30);
		const clen = buf.readUInt16LE(p + 32);
		const local = buf.readUInt32LE(p + 42);
		const name = buf.subarray(p + 46, p + 46 + nlen).toString(flags & 0x800 ? 'utf8' : 'latin1');
		p += 46 + nlen + elen + clen;
		out.push({
			name,
			size: usize,
			read: () => {
				const ln = buf.readUInt16LE(local + 26);
				const le = buf.readUInt16LE(local + 28);
				const data = buf.subarray(local + 30 + ln + le, local + 30 + ln + le + csize);
				if (method === 0) return Buffer.from(data);
				if (method === 8) return inflateRawSync(data);
				throw new Error(`不支持的 zip 压缩方式 ${method}：${name}`);
			},
		});
	}
	return out;
}
