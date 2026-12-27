// SilicTS tests of the warnings about Promises that nothing settles. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';

const head = `const ok = Date.now() > 5, n: i32 = Date.now() > 9 ? 3 : 4; interface Row { id: i32; hit: boolean } const rows: Row[] = [{ id: 1, hit: true }]; type Mode = 'a' | 'b'; const m: Mode = ok ? 'a' : 'b';
function parse(v: i32): i32 { if (v > 100) throw new Error('high'); return v; } const waiters: ((v: i32) => void)[] = []; function crash(): never { throw new Error('x'); }
`;
const typed = body => ({ source: `${head}const p = new Promise<i32>((resolve, reject) => {\n${body}\n}); p.then(v => console.log(v), (e: Error) => console.log(e.message));` });
const script = body => ({ source: `import { make } from './lib.js'; const p = make(Date.now() > 5); p.then(v => console.log(v));`,
	files: { 'lib.js': `/** @param {boolean} ok @returns {Promise<number>} */\nexport const make = ok => new Promise((resolve, reject) => {\n${body}\n});` } });
const warnings = ({ source, files }) => compileSourceArtifact(source, { fileName: 'main.ts', files }).warnings
	.filter(warning => warning.code === 'SILICTS_PROMISE');

// The number is the line of the body where the function can end too early.
const mistakes = [
	[1, 'if (!ok) return;\nresolve(1);'],
	[2, 'if (ok) resolve(1);'],
	[1, 'if (!ok) return;\nsetTimeout(() => resolve(1), 5);'],
	[2, 'if (ok) reject(new Error("x"));'],
	[2, 'ok && waiters.push(resolve);'],
	[2, 'ok ? waiters.push(resolve) : waiters.pop();'],
	[2, 'if (n > 3) console.log("high");\nif (ok) resolve(1);'],
	[2, 'if (ok) { resolve(1); } else { console.log("no"); }'],
	[2, 'try { resolve(parse(n)); } catch (e) { console.log(e.message); }'],
	[2, 'try { if (ok) resolve(1); } finally { console.log("end"); }'],
	[2, 'try { const v = parse(n); if (v > 2) { resolve(v); return; } } catch (e) { reject(e); }'],
	[2, 'switch (n) { case 1: resolve(1); break; case 2: resolve(2); break; default: console.log("other"); }'],
	[2, 'for (const r of rows) if (r.hit) { resolve(r.id); return; }'],
	[2, 'for (const r of rows) { if (r.id !== n) continue; resolve(r.id); return; }'],
	[2, 'for (let i: i32 = 0; i < 3; i++) { try { resolve(parse(n)); return; } catch (e) { console.log(e.message); } }'],
	[2, 'let i: i32 = 0; while (true) { i++; if (i > 5) break; if (i === n) { resolve(i); return; } }'],
	[2, 'let i: i32 = 0; do { i++; if (i === n) { resolve(i); return; } } while (i < 3);'],
	[2, 'outer: for (const r of rows) { for (const q of rows) { if (q.id > r.id) continue outer; if (q.hit) break outer; } resolve(r.id); return; }'],
];
const correct = [
	'resolve(1);', 'setTimeout(() => resolve(1), 5);', 'waiters.push(resolve);', 'ok ? waiters.push(resolve) : waiters.unshift(resolve);', 'const box = { resolve, reject }; box.resolve(3);',
	'if (!ok) { reject(new Error("no")); return; }\nresolve(1);', 'if (ok) resolve(1); else reject(new Error("no"));',
	// An error of the function rejects the Promise.
	'if (!ok) throw new Error("no");\nresolve(1);', 'throw new Error("no");', 'if (!ok) crash();\nresolve(1);',
	// Two tests can depend on each other.
	'if (ok) resolve(1);\nif (!ok) resolve(2);', 'if (ok) resolve(1);\nif (ok) return;\nresolve(2);',
	'if (m === "a") resolve(1); else if (m === "b") resolve(2);', 'let done = false; if (ok) { done = true; resolve(1); }\nif (!done) resolve(2);',
	'switch (m) { case "a": resolve(1); break; case "b": resolve(2); break; }', 'switch (n) { case 1: resolve(1); break; default: reject(new Error("x")); }',
	'switch (n) { case 1: case 2: resolve(1); break; default: console.log("d"); resolve(3); }',
	'try { resolve(parse(n)); } catch (e) { reject(e); }', 'let v: i32 = 0; try { v = parse(n); } finally { resolve(v); }',
	'try { console.log("x"); resolve(1); } catch (e) { console.log(e.message); }',
	'try { try { resolve(parse(n)); } catch (e) { throw new Error("in " + e.message); } } catch (e) { reject(e); }',
	'for (const r of rows) if (r.hit) { resolve(r.id); return; }\nresolve(0);', 'let i: i32 = 0; while (true) { i++; if (i === 3) { resolve(i); break; } }',
	'for (let i: i32 = 0; ; i++) if (i === 3) { resolve(i); return; }',
	'outer: for (const r of rows) { for (const q of rows) { if (q.id > r.id) continue outer; } resolve(r.id); return; }\nresolve(0);',
	'const done = (v: i32): void => { if (v > 1) resolve(v); else reject(new Error("low")); }; done(n);', 'const done = ok ? resolve : (v: i32) => resolve(v + 1); done(4);',
	'if (rows.length > 0) { resolve(rows[0].id); return; }\nwaiters.push(resolve);',
	'const t = setTimeout(() => reject(new Error("late")), 50); setTimeout(() => { clearTimeout(t); resolve(1); }, 5);',
];

test('a function that can end before it settles its Promise gives one warning', () => {
	for (const [line, body] of mistakes) {
		const [warning, ...more] = warnings(typed(body));
		assert.ok(warning && !more.length, body);
		// The head has three lines and the third one opens the function.
		const end = line === 1 ? 4 : body.split('\n').length + 4;
		assert.match(warning.message, new RegExp(`^This Promise may never settle\\. Its function can end at line ${end} before it uses 'resolve' or 'reject'\\.`), body);
		assert.deepEqual([warning.line, warning.column], [3, 11], body);
	}
});

test('a function that never uses resolve gives its own warning', () => {
	const [warning, ...more] = warnings({ source: 'const p = new Promise<i32>(resolve => { console.log("start"); }); console.log(await p);' });
	assert.equal(more.length, 0);
	assert.equal(warning.message, "This Promise never settles, because its function does not use 'resolve'. " +
		'An await on it waits forever. Leave the parameter out if the Promise must stay open.');
	assert.deepEqual(warnings({ source: 'const p = new Promise<i32>(() => {}); p.then(v => console.log(v));' }), []);
	// Another class has other rules.
	assert.deepEqual(warnings({ source: 'class Task { constructor(f: (r: i32) => void) { f(1); } } const t = new Task(r => { console.log("x"); });' }), []);
});

test('correct functions of a Promise give no warning', () => {
	for (const body of correct) assert.deepEqual(warnings(typed(body)), [], body);
});

test('the warnings also cover JavaScript modules', () => {
	for (const body of ['if (ok) resolve(1);', 'if (ok) return;\nresolve(1);']) {
		const found = warnings(script(body));
		assert.equal(found.length, 1, body);
		assert.match(found[0].file, /lib\.js$/);
	}
	for (const body of ['if (ok) resolve(1); else resolve(2);', 'setTimeout(() => resolve(1), 5);'])
		assert.deepEqual(warnings(script(body)), [], body);
});
