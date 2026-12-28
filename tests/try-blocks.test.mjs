// SilicTS code in try blocks. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { instructionOffset } from './package-sections.mjs';

/** The instructions of a function, by name: operation, a, b and c. Its calls stay calls unless `expandCalls` is set. */
function instructions(source, expandCalls = false) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'fixture.ts', expandCalls });
	return name => {
		const { id } = sourceMap.functions.find(fn => fn.name === name), start = instructionOffset(binary, id);
		return Array.from({ length: binary.readUInt32LE(start - 4) }, (_, pc) => {
			const at = start + pc * 8;
			return [binary[at], binary[at + 1], binary.readUInt16LE(at + 2), binary.readUInt32LE(at + 4)];
		});
	};
}
/** The operations of a function, by name. */
const program = (source, expandCalls) => { const read = instructions(source, expandCalls); return name => read(name).map(([op]) => op); };
const count = (code, op) => code.filter(found => found === op).length;

test('a handler that no error can reach leaves no trace', () => {
	const body = 'let sum = 0; for (let i = 0; i < n; i++) sum += list[i % list.length] * scale(i);';
	const use = "console.log(run([1, 2, 3], 9), run([4], 2));";
	const helper = 'function scale(value: i32): i32 { return value * 2 + 1; }';
	const plain = program(`${helper} function run(list: i32[], n: i32): i32 { ${body} return sum; } ${use}`)('run');
	for (const guarded of [
		`try { ${body} return sum; } catch (error) { console.log('never ' + error.message); return -1; }`,
		`try { ${body} return sum; } catch (error) { throw error; }`,
		`try { try { ${body} return sum; } catch (error) { console.log(error.message); throw error; } } catch (error) { return 0; }`,
	]) assert.deepEqual(program(`${helper} function run(list: i32[], n: i32): i32 { ${guarded} } ${use}`)('run'), plain, guarded);
});

test('a handler stays while any call in its range can fail', () => {
	const build = check => program(`
		function check(value: i32): i32 { ${check} }
		function middle(value: i32): i32 { return check(value) + check(value + 1); }
		function run(value: i32): i32 { try { return middle(value) + middle(value * 2); } catch (error) { console.log(error.message); return -1; } }
		console.log(run(1), run(5));`)('run');
	assert.equal(count(build("if (value > 7) throw new Error('large'); return value;"), OP.LOG), 1);
	// Recursion ends in a panic, and so does an index past the end.
	assert.equal(count(build('return value > 7 ? check(value - 1) : value;'), OP.LOG), 0);
	assert.equal(count(build('const list: i32[] = [1, 2, 3]; return list[value];'), OP.LOG), 0);
	// An error that the callee handles itself does not leave it.
	assert.equal(count(build("try { if (value > 7) throw new Error('large'); return value; } catch (error) { return 0; }"), OP.LOG), 0);
	assert.equal(count(build("try { if (value > 7) throw new Error('large'); return value; } finally { console.log('done'); }"), OP.LOG), 1);
});

