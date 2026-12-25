// SilicTS UVM40 poll placement tests. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { OP } from '../compiler/opcodes.mjs';
import { REP } from '../compiler/types.mjs';
import { insertPolls } from '../compiler/polls.mjs';
import { orderEntryChecks } from '../compiler/registers.mjs';
import { SourceMapCollector } from '../compiler/source-map.mjs';

const load = [OP.CONST, 1, 0, 0];
const done = [OP.RETURN, 1, 0, 0];
const poll = [OP.POLL, 0, 0, 0];
const loads = n => Array(n).fill(load);
const polls = fn => fn.instructions.flatMap(([op], pc) => op === OP.POLL ? [pc] : []);
function program(...functions) {
	return {
		packageVersion: 40, machine: true, handlers: [], sourceMap: new SourceMapCollector(),
		functions: functions.map((instructions, id) => ({ id, instructions })),
		fail(_, message) { throw new Error(message); },
		full(_, message) { throw new Error(message); },
	};
}

test('POLL respects the exact 256-operation bound and disconnected code', () => {
	const compiler = program([...loads(255), done], [...loads(512), done], [done, ...loads(256), done]);
	const unmatched = { ...compiler, packageVersion: 37, machine: false };
	insertPolls(unmatched);
	assert.deepEqual(unmatched.functions.map(polls), [[], [], []]);
	insertPolls(compiler);
	assert.deepEqual(compiler.functions.map(polls), [[], [256, 513], [257]]);
	insertPolls(compiler);
	assert.deepEqual(compiler.functions.map(polls), [[], [256, 513], [257]]);
});

test('POLL covers self loops and retargets both jump forms, handler boundaries and exact source positions', () => {
	const compiler = program([
		load, [OP.JUMP_FALSE, 1, 0, 5], load, [OP.JUMP_FALSE, 1, 0, 2],
		[OP.JUMP, 0, 0, 0], load, done,
	], [[OP.JUMP, 0, 0, 0]]);
	const fn = compiler.functions[0];
	fn.implicitReturns = [2, 5];
	compiler.handlers.push(
		{ function: 0, start: 0, end: 2, catchPC: 5, catchRegister: 1 },
		{ function: 0, start: 5, end: 7, catchPC: 2, catchRegister: 1 },
	);
	const location = (pc, line) => ({ pc, file: 0, line, column: 8 });
	compiler.sourceMap.positions.set(0, [location(2, 12), location(6, 15)]);
	insertPolls(compiler);
	assert.deepEqual(fn.instructions, [
		poll, load, [OP.JUMP_FALSE, 1, 0, 7], poll, load,
		[OP.JUMP_FALSE, 1, 0, 3], [OP.JUMP, 0, 0, 0], load, done,
	]);
	assert.deepEqual(compiler.functions[1].instructions, [poll, [OP.JUMP, 0, 0, 0]]);
	assert.deepEqual(compiler.handlers, [
		{ function: 0, start: 0, end: 3, catchPC: 7, catchRegister: 1 },
		{ function: 0, start: 7, end: 9, catchPC: 3, catchRegister: 1 },
	]);
	assert.deepEqual(fn.implicitReturns, [4, 7]);
	assert.deepEqual(compiler.sourceMap.positions.get(0), [location(3, 12), location(4, 12), location(8, 15)]);
});

test('a backward handler target alone needs a checkpoint, a forward handler starts with a settled count', () => {
	const compiler = program([load, done, load, [OP.THROW, 1, 0, 0]], [...loads(255), [OP.THROW, 1, 0, 0], done]);
	compiler.handlers.push(
		{ function: 0, start: 2, end: 4, catchPC: 0, catchRegister: 2 },
		{ function: 1, start: 0, end: 256, catchPC: 256, catchRegister: 2 },
	);
	insertPolls(compiler);
	assert.deepEqual(compiler.functions.map(polls), [[0], []]);
	assert.deepEqual(compiler.handlers[0], { function: 0, start: 3, end: 5, catchPC: 0, catchRegister: 2 });
});

test('the longest path at a join can skip the fall-through poll', () => {
	// A jump from 253 to 257 bypasses the poll at 256. That branch reaches
	// the last instruction with 256 operations since the previous checkpoint.
	const compiler = program([...loads(253), [OP.JUMP_FALSE, 1, 0, 257], ...loads(5), done]);
	insertPolls(compiler);
	const fn = compiler.functions[0];
	assert.deepEqual(polls(fn), [256, 260]);
	assert.equal(fn.instructions[253][3], 258);
});

test('unconditional jumps, returns, throws and fatal panics have no ordinary fall-through', () => {
	const compiler = program(
		[[OP.JUMP, 0, 0, 256], ...loads(255), done],
		...[done, [OP.THROW, 1, 0, 0], [OP.PANIC, 2, 0, 0]].map(op => [...loads(255), op, ...loads(255), done]),
	);
	insertPolls(compiler);
	assert.deepEqual(compiler.functions.map(polls), [[], [], [], []]);
});

test('adding checkpoints cannot silently exceed the function instruction limit', () => {
	const compiler = program([...loads(65535), done]);
	assert.throws(() => insertPolls(compiler), /65536 instructions/);
});

test('the jump in front of a waiting loop cannot make a function too long', () => {
	const wait = [OP.AWAIT, 2, 1, 0], back = pc => [OP.JUMP, 0, 0, pc];
	const sized = length => program([load, wait, back(1), ...Array(length - 4).fill(done), done]);
	const short = sized(100), long = sized(65534);
	insertPolls(short);
	assert.deepEqual(short.functions[0].instructions.slice(0, 5), [load, back(2), poll, wait, back(2)]);
	insertPolls(long);
	assert.equal(long.functions[0].instructions.length, 65535);
});

