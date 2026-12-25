// SilicTS tests of a value by its type name. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { VALUE } from '../compiler/library.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { instructionOffset } from './package-sections.mjs';
import { compareTyped } from './typed-executors.mjs';

const compile = source => compileSourceArtifact(source, { fileName: 'types.ts' }).binary;
const values = `const yes = Date.now() > 0; type V = i32 | string | boolean | undefined | null | { a: i32 };
	const list: V[] = [yes ? 5 : 6, yes ? 'abc' : 'q', yes, undefined, null, { a: 3 }]; const top = 'string'; let moving = 'string';
	const each = (f: (v: V) => string | i32 | boolean) => console.log(list.map(v => String(f(v))).join());`;

test('a name in a variable that nothing changes costs as much as the text itself', () => {
	const code = body => compile(`type V = i32 | string | boolean; const name = 'string';\nfunction f(v: V): i32 { ${body} } const list: V[] = [1, 'a', true]; for (const v of list) console.log(f(v));`);
	const direct = code("if (typeof v === 'string') return 1; return 0;"), body = binary => binary.subarray(16);
	for (const form of [
		"const t = 'string'; if (typeof v === t) return 1; return 0;",
		"let t = 'string'; if (typeof v === t) return 1; return 0;",
		"const t = 'string' as const; if ((t) === (typeof v)) return 1; return 0;",
		'const t = `string`, k = typeof v; if (k === t) return 1; return 0;',
		"const k = typeof v; if (k === 'string') return 1; return 0;",
		'if (typeof v === name) return 1; return 0;',
		"if (typeof v == 'string') return 1; return 0;",
	]) assert.ok(body(code(form)).equals(body(direct)), form);
});

test('a type name keeps its meaning wherever it stands', t => compareTyped(t, `${values}
	each(v => { let t = 'string'; if (v === 5) t = 'number'; return typeof v === t; });
	each(v => { let t = 'string', n = 0; for (let i = 0; i < 2; i++) { if (typeof v === t) n++; t = 'number'; } return n; });
	each(v => { let t = 'string'; const g = () => { t = 'boolean'; }; g(); return typeof v === t; });
	each(v => { let t = 'string'; [t] = ['number']; return typeof v === t; });
	each(v => { let t = 'string'; for (t of ['number', 'boolean']) if (typeof v === t) return 1; return 0; });
	each(v => typeof v === moving); moving = 'number'; each(v => typeof v === moving); each(v => typeof v !== top);
	each(v => { const k = typeof v; v = 5; if (k === 'string') return 1; if (k === 'number') return 2; return typeof v; });
	each(v => { const k = typeof v; const g = () => { v = 5; }; g(); return k === 'number'; });
	each(v => { const k = typeof v; (<V>v) = 5; return k === 'number'; }); each(v => { let t = 'string'; (<string>t) = 'number'; return typeof v === t; });
	each(v => { const k = typeof v; [<V>v] = [5]; const g = () => { (<V>v) = 'a'; }; g(); switch (k) { case 'string': return 1; case 'number': return 2; default: return 3; } });
	each(v => { const k = typeof v, t = 'string'; const g = () => k === 'number' || typeof v === t; return g(); });
	each(v => { const t = 'string'; { const t = 'number'; if (typeof v === t) return 1; } return typeof v === t ? 2 : 3; });
	each(v => { const k = typeof v; if (k === 'string') return 1; if (k === 'object') return 3; return k; });
	const given = (v: V, t: string) => typeof v === t; each(v => given(v, 'string')); each(v => given(v, 'object'));
	let calls = 0; function next(): V { calls++; return 'a'; } const t = 'string'; console.log(typeof next() === t, typeof next() !== t, calls);
	const r: { v: V } = { v: 'a' }, k = typeof r.v; r.v = 5; console.log(k === 'string', typeof r.v === 'string');
`, ['true,true,false,false,false,false', '1,1,0,0,0,0', 'false,false,true,false,false,false', 'true,false,false,false,false,false', '1,0,1,0,0,0',
	'false,true,false,false,false,false', 'true,false,false,false,false,false', 'true,false,true,true,true,true', '2,1,number,number,number,number',
	'true,false,false,false,false,false', 'true,false,false,false,false,false', 'true,false,false,false,false,false', '2,1,3,3,3,3', 'true,true,false,false,false,false', '1,2,3,3,3,3', 'number,1,boolean,undefined,3,3',
	'false,true,false,false,false,false', 'false,false,false,false,true,true', 'true false 2', 'true false'], () => {}));

