// SilicTS code of the functions in a package. Project license not selected.
import { compileSourceArtifact } from '../../compiler/index.mjs';
import { OP } from '../../compiler/opcodes.mjs';
import { validateSourceMap } from '../../tools/aot-debug.mjs';
import { packageSections } from '../package-sections.mjs';

/** The functions of a program with the types of their registers and their instructions, each as [op, a, b, c]. */
export function functionCode(source, options = {}) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'app.ts', ...options }), map = validateSourceMap(sourceMap, binary);
	const { functions, types } = packageSections(binary), found = [];
	let at = functions + 2, table = types + 6;
	for (let id = 0; id < binary.readUInt16LE(functions); id++) {
		const count = binary.readUInt32LE(at + 4), registers = binary.readUInt16LE(at + 2);
		const kinds = Array.from({ length: registers }, (_, register) => binary.readUInt16LE(table + 2 + register * 2));
		table += 2 + registers * 2;
		found.push({ ...map.functions[id], registers, types: kinds, code: Array.from({ length: count }, (_, pc) => {
			const from = at + 8 + pc * 8;
			return [binary[from], binary[from + 1], binary.readUInt16LE(from + 2), binary.readUInt32LE(from + 4)];
		}) });
		at += 8 + count * 8;
	}
	return found;
}

/** For each instruction, whether it lies in a loop. */
export function inLoops(code) {
	const inside = code.map(() => false);
	for (const [pc, [op, , , target]] of code.entries()) if ((op === OP.JUMP || op === OP.JUMP_FALSE) && target <= pc) inside.fill(true, target, pc + 1);
	return inside;
}
