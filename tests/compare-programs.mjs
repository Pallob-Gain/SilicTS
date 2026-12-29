// SilicTS tests with many small programs in one package. Project license not selected.
import { compareTyped } from './typed-executors.mjs';

// Each entry has a title, a small program and its output. A program is the text of a TypeScript module.
// It can also have the script lib.js and the typed module dev.ts. One package holds all programs of a test.
// Programs that wait take turns. For these, output has the lines of all programs together.
export function compareAll(t, programs, output) {
	const files = {}, expected = [];
	for (const [i, [, program, ...lines]] of programs.entries()) {
		const own = typeof program === 'string' ? { main: program } : program, name = part => 'p' + (i + 1) + (part === 'main' ? '' : '-' + part);
		for (const [part, text] of Object.entries(own))
			files[name(part) + (part === 'lib' ? '.js' : '.ts')] = text.replace(/'\.\/(lib|dev)\.js'/g, (_, part) => `'./${name(part)}.js'`);
		expected.push(...lines);
	}
	return compareTyped(t, { source: programs.map((_, i) => `import './p${i + 1}.js';`).join(' '), files }, output ?? expected, () => {});
}
