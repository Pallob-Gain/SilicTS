// SilicTS reads that need no general operation. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { VALUE } from '../compiler/library.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { validateSourceMap } from '../tools/aot-debug.mjs';
import { compareAll } from './compare-programs.mjs';
import { packageSections } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

/** Counts the general reads by name, the direct reads and the checks for a missing value in one function. */
function reads(source, name) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'app.ts', expandCalls: false });
	const counts = { named: 0, direct: 0, checks: 0 };
	let at = packageSections(binary).functions + 2, found = false;
	for (const fn of validateSourceMap(sourceMap, binary).functions) {
		const count = binary.readUInt32LE(at + 4), own = fn.name === name || fn.name.startsWith(`${name}_`);
		found ||= own;
		if (own) for (let pc = 0; pc < count; pc++) {
			const from = at + 8 + pc * 8, op = binary[from];
			counts.named += op === OP.VALUE_OP && binary.readUInt16LE(from + 2) === VALUE.GET;
			counts.direct += op === OP.FIELD_GET;
			counts.checks += op === OP.UNWRAP;
		}
		at += 8 + count * 8;
	}
	assert(found, name);
	return counts;
}

test('an assertion checks nothing that the read has checked', () => {
	const checks = (type, use, list) => reads(`interface N { v: i32; next?: N }
		export function f(list: ${type}): i32 { let sum: i32 = 0; for (let i = 0; i < list.length; i++) ${use} return sum; }
		console.log(f(${list}), f(${list}));`, 'f').checks;
	assert.equal(checks('i32[]', 'sum += list[i]!;', '[1, 2]'), 0);
	assert.equal(checks('u8[]', 'sum += list[i]!;', '[1, 2]'), 0);
	assert.equal(checks('boolean[]', 'if (list[i]!) sum++;', '[true]'), 0);
	assert.equal(checks('i32[]', 'list[i]!++;', '[1, 2]'), 0);
	assert.equal(checks('i32[][]', 'sum += list[i]![0]!;', '[[1], [2]]'), 0);
	assert.equal(checks('N[]', 'sum += list[i]!.v;', '[{ v: 1 }]'), 0);
	assert.equal(checks('N[]', 'list[i]!.v++;', '[{ v: 1 }]'), 0);
	assert.equal(checks('((v: i32) => i32)[]', 'sum = list[i]!(sum);', '[v => v + 1]'), 0);
	// These values can be missing.
	assert.equal(checks('(i32 | undefined)[]', 'sum += list[i]!;', '[1, undefined]'), 1);
	assert.equal(checks('(N | null)[]', 'sum += list[i]!.v;', '[{ v: 1 }, null]'), 1);
	assert.equal(checks('N[]', 'sum += list[i]!.next!.v;', '[{ v: 1, next: { v: 2 } }]'), 1);
	assert.equal(checks('Map<i32, i32>[]', 'sum += list[i]!.get(1)!;', '[new Map<i32, i32>()]'), 1);
	assert.equal(checks('i32[]', 'sum += (list.length > 1 ? list[i] : list[0])!;', '[1, 2]'), 1);
});

test('an element without a value stops at its assertion', () => {
	// The program shows N for each element. The variable gets its value later.
	const early = `interface N { v: i32 }
		let early: N; const list: N[] = [];
		function add() { list.push(early); } add(); early = { v: 1 };`;
	assert.equal(reads(`${early} export function first() { return list[0]!; } console.log(first() === early);`, 'first').checks, 1);
});

test('asserted reads keep their results in native code', t => compareAll(t, [
	['numbers of each kind', `
		function a(l: u8[]) { let s: u32 = 0; for (let i = 0; i < l.length; i++) s += l[i]!; return s; }
		function b(l: f64[]) { let s: f64 = 0; for (let i = 0; i < l.length; i++) s += l[i]!; return s; }
		function c(l: f32[]) { let s: f32 = 0; for (let i = 0; i < l.length; i++) s += l[i]!; return s; }
		function d(l: i64[]) { let s: i64 = 0; for (let i = 0; i < l.length; i++) s += l[i]!; return s; }
		function e(l: boolean[]) { let s = 0; for (let i = 0; i < l.length; i++) if (l[i]!) s++; return s; }
		console.log(a([1, 255, 3]), b([0.5, 2.25]), c([1.5, 2.5]), String(d([5, 6])), e([true, false, true]));`, '259 2.75 4 11 2'],
	['records', `
		interface N { v: i32; w: i32 }
		const nodes: N[] = [{ v: 1, w: 2 }, { v: 3, w: 4 }];
		function sum(list: N[]) { let s = 0; for (let i = 0; i < list.length; i++) s += list[i]!.v * list[i]!.w; return s; }
		console.log(sum(nodes)); nodes.push({ v: 5, w: 6 }); console.log(sum(nodes));
		nodes[0]!.v = 9; nodes[1]!.w++; nodes[2]!.v += 3; console.log(sum(nodes));`, '14', '44', '81'],
	['updates', `const l = [1, 2, 3]; l[0]!++; l[1]! += 5; --l[2]!; l[0]! *= 7; console.log(l.join());`, '14,7,2'],
	['nested lists and functions', `
		const g = [[1, 2], [3, 4]], f = [(x: i32) => x + 1, (x: i32) => x * 2];
		let n = 0; for (let y = 0; y < 2; y++) for (let x = 0; x < 2; x++) n += g[y]![x]!;
		for (let i = 0; i < f.length; i++) n = f[i]!(n);
		console.log(n);`, '22'],
	['a choice', `function f(a: i32[], b: i32 | undefined, c: boolean) { return (c ? a[0] : b)! + 1; } console.log(f([1], 5, true), f([1], 5, false));`, '2 6'],
]));

for (const [name, source, output, trap] of [
	['past the end', 'function at(l: i32[], i: i32) { return l[i]!; } console.log(at([1, 2], 1)); console.log(at([1, 2], 2));', ['2'], 'panic: index 2.0 outside sequence of length 2'],
	['stored undefined', 'const l: (i32 | undefined)[] = [1, undefined]; function at(i: i32) { return l[i]!; } console.log(at(0)); console.log(at(1));', ['1'], 'panic: unwrap of null or undefined'],
	['early value', 'interface N { v: i32 } let n: N; const l: N[] = []; function add() { l.push(n); } add(); n = { v: 1 }; console.log(l.length); console.log(l[0]!.v);', ['1'], 'panic: unwrap of null or undefined'],
	['key of a map', 'const m = new Map<string, i32>([["a", 5]]); console.log(m.get("a")!); console.log(m.get("b")!);', ['5'], 'panic: unwrap of null or undefined'],
]) test(`an asserted read stops the program: ${name}`, t => compareTyped(t, source, output, () => {}, trap));