test('each way out of a try block has its own copy of a small finally block', () => {
	const helper = "let count: i32 = 0; const list: i32[] = [1, 2, 3, 4]; function check(value: i32): i32 { if (value > 7) throw new Error('large'); return value; }";
	const build = (body, word = '') => program(`${helper} ${word}function run(n: i32)${word ? '' : ': i32'} { ${body} }
		${word ? 'run(9).then(value => console.log(value, count));' : 'console.log(run(9), run(2), count);'}`)('run');
	const pay = code => [count(code, OP.EQ), count(code, OP.BOX), count(code, OP.THROW)];
	const loop = 'let sum = 0; for (let i = 0; i < n; i++) sum += list[i & 3];';
	// The value of a return keeps its type, and no tag selects the way out.
	const plain = build(`${loop} count++; return sum;`), guarded = build(`${loop.replace('for', 'try { for')} return sum; } finally { count++; }`);
	assert.deepEqual(pay(guarded), [0, 0, 0]);
	assert.ok(guarded.length <= plain.length + 1, `${guarded.length} and ${plain.length}`);
	assert.deepEqual(pay(build('for (let i = 0; i < n; i++) { try { if (list[i & 3] > 3) return i; if (i === 5) break; if (i === 1) continue; } finally { count++; } } return -1;')), [0, 0, 0]);
	assert.deepEqual(pay(build('let sum = 0; for (let i = 0; i < n; i++) { try { sum += check(i); } finally { count++; } } return sum;')), [0, 0, 1]);
	assert.deepEqual(pay(build('let sum = 0; for (let i = 0; i < n; i++) { try { sum += await list[i & 3]; } finally { count++; } } return sum;', 'async ')).slice(0, 2), [0, 0]);
	// A large block, or one that leaves by itself, stays shared.
	const large = n => Array.from({ length: n }, (_, i) => `count = count * 3 + ${i};`).join(' ');
	const shared = build(`try { return check(n); } finally { ${large(40)} }`);
	assert.equal(count(shared, OP.CELL_SET), 40);
	assert.ok(count(shared, OP.EQ) > 0);
	// One that is not too large has a copy for the normal end, so only the other ways out keep a state.
	const read = instructions(`${helper} function run(n: i32): i32 { let sum = 0; for (let i = 0; i < n; i++) { try { if (i === 5) break; if (i === 1) continue; sum += check(i); } finally { ${large(20)} } } return sum; }
		console.log(run(9), run(2), count);`)('run');
	assert.equal(count(read.map(([op]) => op), OP.CELL_SET), 40);
	const call = read.findIndex(([op]) => op === OP.CALL);
	const normal = read.slice(call, read.findIndex(([op], pc) => pc > call && op === OP.JUMP) + 1);
	assert.equal(normal.filter(([op]) => op === OP.EQ || op === OP.JUMP_FALSE).length, 0);
	assert.equal(count(read.slice(0, call).map(([op]) => op), OP.BOX), 0);
});

test('a text grows in place in every copy of a finally block', () => {
	const read = instructions(`function check(value: i32): i32 { if (value > 7) throw new Error('large'); return value; }
		function run(n: i32): string { let text = ''; for (let i = 0; i < n; i++) { try { if (i === 3) continue; check(i); } finally { text += 'ab'; } } return text; }
		console.log(run(5));`)('run');
	const joins = read.filter(([op]) => op === OP.ADD);
	assert.equal(joins.length, 3);
	for (const [, target, left] of joins) assert.equal(target, left);
	// A second owner of the text would force a copy of it.
	assert.equal(read.filter(([op, , from]) => op === OP.MOVE && from === joins[0][1]).length, 1);
});

test('the copy for an error adds few registers to the frame', () => {
	const frame = (open, close, early) => {
		const read = instructions(`class Unit { a: i32 = 1; b: i32 = 2; c: i32 = 3; busy: boolean = false; } let n: i32 = 0;
			function rare(k: i32): void { if (k === 100000) throw new Error('last'); }
			function run(q: Unit, k: i32): i32 { q.busy = true; ${open} if (q.a === 1000001) ${early} rare(k); q.b = q.b + k & 1023; ${close}
				q.busy = false; q.a = q.a + 1 & 255; q.c = (q.c ^ q.a) + (q.b & 7) & 1023; if (q.c > 1000) q.c = q.a + q.b & 511; n = n + q.c & 65535; ${open && '}'} return q.b; }
			const unit = new Unit(); for (let i: i32 = 0; i < 9; i++) console.log(run(unit, i), n);`)('run');
		return Math.max(...read.map(([, a]) => a));
	};
	const plain = frame('', '', 'n = 1;'), guarded = frame('try {', '} finally {', 'n = 2;');
	assert.ok(guarded <= plain * 1.35, `${guarded} and ${plain}`);
});

