// SilicTS registers for repeated loads. Project license not selected.
import { OP, REP, writes } from './opcodes.mjs';

// The most loads with a register of their own in one function.
const HELD_LOADS = 8;

const jumps = ([op]) => op === OP.JUMP || op === OP.JUMP_FALSE;
// The registers that a load of a reference reads. 13 is the kind of a field
// with any managed value.
const operandsOf = ([op, , b, c]) => {
	if (op === OP.CELL_GET || op === OP.FIELD_GET && (c >>> 16 & 255) === 13) return [b];
	if (op === OP.SEQ_GET) return [b, c];
};

/**
 * Native code skips a load of a reference while its register and the place that
 * it reads stay the same (aot/src/scalar/refs.rs). Two loads in one register
 * would replace each other in every iteration. The result maps the registers of
 * loads that can repeat in their innermost loop to a number for each of them.
 * Loads of the same place in different loops have the same number.
 */
export function heldLoads(code, registers, reps) {
	const result = new Map(), loops = [];
	for (const [pc, instruction] of code.entries()) if (jumps(instruction) && instruction[3] <= pc) loops.push({ start: instruction[3], end: pc });
	if (!loops.length || !code.some(operandsOf)) return result;
	loops.sort((left, right) => left.end - left.start - (right.end - right.start));
	const joins = new Set(code.filter(jumps).map(instruction => instruction[3]));
	const definitions = new Uint32Array(registers), numbers = new Map();
	for (const instruction of code) for (const register of writes(instruction)) definitions[register]++;
	// The register or constant behind the copies in front of `pc`.
	const origin = (pc, register) => {
		for (let at = pc; at > 0 && at > pc - 64 && !joins.has(at);) {
			const instruction = code[--at], [op, , source, moved] = instruction;
			if (op === OP.JUMP) break;
			if (!writes(instruction).includes(register)) continue;
			if (op === OP.CONST) return `constant ${source}`;
			if (op !== OP.MOVE || moved || code.slice(at + 1, pc).some(other => writes(other).includes(source))) break;
			register = source;
		}
		return register;
	};
	for (const [pc, instruction] of code.entries()) {
		const operands = operandsOf(instruction), [op, value, , c] = instruction;
		if (!operands || definitions[value] !== 1 || reps[value] === REP.STRING) continue;
		const loop = loops.find(({ start, end }) => start <= pc && pc <= end);
		if (!loop) continue;
		loop.written ??= new Set(code.slice(loop.start, loop.end + 1).flatMap(writes));
		loop.places ??= new Map();
		const origins = operands.map(register => origin(pc, register));
		if (origins.some(register => loop.written.has(register) && !result.has(register))) continue;
		const place = [op, ...origins, op === OP.FIELD_GET ? c : 0].join(), count = loop.places.get(place) ?? 0;
		loop.places.set(place, count + 1);
		const key = `${place} ${count}`;
		if (!numbers.has(key)) {
			if (numbers.size === HELD_LOADS) break;
			numbers.set(key, numbers.size);
		}
		result.set(value, numbers.get(key));
	}
	return result;
}
