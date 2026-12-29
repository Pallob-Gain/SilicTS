// SilicTS equal code in ordinary and async functions. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { cases, finish, paritySource, protect } from './async-parity-fixtures.mjs';
import { instructionOffset } from './package-sections.mjs';

const opName = new Map(Object.entries(OP).map(([name, code]) => [code, name]));

/** The sorted operations inside the loops of each function. */
function loops(source, options) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'parity.ts', ...options }), result = new Map();
	for (const { id, name } of sourceMap.functions) {
		const start = instructionOffset(binary, id), length = binary.readUInt32LE(start - 4), inside = new Set(), found = [];
		const read = pc => { const at = start + pc * 8; return { op: binary[at], b: binary.readUInt16LE(at + 2), c: binary.readUInt32LE(at + 4) }; };
		for (let pc = 0; pc < length; pc++) {
			const { op, c } = read(pc);
			if (op === OP.JUMP && c <= pc) for (let at = c; at <= pc; at++) inside.add(at);
		}
		for (const pc of inside) {
			const { op, b } = read(pc);
			// The call itself has another operation. Only the await is new.
			if (op !== OP.AWAIT) found.push(op === OP.VALUE_OP ? `VALUE_OP ${b}` : op === OP.ASYNC_CALL ? 'CALL' : opName.get(op));
		}
		result.set(name, found.sort());
	}
	return result;
}

const forms = [['the async form', 'async'], ['the waits form', 'waits'], ['a try block', 'plain', protect],
	['a try block in the async form', 'async', protect], ['a try block in the waits form', 'waits', protect],
	['a finally block', 'plain', finish], ['a finally block in the async form', 'async', finish], ['a finally block in the waits form', 'waits', finish]];
// The handler or the cleanup of an expanded method lies in the loop.
const handling = new Map([[protect, ['MOVE', 'THROW', 'JUMP']], [finish, ['MOVE', 'THROW', 'JUMP', 'CONST', 'PRIMITIVE']]]);
// The first round expands the calls of small functions. An ordinary helper of
// `also` then has no code of its own, and its loop belongs to the case. The
// async one waits for its callback in that loop. Such a body needs its own
// activation, so this one call stays. The second round compares the helpers.
for (const [round, options] of [['', {}], [' with all calls', { expandCalls: false }]]) {
	const plain = loops(paritySource('plain'), options);
	for (const [title, form, change = source => source] of forms) {
		const other = loops(change(paritySource(form)), options);
		for (const name of Object.keys(cases).flatMap(name => [name, ...round && cases[name].also || []])) test(`${name}: ${title} adds no operation to its loops${round}`, () => {
			assert.ok(plain.get(name)?.length && other.get(name).length, 'the case needs a loop');
			const known = [...plain.get(name), ...!round && form !== 'plain' && cases[name].also ? ['CALL'] : []];
			assert.deepEqual(other.get(name).filter(op => {
				const at = known.indexOf(op);
				if (at >= 0) known.splice(at, 1);
				return at < 0 && !handling.get(change)?.includes(op);
			}), []);
		});
	}
}
