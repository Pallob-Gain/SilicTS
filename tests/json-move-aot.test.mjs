// SilicTS native JSON results stored in their variable. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareTyped } from './typed-executors.mjs';

const fixture = `
interface Row { id: int; name: string; on: boolean; }
const rows = ['{"id":1,"name":"one","on":true}', '{"id":2,"name":"two","on":false}', '{"on":true,"name":"three","id":3}'];

function loop(): string {
	let row: Row = { id: 0, name: 'none', on: false };
	let text = '';
	for (let i: int = 0; i < 12; i++) {
		row = JSON.parse<Row>(rows[i % 3]);
		text += row.id + row.name;
	}
	return text + row.on;
}
function kept(input: string): string {
	let row: Row = { id: 9, name: 'before', on: false };
	try {
		row = JSON.parse<Row>(input);
	} catch (error) {
		return error.name + ' ' + row.name;
	}
	return row.name;
}
function aliases(): string {
	const seen: Row[] = [];
	let row = JSON.parse<Row>(rows[0]);
	for (let i: int = 0; i < 6; i++) {
		const previous = row;
		row = JSON.parse<Row>(rows[i % 3]);
		row.id += i * 10;
		if (i % 2 === 0) seen.push(previous);
	}
	return JSON.stringify(seen)!;
}
function chosen(first: boolean): string {
	let row: Row = { id: 0, name: '', on: false };
	row = first ? JSON.parse<Row>(rows[0]) : JSON.parse<Row>(rows[1]);
	return row.name;
}
function text(input: string): string {
	let value: Row | string = JSON.parse<Row | string>(rows[0]);
	value = JSON.parse<Row | string>(input);
	return typeof value === 'string' ? 'text ' + value : 'row ' + value.name;
}
async function later(): Promise<string> {
	let row = JSON.parse<Row>(rows[0]);
	await Promise.resolve();
	row = JSON.parse<Row>(rows[1]);
	const id = row.id;
	await Promise.resolve();
	return id + row.name;
}
console.log(loop());
console.log(kept(rows[2]), kept('{"id":1}'), kept('{"id":1,"name":2,"on":true}'));
console.log(aliases());
console.log(chosen(true), chosen(false));
console.log(text(rows[1]), text('"a longer text than the inline form"'), text('""'));
later().then(value => console.log(value));
function* parsed(): Generator<string> {
	for (const text of rows) { let row = JSON.parse<Row>(text); yield row.name; row = JSON.parse<Row>(text); yield row.name + row.id; }
}
let all = '';
for (const name of parsed()) all += name;
console.log(all);
`;
const expected = [
	'1one2two3three'.repeat(4) + 'true',
	'three SyntaxError before SyntaxError before',
	'[{"id":1,"name":"one","on":true},{"id":12,"name":"two","on":false},{"id":31,"name":"one","on":true}]',
	'one two',
	'row two text a longer text than the inline form text ',
	'oneone1twotwo2threethree3', '2two',
];

test('native code stores a parsed value in its variable without a temporary', { timeout: 600000 }, async t => {
	await compareTyped(t, fixture, expected, ir => {
		// Bit 31 marks a destination that includes the owned MOVE after it.
		const calls = [...ir.matchAll(/%value_(\d+) = call i32 @uvm_aot_json_parse_typed\(ptr %ctx, i32 (\d+), /g)];
		const merged = calls.filter(call => Number(call[2]) >= 2 ** 31);
		for (const [, , destination] of merged) {
			const target = Number(destination) & 0xffff, source = Number(destination) >>> 16 & 0x7fff;
			assert.notEqual(target, source);
		}
		// The compiler aims a result at its variable, except in a generator.
		assert.equal(calls.length, 12);
		assert.equal(merged.length, 2);
	});
});
