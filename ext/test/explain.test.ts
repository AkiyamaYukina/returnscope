/**
 * 测试案例：面向新手的结论与信号分类
 *  - 按网络名粗分高速 / 低速 / 电源 / 其他
 *  - 判定规则：有严重问题为"较差"；低速信号和电源走线最高只判"一般"；ΔL 分档 0.3 / 1 / 3 nH
 *  - 经电容在地和电源层之间换层、补好电容后：判"一般"并说明这是常规做法的代价（以前判"较差"又说没发现问题）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DL_LEVEL, dlClass, fixFor, layerLabel, levelFrom, nextClass, setClassOverrides, signalClass, verdict } from '../src/shared/explain.ts';
import { demoBoard } from '../../core/src/demo.ts';
import { analyzeNet } from '../../core/src/analyze.ts';

test('信号分类：按网络名粗分', () => {
	const want: Record<string, string> = {
		DSI_CLKP: 'fast', SDIO_DAT0: 'fast', FLASH_CS: 'fast', USB_DP: 'fast', SPI_MOSI: 'fast', XTAL_IN: 'fast', CLK: 'fast',
		SYS_BOOT: 'slow', MCU_EN: 'slow', EN_DCDC: 'slow', LCD_RST: 'slow', IRQ: 'slow', STATUS_LED: 'slow', BL_PWM: 'slow', USB_CC1: 'slow',
		VBAT: 'power', '3V3': 'power', '+5V': 'power', LDO1_OUT: 'power', DC1SW: 'power', VCC_RTC: 'power',
		UART_TX: 'slow', U1_RXD: 'slow', I2C_SDA: 'slow', SCL1: 'slow', GPIO12: 'slow', ESP_IO4: 'slow',
		ETH_TXD0: 'fast', RGMII_RXD1: 'fast', USB_EN: 'slow',
		VSYNC: 'other', DATA: 'other',
	};
	for (const [net, cls] of Object.entries(want)) assert.equal(signalClass(net), cls, net);
	// 猜错了可以手动改：点类型标签依次切换，转回猜测值时去掉手动指定
	setClassOverrides({});
	assert.equal(nextClass('DATA'), 'fast');
	assert.equal(signalClass('DATA'), 'fast');
	assert.equal(levelFrom({ ok: true, high: 1, medium: 0, net: 'LED1' }), 'warn');
	setClassOverrides({ LED1: 'fast' });
	assert.equal(levelFrom({ ok: true, high: 1, medium: 0, net: 'LED1' }), 'bad', '手动改成高速后不再封顶');
	for (let k = 0; k < 4; k++) nextClass('DATA');
	setClassOverrides({});
});

test('改法带上具体数字；图层名统一成中文', () => {
	const base = { severity: 'high' as const, layer: 1, x: 0, y: 0, message: '' };
	assert.match(fixFor({ ...base, kind: 'split-crossing', detourMm: 6 }), /3\.0 mm/);
	assert.match(fixFor({ ...base, kind: 'split-crossing' }), /通到铜皮外/);
	assert.match(fixFor({ ...base, kind: 'no-return-via', distanceMm: 5.4 }), /5\.4 mm 外/);
	assert.match(fixFor({ ...base, kind: 'plane-edge', needMm: 0.63 }), /0\.6 mm/);
	assert.deepEqual(['Top Layer', 'BOTTOM', 'Inner1', 'inner layer 2', 'L2 GND', '顶层'].map(layerLabel), ['顶层', '底层', '内层1', '内层2', 'L2 GND', '顶层']);
});

test('判定：严重问题为较差，低速/电源封顶为一般', () => {
	assert.equal(levelFrom({ ok: true, high: 1, medium: 0, deltaLnH: 3, net: 'DSI_CLKP' }), 'bad');
	assert.equal(levelFrom({ ok: true, high: 1, medium: 0, deltaLnH: 3, net: 'SYS_BOOT' }), 'warn');
	assert.equal(levelFrom({ ok: true, high: 0, medium: 0, deltaLnH: 2, net: 'VBAT' }), 'warn');
	assert.equal(levelFrom({ ok: true, high: 0, medium: 1, deltaLnH: 0.1 }), 'warn');
	assert.equal(levelFrom({ ok: true, high: 0, medium: 0, deltaLnH: 0.3 }), 'ok');
	assert.equal(levelFrom({ ok: true, high: 0, medium: 0, deltaLnH: 0.05 }), 'good');
	assert.equal(levelFrom({ ok: false, high: 0, medium: 0 }), 'na');
	assert.equal(levelFrom({ ok: true, high: 0, medium: 0, deltaLnH: 2.5 }), 'warn');
	assert.equal(levelFrom({ ok: true, high: 0, medium: 0, deltaLnH: 3.2 }), 'bad');
	assert.deepEqual([0.1, 0.5, 2, 4].map(dlClass), ['good', 'ok', 'warn', 'bad']);
	assert.deepEqual(DL_LEVEL, { ok: 0.3, warn: 1, bad: 3 });
	// 示例板：CLK 跨开槽 → 较差，结论里点出"被缝挡住"；GOOD 对照 → 优秀
	const clk = verdict(analyzeNet(demoBoard(), 'CLK'));
	assert.equal(clk.level, 'bad');
	assert.match(clk.summary, /缝/);
	const good = verdict(analyzeNet(demoBoard(), 'GOOD'));
	assert.equal(good.level, 'good');
	// DATA 补好 C3 之后：没有问题卡，ΔL 来自两次经电容换层 → 一般，并说明原因
	const fixed = analyzeNet(demoBoard({ fixDataDecap: true }), 'DATA');
	const fv = verdict(fixed);
	assert.equal(fixed.issues.length, 0);
	assert.equal(fv.level, 'warn');
	assert.match(fv.summary, /电容/);
	console.log(`  CLK：${clk.label}｜${clk.summary}；GOOD：${good.label}｜${good.summary}；DATA 补电容后（ΔL ${fixed.metrics.deltaLnH!.toFixed(2)} nH）：${fv.label}｜${fv.summary}`);
});
