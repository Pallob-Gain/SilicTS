// SilicTS reasons for remaining helper calls in emitted firmware IR. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { gapReasons } from '../tools/firmware-gap-reasons.mjs';
import { firmwareNativeAudit } from '../tools/firmware-native-audit.mjs';
import { compareTyped } from './typed-executors.mjs';
import { nativeFunctions } from './native-ir.mjs';

// Every emitted body becomes one linked function that calls each of its
// helpers once, so the report covers the real module without an image.
function audit(ir) {
	const bodies = [...ir.matchAll(/^; silicts-registers (\S*) [na.]*\n[^}]*?^define (?:internal )?i32 @(uvm_aot_fn_\d+(?:_body)?)\(ptr %ctx[^\n]*\n([\s\S]*?)^}/gm)];
	assert.equal(bodies.length, nativeFunctions(ir).size, 'every body has register facts');
	const helpers = [...new Set(bodies.flatMap(([, , , text]) => [...text.matchAll(/@(uvm_\w+)\(/g)].map(match => match[1])))]
		.filter(name => !/^uvm_aot_(?:fn|scalar_\w+)_\d/.test(name));
	const at = new Map(helpers.map((name, i) => [name, 0x42100000 + 16 * i])), hex = value => value.toString(16);
	const symbols = helpers.map(name => `${hex(at.get(name))} 00000010 T ${name}`), dump = [];
	bodies.forEach(([, , symbol, text], i) => {
		const called = helpers.filter(name => text.includes(`@${name}(`)), start = 0x42000000 + 0x1000 * i;
		symbols.push(`${hex(start)} ${hex(3 * called.length + 2).padStart(8, '0')} T ${symbol}`);
		called.forEach((name, call) => dump.push(`${hex(start + 3 * call)}: call8 ${hex(at.get(name))} <${name}>`));
		dump.push(`${hex(start + 3 * called.length)}: retw.n`);
	});
	const report = firmwareNativeAudit(ir, symbols.join('\n'), () => dump.join('\n'));
	return { report, facts: new Map(bodies.map(([, registers, symbol]) => [symbol, registers])) };
}

test('emitted register facts explain the helper calls of a real program', { timeout: 360000 }, t => compareTyped(t, `
	class Item { name: string; next: Item | null; constructor(name: string) { this.name = name; this.next = null; } }
	function label(items: Item[], index: int): string {
		const item = items[index];
		return item.name + ':' + String(index);
	}
	const items: Item[] = [new Item('a'), new Item('b')];
	const names = new Map<string, int>();
	for (let i = 0; i < 2; i++) { items[i].next = items[1 - i]; names.set(label(items, i), i); }
	const pick: ((value: string) => string)[] = [value => value + '!', value => value + '?'];
	console.log(label(items, 0), names.size, pick[names.size - 1](items[0].next!.name));
	try { if (names.size === 2) throw new Error('stop'); } catch (error) { console.log(error.message); }
	// The emitter proves the record of this item and of this literal.
	const item = new Item('q');
	item.next = item;
	console.log(item.name);
	const marks = { start: '<', width: 2, shout: (value: string) => value + '!' };
	function wrap(value: string): string { return marks.start + marks.shout(value) + String(marks.width); }
	console.log(wrap('a'), wrap('b'));
`, ['a:0 2 b?', 'stop', 'q', '<a!2 <b!2'], ir => {
	const { report, facts } = audit(ir);
	const calls = Object.values(report.bodies).flatMap(body => Object.entries(body.calls)
		.map(([name, site]) => ({ body: body.symbol, name, ...site }))).filter(call => report.helpers[call.name].stage);
	assert.ok(calls.length > 20);
	for (const { body, name, pcs, reasons = {}, unexplained = 0 } of calls) {
		// Each IR call has exactly one reason or counts as unexplained.
		assert.equal(Object.values(reasons).reduce((sum, count) => sum + count, unexplained), pcs.length, name);
		for (const reason of Object.keys(reasons)) {
			const [code, ...registers] = reason.split(' ');
			assert.ok(gapReasons[code], reason);
			assert.equal(registers.length > 0, code.startsWith('unproven-'), reason);
			// A missing proof names registers that really lack one.
			for (const register of registers)
				assert.equal(facts.get(body)[Number(register.slice(1))], '.', `${body} ${name} ${reason}`);
		}
		assert.equal(report.unexplained[body]?.[name] ?? 0, unexplained ? 1 : 0);
	}
	for (const code of ['allocates', 'ownership', 'open-target', 'unproven-kind', 'unproven-layout'])
		assert.ok(report.irReasons[code] > 0, code);
	assert.equal(Object.values(report.irReasons).reduce((sum, count) => sum + count, report.totals.unexplainedIrSites),
		report.totals.irGapSites);
	// The checks above also cover accesses to records that are proven.
	let current, proven = 0;
	for (const [, registers, receiver] of ir.matchAll(/^; silicts-registers (\S*)|call i32 @uvm_aot_field_[gs]et\(ptr %ctx, i32 \d+, i32 (\d+),/gm)) {
		if (registers !== undefined) current = registers;
		else if (current[receiver] === 'r') proven++;
	}
	assert.ok(proven > 1);
	assert.equal(report.totals.unexplainedGapSites, Object.values(report.unexplained).flatMap(Object.values).length);
}));
