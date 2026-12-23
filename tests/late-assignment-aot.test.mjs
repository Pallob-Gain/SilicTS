// SilicTS variables that get their value after the declaration. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { instructionOffset } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

const source = `
type Mode = 'a' | 'b' | 'c';
function branch(flag: boolean): string { let z: string; if (flag) z = 'yes'; else z = 'no'; return z; }
function pick(mode: Mode): i32 {
	let z: i32;
	switch (mode) { case 'a': z = 1; break; case 'b': z = 2; break; case 'c': z = 3; break; }
	return z * 10;
}
function loops(n: i32): i32 {
	let total = 0;
	for (let i = 0; i < n; i++) { let z: i32; if (i & 1) z = i; else z = -i; total += z * 3; }
	return total;
}
function risky(n: i32): f32 {
	let z: f32;
	try { if (n > 2) throw new Error('late'); z = f32(n) / 2; } catch { z = -1; }
	return z + 1;
}
function maybe(n: i32): string { let z: i32 | undefined; if (n > 1) z = n; return String(z); }
function shared(n: i32): i32 { let z: i32; const add = (k: i32) => { z += k; }; z = n; add(4); return z; }
async function waits(n: i32): Promise<i32> { let z: i32; if (n) { await Promise.resolve(1); z = 5; } else z = 7; await Promise.resolve(2); return z; }
console.log(branch(true) + branch(false), pick('a') + pick('b') + pick('c'), loops(7), risky(1), risky(5));
console.log(maybe(0), maybe(3), shared(2));
waits(1).then(a => waits(0).then(b => { console.log(a * 100 + b); }));
`;

test('a variable without a first value has the type of its assignments', { timeout: 300000 }, t => {
	const { binary, sourceMap: { functions } } = compileSourceArtifact(source, { fileName: 'late.ts' });
	const checks = name => {
		const start = instructionOffset(binary, functions.find(fn => fn.name === name).id);
		let count = 0;
		for (let i = 0; i < binary.readUInt32LE(start - 4); i++) count += binary[start + i * 8] === OP.UNBOX;
		return count;
	};
	for (const name of ['branch', 'loops', 'risky']) assert.equal(checks(name), 0, name);
	// The bytecode of an exhaustive switch has a path without a store.
	assert.equal(checks('pick'), 1);
	return compareTyped(t, source, ['yesno 60 -9 1.5 0', 'undefined 3 6', '507'], () => {});
});

// Each of these variables needs a register of its own until the end.
test('dropping an unread first value needs no register', () => {
	const names = Array.from({ length: 249 }, (_, i) => 'x' + i), all = value => names.map((name, i) => `${name} = ${value(i)};`).join(' ');
	compileSourceArtifact(`function f(c: boolean): string { ${names.map(name => `let ${name}: i32;`).join(' ')}
		if (c) { ${all(i => i)} } else { ${all(i => -i)} } let s = ''; ${names.map(name => `s += ${name};`).join(' ')} return s; }
		console.log(f(true), f(false));`, { fileName: 'wide.ts' });
});

// A closure can read a variable before its first assignment. The check of that
// value reports a violation of its type, at the same place in every build.
test('a number that is read too early stops the program in front of the operation', { timeout: 300000 }, t => compareTyped(t, `
	function early(): i32 { let z: i32; const f = (): i32 => { console.log('in'); return z + 1; }; const g = f(); z = 3; return g + z; }
	console.log(early());
`, ['in'], () => {}, 'panic: typed violation'));

// The division between the copy and its reader still fails first.
test('the check of a copy does not pass an operation that can fail', { timeout: 300000 }, t => compareTyped(t, `
	function early(k: i32, d: i32): i32 {
		let z: i32;
		const f = (): i32 => { let y: i32 = 1; if (k > 2) { y = z; y = y + 10 / d; } return y; };
		if (k > 3) z = 3;
		const g = f(); z = 4; return g + z;
	}
	console.log(early(5, 1));
	console.log(early(3, 0));
`, ['17'], () => {}, 'primitive integer division by zero'));
