// SilicTS RISC-V linked control transfers. MIT licensed.
// Decode GNU objdump -d --no-show-raw-insn operands, never an annotated
// nearest symbol. Unproved indirect destinations stay in the audit.
const directTarget = value => /^(?:0x)?[0-9a-f]+$/i.test(value) ? Number.parseInt(value, 16) : undefined;
const conditional = /^b(?:eq|ne|lt|le|gt|ge)(?:u|z)?$/;
const zero = value => value === 'zero' || value === 'x0';
const ra = value => value === 'ra' || value === 'x1';

export function collectRiscvTransfers(lines, start, stop) {
	const instructions = [], incoming = new Set();
	for (const line of lines) {
		const raw = /^\s*([\da-f]+):\s+([\w.]+)\s*(.*)$/i.exec(line);
		if (!raw) continue;
		const at = Number.parseInt(raw[1], 16), op = raw[2].replace(/^c\./, '');
		const operands = raw[3].split(/[<#]/, 1)[0].trim().split(/\s*,\s*/);
		const target = directTarget(operands.at(-1));
		if ((conditional.test(op) || op === 'j' || op === 'jal') && target !== undefined) incoming.add(target);
		instructions.push({ at, op, operands, target });
	}
	if (!instructions.length) throw new Error('Missing linked application disassembly');
	const edges = [];
	for (const [i, { at, op, operands, target }] of instructions.entries()) {
		let dest, tail;
		if (op === 'jal' || op === 'j' || conditional.test(op)) {
			dest = target;
			tail = op !== 'jal' || zero(operands[0]);
		} else if (op === 'jalr' || op === 'jr') {
			tail = op === 'jr' || zero(operands[0]);
			const address = /^(-?\d+)\((\w+)\)$/.exec(operands.at(-1));
			const base = address?.[2] ?? operands.at(-1);
			const offset = Number(address?.[1] ?? 0);
			const prev = instructions[i - 1];
			// GNU emits AUIPC+JALR for long calls, including tail calls via t1.
			// The low half cannot be entered separately with a different base.
			if ((prev?.op === 'auipc' || prev?.op === 'lui') && prev.at + 4 === at &&
				prev.operands[0] === base && !zero(base) && !incoming.has(at) &&
				Number.isInteger(Number(prev.operands[1])) && offset >= -2048 && offset <= 2047) {
				const upper = Number(prev.operands[1]) << 12;
				dest = (((prev.op === 'auipc' ? prev.at : 0) + upper + offset) & ~1) >>> 0;
			} else if (tail && ra(base) && offset === 0) continue; // unaliased ret
		} else continue;
		if (tail && dest >= start && dest < stop) continue;
		edges.push({ at, dest });
	}
	return edges;
}