test('switch (typeof v) asks the type once for each label', async t => {
	await compareTyped(t, `${values}
		each(v => { switch (typeof v) { case 'string': return v + 's'; case 'number': return v * 2; case 'boolean': return !v; case 'undefined': return 'u'; default: return v === null ? 'n' : v.a; } });
		each(v => { switch (typeof v) { case 'object': return v === null ? 'n' : v.a; case 'string': return v.length; case 'number': return v / 2.0 === 2.5; default: return 'd'; } });
		each(v => { let s = ''; switch (typeof v) { case 'string': s += 's'; case 'number': s += 'n'; break; default: s += 'd'; case 'boolean': s += 'b'; } return s; });
		each(v => { const s = 'string', k = typeof v; switch (k) { case s: return 1; case 'number': return 2; case 'object': return 3; } return k; });
		each(v => { switch (typeof v) { case 'string': v = 7; case 'number': return typeof v; default: return typeof v; } });
		each(v => { switch (true) { case typeof v === 'string': return 1; case typeof v === top: return 5; case typeof v === 'number': return 2; } return 3; });
		let s = ''; outer: for (const v of [...list, ...list]) { switch (typeof v) { case 'string': s += 's'; continue; case 'undefined': break outer; case 'number': s += v; } s += '|'; } console.log(s);
		let n = 0; function next(): V { n++; return 'a'; } switch (typeof next()) { case 'number': console.log(1); break; case 'string': console.log(2, n); }
		async function later(v: V) { const t = 'string', k = typeof v; await null; try { switch (typeof v) { case 'number': return v + 1; case 'string': return 0; } return k === 'boolean' && typeof v !== t ? 1 : 2; } finally { n++; } }
		for (const v of list) console.log(await later(v)); console.log(n);
	`, ['10,abcs,false,u,n,3', 'true,3,d,d,n,3', 'n,sn,b,db,db,db', '2,1,boolean,undefined,3,3', 'number,number,boolean,undefined,object,object', '2,1,3,3,3,3', '5|s|', '2 1', '6', '0', '1', '2', '2', '2', '7'], () => {});
	// 'object' and 'function' need the text of the type, which a loop makes once.
	const code = label => compile(`type V = i32 | string | boolean | (() => void); function f(v: V) { switch (typeof v) { case 'string': return 1; case 'number': return 2; case '${label}': return 3; } return 4; } const list: V[] = [1, 'a', true]; for (const v of list) console.log(f(v));`);
	assert.ok(!code('boolean').includes('boolean') && code('function').includes('function'));
	const { binary, sourceMap } = compileSourceArtifact(`type V = i32 | string | { a: i32 }; const list: V[] = [1, 'a', { a: 1 }]; function f(v: V) { const k = typeof v; let s = 0;
		for (let i = 0; i < 9; i++) switch (k) { case 'string': s += 1; break; case 'number': s += 2; break; case 'object': s += 3; break; case 'function': s += 4; break; } return s; } for (const v of list) console.log(f(v));`, { fileName: 'types.ts' });
	let texts = 0;
	for (const { id } of sourceMap.functions) {
		const start = instructionOffset(binary, id), end = start + binary.readUInt32LE(start - 4) * 8;
		for (let at = start; at < end; at += 8) if (binary[at] === OP.VALUE_OP && binary.readUInt16LE(at + 2) === VALUE.TYPEOF) texts++;
	}
	assert.equal(texts, 1);
});