test('copies of a finally block never refuse a program that fits without them', () => {
	// Each local lives until the end, and the finally block needs its own temporaries.
	const wide = size => {
		const names = Array.from({ length: size }, (_, i) => `v${i}`);
		return `let out = ''; function bad(n: i32, k: i32): i32 { if (n === k) throw new Error('bad'); return n; }
			function wide(n: i32): string { ${names.map((name, i) => `let ${name}: i32 = n * ${i + 3} & 255;`).join(' ')}
				try { if (n === 1) return 'a' + v1; bad(n, 7); } finally { out += 'x' + v2 + 'y' + v3; }
				${names.map((name, i) => `${name} = ${name} + ${names[(i + 1) % size]} & 255;`).join(' ')} return String(${names.join(' + ')}); }
			console.log(wide(1), wide(2), out);`;
	};
	for (let size = 236; size < 242; size++) assert.doesNotThrow(() => compileSourceArtifact(wide(size), { fileName: 'fixture.ts' }), String(size));
	const nested = n => Array.from({ length: n }, (_, i) => `function f${i}(n: i32): i32 { let s: i32 = 0;
		${Array.from({ length: 20 }, (_, j) => `try { if (n === ${j}) return s; bad(n, ${j + 20}); } finally { try { bad(n, ${j}); s++; } catch (x) { s += 2; } }`).join('\n')} return s; }`).join('\n');
	const many = 'function bad(n: i32, k: i32): i32 { if (n === k) throw new Error(\'bad\'); return n; }\n' + nested(60) + '\nconsole.log(' + Array.from({ length: 60 }, (_, i) => `f${i}(3)`).join(' + ') + ');';
	assert.doesNotThrow(() => compileSourceArtifact(many, { fileName: 'fixture.ts' }));
	const step = "function step(k: i32): i32 { if (k === 100000) throw new Error('last'); return k; }";
	// Copies can also reach the limit of the instructions of one function.
	const long = n => `const a: i32[] = [1, 2, 3, 4, 5, 6, 7, 8]; ${step} function long(k: i32): i32 {
		${Array.from({ length: n }, (_, i) => `try { a[0] += step(k); } finally { ${Array.from({ length: 17 }, (_, j) =>
			`a[${i + j & 7}] = a[${j & 7}] + ${j} & 1023;`).join(' ')} }`).join('\n')} return a[1]; } console.log(long(2));`;
	assert.doesNotThrow(() => compileSourceArtifact(long(190), { fileName: 'fixture.ts' }));
	// Each callback of a field starts its registers again. Copies must not double them every time.
	const fields = n => `const a: i32[] = [1, 2, 3, 4]; ${step} class Unit { table: i32[] = [${Array(900).fill('a[1]').join(', ')}];
		${Array.from({ length: n }, (_, i) => `f${i}: i32[] = a.map(v => { try { return step(v + ${i}); } finally { a[0]++; } });`).join('\n')} } console.log(new Unit().f0[1], a[0]);`;
	assert.doesNotThrow(() => compileSourceArtifact(fields(12), { fileName: 'fixture.ts' }));
	// The code before the assets has a limit of 1 MiB.
	const filled = size => `const a: i32[] = [1, 2, 3, 4, 5, 6, 7, 8]; ${step}
		${Array.from({ length: 12 }, (_, i) => `function f${i}(k: i32): i32 { ${Array.from({ length: 12 }, (_, j) =>
			`try { if (k === ${j}) return ${j}; a[0] += step(k); } finally { a[1] = a[2] + ${j} & 1023; a[3] = a[4] + a[5] & 1023; a[6] = a[7] ^ ${j}; }`).join('\n')} return a[1]; }`).join('\n')}
		console.log(${Array.from({ length: 12 }, (_, i) => `f${i}(20)`).join(' + ')});
		${Array.from({ length: Math.ceil(size / 50000) }, (_, i) => `console.log('${String(i).padStart(Math.min(50000, size - i * 50000), 'x')}');`).join('\n')}`;
	const small = compileSourceArtifact(filled(0), { fileName: 'fixture.ts' }).binary.length;
	assert.ok(compileSourceArtifact(filled(1048576 + 12000 - small), { fileName: 'fixture.ts' }).binary.length < 1048576);
});

