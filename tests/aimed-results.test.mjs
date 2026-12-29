// SilicTS results that go straight to their variable. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { compareAll } from './compare-programs.mjs';
import { nativeFunctions } from './native-ir.mjs';
import { compareTyped } from './typed-executors.mjs';

// These functions keep a frame of their own.
const HELPERS = `interface Row { n: i32; s: string; }
const rows: Row[] = [];
function add(n: i32): Row { const row: Row = { n, s: 's' + n }; rows.push(row); rows.push(row); if (rows.length > 6) { rows.shift(); rows.shift(); } return row; }
function next(row: Row, n: i32): Row { if (n % 3 === 1) return row; if (n % 3 === 2) return add(row.n * 2); return add(row.n + n); }
function risky(row: Row, n: i32): Row { if (n % 2 === 1) throw new Error('e' + n); return add(row.n + 1); }
function join(text: string, n: i32): string { let out = text; for (let i = 0; i < n; i++) out = i + out; return out; }
let text = '';
`;

test('a result of a call needs no copy', t => {
	const source = HELPERS + `function run(count: i32): void { let row = add(1); for (let i = 0; i < count; i++) row = next(row, i); text = row.s; }
run(4); console.log(text);`;
	const { id } = compileSourceArtifact(source, { fileName: 'fixture.ts', expandCalls: false }).sourceMap.functions.find(({ name }) => name === 'run');
	return compareTyped(t, { source, expandCalls: false }, ['s5'], ir => {
		// The argument of next() and the text still need theirs.
		assert.ok(nativeFunctions(ir).get(id).match(/call i32 @uvm_aot_move\(/g).length <= 3);
	});
});

test('a result at the end of a try block needs no other copy than outside of it', t => {
	const body = 'let row = add(1); for (let i = 0; i < count; i++) { let made: Row; OPEN made = next(row, i); CLOSE row = made; }';
	const source = HELPERS + ['', 'try {'].map((open, i) => `function run${i}(count: i32): void { ${body.replace('OPEN', open)
		.replace('CLOSE', open && "} catch (e) { text += e.message; continue; }")} text += row.s; }`).join('\n') + '\nrun0(4); run1(4); console.log(text);';
	const { functions } = compileSourceArtifact(source, { fileName: 'fixture.ts', expandCalls: false }).sourceMap;
	return compareTyped(t, { source, expandCalls: false }, ['s5s5'], ir => {
		const [plain, guarded] = [0, 1].map(i => nativeFunctions(ir).get(functions.find(({ name }) => name === 'run' + i).id).match(/call i32 @uvm_aot_move\(/g).length);
		assert.equal(guarded, plain);
	});
});

test('a variable keeps its old value until the result is complete', t => compareAll(t, [
	['a call that reads the variable', HELPERS + `function run(count: i32): void { let row = add(1); for (let i = 0; i < count; i++) { row = next(row, i); text += row.s; } }
run(7); console.log(text);`, 's1s1s2s5s5s10s16'],
	['an error in the call', HELPERS + `function run(count: i32): void { let row = add(1); for (let i = 0; i < count; i++) { try { row = risky(row, i); } catch (e) { text += e.message + row.s; } } text += row.s; }
run(5); console.log(text);`, 'e1s2e3s3s4'],
	['an error between the call and the store', HELPERS + `function check(row: Row): Row { if (row.n > 2) throw new Error('c' + row.n); return row; }
function run(count: i32): void { let row = add(0); for (let i = 0; i < count; i++) { try { row = check(add(i)); } catch (e) { text += e.message + row.s; } } }
run(5); console.log(text);`, 'c3s2c4s2'],
	['a use between the call and the store', HELPERS + `function run(count: i32): void { let row = add(9); for (let i = 0; i < count; i++) { const made = next(row, i); text += row.s; row = made; } }
run(4); console.log(text);`, 's9s9s9s18'],
	['two variables of one result', HELPERS + `function run(count: i32): void { let left = add(1), right = add(2); for (let i = 0; i < count; i++) { left = right = add(i); left.n += 3; text += right.n; } }
run(3); console.log(text);`, '345'],
	['two ways to a variable', HELPERS + `function run(count: i32): void { let row = add(1); for (let i = 0; i < count; i++) { row = i % 2 ? add(i) : next(row, 0); text += row.s; } }
run(4); console.log(text);`, 's1s1s1s3'],
	['texts', HELPERS + `function run(count: i32): void { let s = '-'; for (let i = 0; i < count; i++) { s = join(s, i); s = s + '.' + s.length; } text = s; }
run(4); console.log(text);`, '210100-.1.4.8.13'],
	['fields', HELPERS + `function run(count: i32): void { let row = add(1), s = ''; for (let i = 0; i < count; i++) { s = row.s; row = rows[i]!; text += s + row.s; } }
run(2); console.log(text);`, 's1s1s1s1'],
]));
