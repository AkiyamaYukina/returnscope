/**
 * 测试案例：面向新手的结论与信号分类
 *  - 按网络名粗分高速 / 低速 / 电源 / 其他
 *  - 判定规则：有严重问题为"较差"；低速信号和电源走线最高只判"一般"
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { levelFrom, signalClass, verdict } from '../src/shared/explain.ts';
import { demoBoard } from '../../core/src/demo.ts';
import { analyzeNet } from '../../core/src/analyze.ts';

test('信号分类：按网络名粗分', () => {
	const want: Record<string, string> = {
		DSI_CLKP: 'fast', SDIO_DAT0: 'fast', FLASH_CS: 'fast', USB_DP: 'fast', SPI_MOSI: 'fast', XTAL_IN: 'fast', CLK: 'fast',
		SYS_BOOT: 'slow', MCU_EN: 'slow', EN_DCDC: 'slow', LCD_RST: 'slow', IRQ: 'slow', STATUS_LED: 'slow', BL_PWM: 'slow', USB_CC1: 'slow',
		VBAT: 'power', '3V3': 'power', '+5V': 'power', LDO1_OUT: 'power', DC1SW: 'power', VCC_RTC: 'power',
		GPIO12: 'other', UART_TX: 'other', VSYNC: 'other', DATA: 'other',
	};
	for (const [net, cls] of Object.entries(want)) assert.equal(signalClass(net), cls, net);
});

test('判定：严重问题为较差，低速/电源封顶为一般', () => {
	assert.equal(levelFrom({ ok: true, high: 1, medium: 0, deltaLnH: 3, net: 'DSI_CLKP' }), 'bad');
	assert.equal(levelFrom({ ok: true, high: 1, medium: 0, deltaLnH: 3, net: 'SYS_BOOT' }), 'warn');
	assert.equal(levelFrom({ ok: true, high: 0, medium: 0, deltaLnH: 2, net: 'VBAT' }), 'warn');
	assert.equal(levelFrom({ ok: true, high: 0, medium: 1, deltaLnH: 0.1 }), 'warn');
	assert.equal(levelFrom({ ok: true, high: 0, medium: 0, deltaLnH: 0.3 }), 'ok');
	assert.equal(levelFrom({ ok: true, high: 0, medium: 0, deltaLnH: 0.05 }), 'good');
	assert.equal(levelFrom({ ok: false, high: 0, medium: 0 }), 'na');
	// 示例板：CLK 跨开槽 → 较差，结论里点出"被缝挡住"；GOOD 对照 → 优秀
	const clk = verdict(analyzeNet(demoBoard(), 'CLK'));
	assert.equal(clk.level, 'bad');
	assert.match(clk.summary, /缝/);
	const good = verdict(analyzeNet(demoBoard(), 'GOOD'));
	assert.equal(good.level, 'good');
	console.log(`  CLK：${clk.label}｜${clk.summary}；GOOD：${good.label}｜${good.summary}`);
});