test('entry contracts run once and all jumps and handlers respect the checked read span', () => {
	const read = [OP.SEQ_GET, 4, 2, 0];
	const compiler = program([read, [OP.JUMP_FALSE, 1, 0, 3], [OP.JUMP, 0, 0, 0], done]);
	const [fn] = compiler.functions;
	const location = (line, pc) => ({ file: 0, line, column: 3, ...(pc === undefined ? {} : { pc }) });
	const param = line => {
		const node = { pos: 0 };
		compiler.sourceMap.locations.set(node, location(line));
		return node;
	};
	fn.entryChecks = [
		{ register: 0, rep: REP.NUMBER, node: param(1) },
		{ register: 1, rep: REP.BOOL, node: param(2) },
	];
	fn.readChecks = new Map([[0, REP.NUMBER]]);
	fn.implicitReturns = [3];
	compiler.handlers.push({ function: 0, start: 0, end: 1, catchPC: 3, catchRegister: 3 });
	compiler.sourceMap.positions.set(0, [location(4, 0), location(8, 3)]);
	for (let pass = 0; pass < 2; pass++) {
		insertPolls(compiler);
		assert.deepEqual(fn.instructions, [
			[OP.UNBOX, 0, 0, REP.NUMBER], [OP.UNBOX, 1, 1, REP.BOOL],
			poll, read, [OP.UNBOX, 4, 4, REP.NUMBER],
			[OP.JUMP_FALSE, 1, 0, 7], [OP.JUMP, 0, 0, 2], done,
		]);
		assert.deepEqual(compiler.handlers, [{ function: 0, start: 2, end: 5, catchPC: 7, catchRegister: 3 }]);
		assert.deepEqual(fn.implicitReturns, [7]);
		assert.deepEqual(compiler.sourceMap.positions.get(0), [
			location(1, 0), location(2, 1), location(4, 2), location(4, 3), location(4, 4), location(8, 7),
		]);
	}
});

test('a poll precedes a checked read after 255 operations, counting parameter checks', () => {
	const read = [OP.SEQ_GET, 1, 2, 0];
	const check = [OP.UNBOX, 1, 1, REP.NUMBER];
	const compiler = program(...[254, 255, 254].map(n => [...loads(n), read, done]));
	for (const fn of compiler.functions) fn.readChecks = new Map([[fn.instructions.length - 2, REP.NUMBER]]);
	compiler.functions[2].entryChecks = [{ register: 0, rep: REP.NUMBER }];
	insertPolls(compiler);
	const [exact, over, prefixed] = compiler.functions;
	assert.deepEqual(exact.instructions.slice(254), [read, check, poll, done]);
	for (const fn of [over, prefixed]) assert.deepEqual(fn.instructions.slice(255), [poll, read, check, done]);
});

test('the instruction cap counts both entry and read checks even with no added polls', () => {
	function sized(length) {
		// Disconnected returns isolate the size limit from the path length budget.
		const compiler = program([[OP.SEQ_GET, 1, 2, 0], ...Array(length - 1).fill(done)]);
		compiler.functions[0].entryChecks = [{ register: 0, rep: REP.NUMBER }];
		compiler.functions[0].readChecks = new Map([[0, REP.NUMBER]]);
		return compiler;
	}
	const exact = sized(65534);
	insertPolls(exact);
	assert.equal(exact.functions[0].instructions.length, 65536);
	assert.throws(() => insertPolls(sized(65535)), /65536 instructions/);
});

test('entry checks run in parameter order before the plain parameter copies', () => {
	const check = (to, from) => [OP.UNBOX, to, from, REP.NUMBER], copy = (to, from) => [OP.MOVE, to, from, 0];
	const location = (line, pc) => ({ file: 0, line, column: 1, pc });
	const compiler = program([check(3, 3), copy(6, 2), check(5, 1), copy(7, 1), check(4, 0), load, done]);
	const [fn] = compiler.functions;
	compiler.sourceMap.positions.set(0, [location(3, 0), location(1, 2), location(2, 4), location(9, 5)]);
	orderEntryChecks(compiler, fn, 4, [{ start: 0, end: 7, catchPC: 5 }]);
	assert.deepEqual(fn.instructions, [check(4, 0), check(5, 1), check(3, 3), copy(6, 2), copy(7, 1), load, done]);
	assert.deepEqual(compiler.sourceMap.positions.get(0), [location(2, 0), location(1, 1), location(3, 2), location(9, 5)]);

	// Another entry into the prologue, a repeated local or a use of a local
	// ends or prevents the change.
	for (const [code, handlers] of [
		[[check(5, 1), check(4, 0), [OP.JUMP, 0, 0, 1]], []],
		[[check(5, 1), check(4, 0), done], [{ start: 1, end: 3, catchPC: 2 }]],
		[[check(5, 1), check(4, 0), done], [{ start: 0, end: 2, catchPC: 1 }]],
		[[check(4, 1), check(4, 0), done], []],
		[[check(5, 1), copy(6, 5), check(4, 0), done], []],
		[[check(5, 1), [OP.MOVE, 6, 2, 1], check(4, 0), done], []],
	]) {
		const other = program(code);
		orderEntryChecks(other, other.functions[0], 4, handlers);
		assert.equal(other.functions[0].instructions, code);
	}
});
