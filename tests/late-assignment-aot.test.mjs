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
