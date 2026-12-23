// SilicTS numbers that can be absent, in native code. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP, REP } from '../compiler/opcodes.mjs';
import { MACHINE_OP } from '../compiler/numeric-bytecode.mjs';
import { packageSections } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

/** The operations on a machine kind that read an untyped register. */
function untyped(source) {
	const { binary } = compileSourceArtifact(source, { fileName: 'fixture.ts' }), sections = packageSections(binary), found = [];
	let at = sections.functions + 2, types = sections.types + 6;
	for (let id = 0; id < binary.readUInt16LE(sections.functions); id++) {
		const length = binary.readUInt32LE(at + 4), registers = binary.readUInt16LE(types);
		at += 8;
		const rep = register => binary.readUInt16LE(types + 2 + register * 2);
		for (let pc = 0; pc < length; pc++, at += 8) {
			const operand = binary.readUInt32LE(at + 4), selector = operand >>> 8 & 255;
			// Arithmetic from ADD to MOD and the comparisons have two operands.
			if (binary[at] === OP.PRIMITIVE && (selector >= 1 && selector <= 5 || selector >= 12 && selector <= 14) &&
				(rep(binary.readUInt16LE(at + 2)) === REP.DYN || rep(operand >>> 16) === REP.DYN)) found.push(`${id}:${pc}`);
		}
		types += 2 + registers * 2;
	}
	return found;
}

const kinds = [['i32', '7', '-3'], ['u8', '250', '9'], ['u32', '4000000000', '5'], ['i64', '9007199254740993', '-2'],
	['f32', '1.5', '0.25'], ['f64', '0.1', '2']];
const source = kinds.map(([kind, a, b], k) => `
	function above${k}(v: ${kind}[], limit: ${kind}): ${kind} | undefined { for (const x of v) if (x > limit) return x; return undefined; }
	function total${k}(v: (${kind} | undefined)[]): ${kind} { let s: ${kind} = 0; for (const x of v) s += x === undefined ? 1 : x; return s; }
	function chosen${k}(x?: ${kind}): ${kind} { if (x === undefined) return ${b}; return x * 2 + x; }
	function guarded${k}(v: (${kind} | undefined)[], i: i32): ${kind} {
		let s: ${kind} = 1;
		try { const x = v[i]; if (x !== undefined) { s = s + x; s += x; } else throw new Error('absent ' + i); }
		catch (error) { console.log(error.message, s); s = ${b}; }
		return s;
	}
	const list${k}: ${kind}[] = [${b}, ${a}], open${k}: (${kind} | undefined)[] = [${a}, undefined, ${b}];
	const hit${k} = above${k}(list${k}, 6), miss${k} = above${k}(list${k}, ${a});
	console.log(hit${k} !== undefined ? hit${k} + hit${k} : 0, miss${k} === undefined, total${k}(open${k}), chosen${k}(), chosen${k}(${a}));
	console.log(guarded${k}(open${k}, 0), guarded${k}(open${k}, 1));`).join('') + `
	const flags: (boolean | undefined)[] = [true, undefined, false];
	let on: i32 = 0; for (const flag of flags) if (flag !== undefined && flag) on++;
	const ages = new Map<string, i32>([['a', 3], ['b', 4]]);
	let sum: i32 = 0; for (const key of ['a', 'b', 'c']) { const age = ages.get(key); if (age !== undefined) sum += age * 2; }
	async function later(v: (i32 | undefined)[]): Promise<i32> {
		let s: i32 = 0;
		for (const x of v) { await Promise.resolve(); if (x !== undefined) { s += x; await Promise.resolve(); s += x * 2; } }
		return s;
	}
	later([1, undefined, 5]).then(s => { console.log(on, sum, s); });`;

test('a number that can be absent is checked once and then stays native', { timeout: 600000 }, t => {
	assert.deepEqual(untyped(source), []);
	const wide = 9007199254740993n;
	return compareTyped(t, source, [
		'14 true 5 -3 21', 'absent 1 1', '15 -3',
		'18 true 4 9 238', 'absent 1 1', '245 9',
		'3705032704 true 4000000006 5 3410065408', 'absent 1 1', '3705032705 5',
		`${wide * 2n} true ${wide - 1n} -2 ${wide * 3n}`, 'absent 1 1', `${wide * 2n + 1n} -2`,
		'0 true 2.75 0.25 4.5', 'absent 1 1', '4 0.25',
		'0 false 3.1 2 0.30000000000000004', 'absent 1 1', '1.2000000000000002 2',
		'1 14 18',
	], ir => {
		// Each check reads the tag in place. The call only reports a mismatch.
		const checks = [...ir.matchAll(/^unbox_call_(\d+):/gm)];
		assert.ok(checks.length > 20, String(checks.length));
		// A conversion accepts every numeric source, so an untyped one stays general.
		for (const [, operand] of ir.matchAll(/call i32 @uvm_aot_primitive_scalar\(ptr %ctx, i32 \d+, i32 \d+, i32 (\d+),/g))
			assert.equal(operand >>> 8 & 255, MACHINE_OP.WRAP);
	});
});
