// SilicTS code in try blocks. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { instructionOffset } from './package-sections.mjs';

/** The operations of a function, by name. */
function program(source) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'fixture.ts' });
	return name => {
		const { id } = sourceMap.functions.find(fn => fn.name === name), start = instructionOffset(binary, id);
		return Array.from({ length: binary.readUInt32LE(start - 4) }, (_, pc) => binary[start + pc * 8]);
	};
}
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
	const large = Array.from({ length: 40 }, (_, i) => `count = count * 3 + ${i};`).join(' ');
	const shared = build(`try { return check(n); } finally { ${large} }`);
	assert.equal(count(shared, OP.CELL_SET), 40);
	assert.ok(count(shared, OP.EQ) > 0);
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
			${word ? 'run(9).then(all => console.log(all));' : 'console.log(run(9));'}`)('run');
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
