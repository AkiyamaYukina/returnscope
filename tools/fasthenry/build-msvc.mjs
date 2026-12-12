// 用 MSVC 编译 FastHenry 3.0（https://github.com/ediloren/FastHenry2 的 master 分支），得到命令行版 fasthenry.exe。
// 用法：node tools/fasthenry/build-msvc.mjs <FastHenry2 源码目录>
// 需要 Visual Studio（含"使用 C++ 的桌面开发"）。不定义 FOUR/FIVE 即不计时，不需要 POSIX 头文件；
// 缺的 sbrk / strncasecmp / gethostname / finite 由同目录的 compat.c 补上。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = process.argv[2];
if (!root) {
	console.error('用法：node tools/fasthenry/build-msvc.mjs <FastHenry2 源码目录>');
	process.exit(2);
}
const src = path.join(path.resolve(root), 'src', 'fasthenry');
if (!fs.existsSync(path.join(src, 'induct.c'))) {
	console.error(`找不到 ${path.join(src, 'induct.c')}`);
	process.exit(2);
}
const vswhere = path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
const vs = execFileSync(vswhere, ['-latest', '-products', '*', '-property', 'installationPath'], { encoding: 'utf8' }).trim();
const vcvars = path.join(vs, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
const main = 'induct gmres savemat_mod readGeom joelself writefastcap SetupMulti calcp SetupComputePsi mulSetup BreakupSeg Precond addgroundplane findpaths fillM cx_ludecomp parse_command_line default_opts Prec_cost hole dist_betw_fils mutual newPrecond deg_mutual barnoldi regurgitate mulGlobal mulDo mulMulti mulLocal mulMats direct uglieralloc capsolve find_nonuni_path read_tree contact'.split(' ').map((f) => path.join(src, `${f}.c`));
const sparse = 'spAllocate spBuild spFactor spOutput spSolve spUtils spCompat spFortran'.split(' ').map((f) => path.join(src, 'sparse', `${f}.c`));
const obj = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-obj-'));
const exe = path.join(here, 'fasthenry.exe');
const q = (s) => `"${s}"`;
const cl = ['cl /nologo /O2 /w /D_CRT_SECURE_NO_WARNINGS', `/I${q(src)}`, `/I${q(path.join(src, 'sparse'))}`, ...[...main, ...sparse, path.join(here, 'compat.c')].map(q), `/Fo${q(`${obj}/`)}`, `/Fe:${q(exe)}`].join(' ');
execFileSync('cmd.exe', ['/d', '/s', '/c', `"call ${q(vcvars)} >nul && ${cl}"`], { stdio: ['ignore', 'ignore', 'inherit'], windowsVerbatimArguments: true });
fs.rmSync(obj, { recursive: true, force: true });
console.log(`已生成 ${exe}`);
