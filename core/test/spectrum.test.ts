/**
 * 辐射估算的谐波谱与 CISPR 32 B 类限值对照
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_WAVE, emissionSpectrum, spectrumSvg, spectrumVerdict } from '../src/spectrum.ts';
import { cispr32ClassB3m } from '../src/metrics.ts';
import { analyzeNet } from '../src/analyze.ts';
import { demoBoard } from '../src/demo.ts';

test('谐波谱：方波谐波幅度、随频率的斜率、限值阶梯、允许电流', () => {
	// 上升沿极快的方波：奇次谐波 2·ipk/(nπ)，偶次为零
	const ideal = emissionSpectrum({ deltaLnH: 1 }, { f0: 10e6, tr: 1e-15, ipk: 1e-3 });
	const h = (n: number) => ideal.lines.find((l) => l.n === n);
	assert.ok(Math.abs(h(3)!.current / (2e-3 / (3 * Math.PI)) - 1) < 1e-6);
	assert.equal(h(4), undefined, '方波没有偶次谐波');
	// 共模辐射 ∝ f²·I，I ∝ 1/n：每十倍频 +20 dB（3 次到 9 次 +20·log10(3)）
	assert.ok(Math.abs(h(9)!.e - h(3)!.e - 20 * Math.log10(3)) < 1e-6);
	// 上升沿 1 ns：拐点 1/(π·tr) ≈ 318 MHz 以上包络按 1/n² 下降，辐射不再增长
	const slow = emissionSpectrum({ deltaLnH: 1 }, { f0: 10e6, tr: 1e-9, ipk: 1e-3 });
	const peak = slow.lines.reduce((a, b) => (b.e > a.e ? b : a));
	console.log(`  10 MHz 方波、上升 1 ns：辐射最强在 ${(peak.f / 1e6).toFixed(0)} MHz（${peak.e.toFixed(1)} dBμV/m），1 GHz 附近 ${slow.lines.at(-1)!.e.toFixed(1)} dBμV/m`);
	assert.ok(peak.f > 150e6 && peak.f < 500e6, '最强谐波在上升沿拐点附近');
	assert.deepEqual([cispr32ClassB3m(30e6), cispr32ClassB3m(230e6), cispr32ClassB3m(231e6), cispr32ClassB3m(1e9)], [40, 40, 47, 47]);
	// 按算出的允许电流重算，最差一处正好压线
	const s = emissionSpectrum({ deltaLnH: 1.5, loopAreaMm2: 8 });
	const again = emissionSpectrum({ deltaLnH: 1.5, loopAreaMm2: 8 }, { ...DEFAULT_WAVE, ipk: s.maxIpk! });
	assert.ok(Math.abs(again.worst!.margin) < 1e-9);
});

test('示例板 CLK：跨开槽时谐波超出 B 类限值，缩短开槽后远低于限值', () => {
	const before = analyzeNet(demoBoard(), 'CLK').metrics;
	const after = analyzeNet(demoBoard({ shortenSlot: true }), 'CLK').metrics;
	const a = emissionSpectrum(before);
	const b = emissionSpectrum(after);
	console.log(`  改前：${spectrumVerdict(a)}`);
	console.log(`  改后：${spectrumVerdict(b)}`);
	assert.ok(a.worst!.margin > 0, '1 mA、50 MHz 方波就超限');
	assert.ok(a.worst!.cm! > a.worst!.dm! + 20, '超限由线缆共模主导');
	assert.ok(b.worst!.margin < -30, '改后余量 > 30 dB');
	const svg = spectrumSvg(a);
	assert.ok(!/NaN|Infinity|undefined/.test(svg), '图里不应有非法数值');
	assert.equal((svg.match(/class="sp-pt"/g) ?? []).length, a.lines.length, '谐波不密时每一次都画成可悬停的点（1–19 次奇次谐波）');
	assert.match(svg, /超限 \d+\.\d dB/);
	assert.match(svg, /B 类限值/);
});
