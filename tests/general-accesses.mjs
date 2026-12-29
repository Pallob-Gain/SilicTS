// SilicTS count of the operations that find a field by its name. Project license not selected.
import { compileSourceArtifact } from '../compiler/index.mjs';
import { VALUE } from '../compiler/library.mjs';
import { OP } from '../compiler/opcodes.mjs';
import { instructionOffset } from './package-sections.mjs';

/** The number of reads and stores that find a field by its name, in the whole program or in the function `only`. */
export function generalAccesses(source, { files, only } = {}) {
	const { binary, sourceMap } = compileSourceArtifact(source, { fileName: 'fixture.ts', files });
	return sourceMap.functions.filter(({ name }) => !only || name === only).reduce((sum, { id }) => {
		const start = instructionOffset(binary, id);
		for (let i = 0; i < binary.readUInt32LE(start - 4); i++) {
			const at = start + i * 8;
			if (binary[at] === OP.VALUE_OP && [VALUE.GET, VALUE.SET].includes(binary.readUInt16LE(at + 2))) sum++;
		}
		return sum;
	}, 0);
}