test('a value that only a removed handler could set is never read', () => {
	const helper = `interface Item { a: i32; b: i32; } const items: Item[] = [{ a: 1, b: 2 }, { a: 3, b: 4 }]; let n: i32 = 0;
		class Unit { v: i32 = 5; get(): i32 { return this.v; } } function find(k: i32): Item | null { return k > 5 ? null : items[k & 1]; }`;
	for (const body of [
		'let item: Item | null = null; function f(k: i32): i32 { try { n++; } catch { item = find(k); } if (k > 5) return item!.b; return k; }',
		'let unit: Unit | null = null; function f(k: i32): i32 { try { n++; } catch { unit = new Unit(); } if (unit) return unit.get() + unit.v; return -1; }',
		'function f(k: i32): i32 { let x: i32 | null = null; try { n++; } catch { x = k; } if (x !== null) return x + 1; return -1; }',
		'function f(k: i32): i32 { let item: Item | null = null; try { n++; } catch { item = find(k); } if (item !== null) { item.b++; return item.b; } return -1; }',
		'function g(k: i32): Item | undefined { try { n++; return undefined; } catch { return items[k & 1]; } } function f(k: i32): i32 { return g(k)?.a ?? -1; }',
		'let item: Item | null = null; function f(k: i32): i32 { try { n++; } catch { item = find(k); n = 9; } finally { if (item) item.b++; } return item ? item.b : -1; }',
		'function f(k: i32): i32 { const x: i32 | null = k > 5 ? null : null; if (x !== null) return x + 1; return -1; }',
	]) assert.doesNotThrow(() => compileSourceArtifact(`${helper} ${body} console.log(f(1), n);`, { fileName: 'fixture.ts' }), body);
});

test('a type that only a removed handler could store leaves the program valid', () => {
	const build = (type, first, last, use) => compileSourceArtifact(`interface Item { a: i32; } let n: i32 = 0;
		function f(k: i32): string { let x: ${type} = ${first}; try { n++; } catch { x = ${last}; } return ${use}; } console.log(f(1), n);`, { fileName: 'fixture.ts' });
	for (const [type, first, last, use] of [
		['i32 | Item', 'k', '{ a: k }', "typeof x === 'object' ? 'a' + x.a : 'b' + (x + 1)"],
		['i32 | Uint8Array', 'k', 'new Uint8Array(2)', "typeof x === 'number' ? 'a' + (x + 1) : 'b' + x[0]"],
		['Item | bigint', '{ a: k }', '5n', "typeof x === 'bigint' ? 'a' + (x < k) : 'b' + x.a"],
		['i32 | bigint', 'k', '5n', "typeof x === 'bigint' ? 'a' + (x + 1n) : 'b' + x"],
	]) assert.doesNotThrow(() => build(type, first, last, use), type);
});

test('a function has no return after its last statement ended it', () => {
	const returns = body => count(program(`function pick(a: i32, b: i32): i32 { ${body} } console.log(pick(1, 2), pick(4, 3));`)('pick'), OP.RETURN);
	assert.equal(returns('if (a < b) return a; else return b;'), 2);
	assert.equal(returns('if (a < b) { if (a < 0) return 0; else return a; } else { return b; }'), 3);
	assert.equal(returns("try { if (a > b) throw new Error('order'); return a; } catch (error) { return b; }"), 2);
	assert.equal(returns("try { if (a > b) throw new Error('order'); return a; } catch (error) { throw error; }"), 1);
});

test('a method with its own handlers is expanded in a loop', () => {
	const calls = (method, loop = 'all += unit.step(i);', word = '') => {
		const code = program(`class Unit { sum: i32 = 0; ${method} }
			const unit = new Unit();
			${word}function run(n: i32) { let all = 0; for (let i = 0; i < n; i++) { ${loop} } return all; }
			${word ? 'run(9).then(all => console.log(all));' : 'console.log(run(9));'}`, true)('run');
		return count(code, OP.CALL) + count(code, OP.INVOKE_METHOD) + count(code, OP.ASYNC_CALL);
	};
	const guarded = "try { if (by === 3) throw new Error('three'); this.sum += by; } catch (error) { this.sum = 0; }";
	assert.equal(calls(`step(by: i32): i32 { ${guarded} return this.sum; }`), 0);
	assert.equal(calls(`step(by: i32): i32 { ${guarded} finally { this.sum++; } return this.sum; }`), 0);
	assert.equal(calls(`step(by: i32): i32 { ${guarded} return this.sum; }`, 'try { all += unit.step(i); } catch (error) { all = 0; }'), 0);
	// An async method handles its own error at once. Only one that leaves it waits for the turn.
	assert.equal(calls(`async step(by: i32): Promise<i32> { ${guarded} if (by === 5) throw new Error('five'); return this.sum; }`,
		'try { all += await unit.step(i); } catch (error) { all = 0; }', 'async '), 0);
});
