// SilicTS native printing of object literals. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareTyped } from './typed-executors.mjs';

const fixture = `
interface Row { id: int; name: string; on: boolean; }
interface Part { n: f64; f: f32; big: u64; }
interface Message { type: string; id: string | null; list: int[]; row: Row; note: string | undefined; part: Part; }
interface Keys { b: string; "2": int; "1": int; }
class Point { constructor(public x: int, public label: string) {} }
let calls = '';
function tag(name: string, n: int): int { calls += name; return n; }
function fail(bad: boolean): string { if (bad) throw new Error('late'); return 'fine'; }

function row(n: int): string { return JSON.stringify<Row>({ id: n, name: 'n"' + n, on: n > 2 })!; }
function message(n: int, note: string | undefined): string {
	const text = JSON.stringify<Message>({
		type: 'é', id: n === 1 ? null : 'x\\n', list: [1, n], row: { id: n, name: '', on: false }, note,
		part: { n: n * 0.25, f: 0.1, big: u64(4294967295) * u64(4294967295) },
	});
	return text!;
}
function order(): string {
	const text = JSON.stringify<Row>({ id: tag('a', 1), name: 'k' + tag('b', 2), on: tag('c', 3) === 3 })!;
	return text + calls;
}
function thrown(bad: boolean): string {
	try {
		return JSON.stringify<Row>({ id: tag('t', 1), name: fail(bad), on: true })!;
	} catch (error) {
		return 'caught ' + error.message;
	} finally { calls += 'f'; }
}
function kept(n: int): string {
	const value: Row = { id: n, name: 'kept', on: true };
	const text = JSON.stringify(value)!;
	value.id = value.id + 1;
	return text + JSON.stringify(value)!;
}
function loop(): string {
	let text = '';
	for (let i: int = 0; i < 40; i++) text = JSON.stringify<Row>({ id: i, name: text.length + '', on: i % 2 === 0 })!;
	return text;
}
function keys(): string { return JSON.stringify<Keys>({ b: 'x', "2": 2, "1": 1 })!; }
function point(n: int): string { return JSON.stringify(new Point(n, 'p' + n))!; }
function crowded(): string {
	const hold: string[] = [];
	for (let i: int = 0; i < 55; i++) hold.push('x'.repeat(60000));
	return JSON.stringify<Row>({ id: hold.length, name: 'near the quota', on: true })!;
}
async function later(n: int): Promise<string> {
	return JSON.stringify<Row>({ id: await Promise.resolve(n), name: 'async', on: true })!;
}
console.log(row(3));
console.log(message(1, undefined));
console.log(message(2, 'n'));
console.log(order());
console.log(thrown(false), thrown(true), calls);
console.log(kept(7));
console.log(loop());
console.log(keys(), point(4));
console.log(crowded());
later(4).then(text => console.log(text));
`;
const expected = [
	'{"id":3,"name":"n\\"3","on":true}',
	'{"type":"é","id":null,"list":[1,1],"row":{"id":1,"name":"","on":false},"part":{"n":0.25,"f":0.1,"big":18446744065119617025}}',
	'{"type":"é","id":"x\\n","list":[1,2],"row":{"id":2,"name":"","on":false},"note":"n","part":{"n":0.5,"f":0.1,"big":18446744065119617025}}',
	'{"id":1,"name":"k2","on":true}abc',
	'{"id":1,"name":"fine","on":true} caught late abctftf',
	'{"id":7,"name":"kept","on":true}{"id":8,"name":"kept","on":true}',
	'{"id":39,"name":"31","on":false}',
	'{"1":1,"2":2,"b":"x"} {"x":4,"label":"p4"}',
	'{"id":55,"name":"near the quota","on":true}',
	'{"id":4,"name":"async","on":true}',
];

test('native code prints a literal without its record and keeps every result', { timeout: 600000 }, async t => {
	await compareTyped(t, fixture, expected, ir => {
		const count = name => ir.split('call i32 @uvm_aot_' + name + '(').length - 1;
		assert.ok(count('json_literal') >= 5, 'literal sites ' + count('json_literal'));
		assert.equal(count('json_record'), count('json_literal'));
		// A record that is read again keeps its storage.
		assert.ok(count('json_stringify') >= 2);
		assert.doesNotMatch(ir, /call i32 @uvm_aot_value_op\(ptr %ctx, i32 \d+, i32 128,/);
	});
});
