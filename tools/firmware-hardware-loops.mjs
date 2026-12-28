// SilicTS zero-overhead loops in the application object. Project license not selected.
// `--hardware-loops on` lets LLVM lower counted loops without calls to the
// Xtensa loop option. Only the application object (generated bodies and the
// inlined or retained prelude) is compiled this way. ESP-IDF saves LBEG, LEND
// and LCOUNT only in interrupt frames. A voluntary task switch does not, but it
// starts with a call, and the checks reject a loop that can reach one.
import { readFile, rm, writeFile } from 'node:fs/promises';
import { emittedFunction } from './aot-lowering.mjs';
import { layoutHardwareLoops } from './firmware-loop-layout.mjs';
import { checkHardwareLoops, losesLoopCount } from './firmware-xtensa-transfers.mjs';

export function hardwareLoopsEnabled(value, mode) {
	if (value === undefined) return false;
	if (!['on', 'off'].includes(value)) throw new Error('--hardware-loops must be on or off');
	if (mode !== 'aot') throw new Error('--hardware-loops requires --mode aot');
	return value === 'on';
}

// Function bodies in GNU objdump -d output, in object order.
function functions(disassembly) {
	const bodies = [];
	for (const line of disassembly.split(/\r?\n/)) {
		const header = /^[\da-f]+ <(.+)>:$/i.exec(line);
		if (header) bodies.push({ name: header[1], lines: [] });
		else bodies.at(-1)?.lines.push(line);
	}
	return bodies;
}
const instruction = /^\s*([\da-f]+):\s+([\w.]+)/i;

// Loops in object order whose first instruction crosses an aligned four-byte
// fetch. A two-byte nop before the loop always moves it to a valid place.
function crossing(disassembly) {
	const found = [];
	let count = 0;
	for (const { lines } of functions(disassembly)) {
		const code = lines.map(line => instruction.exec(line)).filter(Boolean);
		for (const [i, [, , op]] of code.entries()) if (op.startsWith('loop')) {
			const [, at, first] = code[i + 1] ?? [];
			if (at === undefined || parseInt(at, 16) % 4 + (first.endsWith('.n') ? 2 : 3) > 4) found.push(count);
			count++;
		}
	}
	return { count, found };
}

// LLVM IR text in which the named functions cannot use the loop instructions.
function withoutLoops(llvm, names) {
	const found = new Set();
	const text = llvm.replace(/^define [^@\n]*@([\w.$]+)\(.*\)(?: (?:local_)?unnamed_addr)?/gm, (head, name) => {
		if (!names.has(name)) return head;
		found.add(name);
		return head + ' "target-features"="-loop"';
	});
	for (const name of names) if (!found.has(name)) throw new Error(`LLVM cannot compile ${name} with hardware loops. Use --hardware-loops off`);
	return text;
}

/**
 * Compile the application with hardware loops. `compile(args)` runs clang with
 * the target flags, `disassemble(file)` returns objdump -d text. LLVM can
 * replace the count of a loop, see `losesLoopCount`, or emit a loop that cannot
 * be assembled or checked. Such a function is compiled again with ordinary
 * loops. Returns the number of joined loops, of loops with an unsupported shape
 * and the names of these functions.
 */
export async function compileHardwareLoops({ ir, ...options }) {
	const ordinary = new Set(), copy = options.assembly + '.ll';
	try {
		for (;;) {
			const { unfit, joined, skipped } = await assembleLoops({ ...options, ir: ordinary.size ? copy : ir });
			const names = unfit.length ? unfit : functions(options.disassemble(options.object)).filter(({ lines }) => losesLoopCount(lines)).map(({ name }) => name);
			if (!names.length) return { joined, skipped, ordinary: [...ordinary].sort() };
			const module = await readFile(ir, 'utf8');
			for (const name of new Set(names.map(symbol => module.includes(`@${symbol}(`) ? symbol : emittedFunction(symbol)))) {
				if (ordinary.has(name)) throw new Error(`LLVM ignores the loop setting of ${name}`);
				ordinary.add(name);
			}
			await writeFile(copy, withoutLoops(module, ordinary));
		}
	} finally {
		await rm(copy, { force: true });
	}
}

// LLVM prints the literals of a function before its section starts. Behind a
// jump table the assembler would put them into a section of read-only data,
// which is linked too far away from the code.
const literalsInCode = text => text.replace(/^(\t\.literal_position\n(?:\t\.literal .*\n)+)(\t\.section\t\.rodata.*\n\t\.section\t\.text.*\n)/gm, '$2$1');

// Join the split loop bodies in the assembly text and assemble it. The pinned
// LLVM does not always align the first loop instruction, so the text gets one
// `nop.n` where the assembled object needs it.
async function assembleLoops({ flags, ir, assembly, object, compile, disassemble }) {
	compile([...flags, '-mllvm', '--disable-xtensa-hwloops=false', '-x', 'ir', '-S', ir, '-o', assembly]);
	const { text: arranged, joined, skipped, unfit } = layoutHardwareLoops(await readFile(assembly, 'utf8'));
	if (unfit.length) return { unfit };
	// LLVM aligns some loops with one or two long nops. One short nop is enough.
	await writeFile(assembly, literalsInCode(arranged).replace(/^(?:\tnop\n)+(?=\tloop\t)/gm, ''));
	for (let pass = 0; ; pass++) {
		compile([...flags, '-fintegrated-as', '-x', 'assembler', '-c', assembly, '-o', object]);
		const { count, found } = crossing(disassemble(object));
		const text = await readFile(assembly, 'utf8'), starts = [...text.matchAll(/^\tloop\w*\t/gm)];
		if (starts.length !== count) throw new Error('Hardware loops differ between assembly and object');
		if (!found.length) return { joined, skipped, unfit };
		// Padding one loop moves the later loops of its function. A loop that
		// has a pad already loses it, so no loop gets more than one.
		if (pass > count) throw new Error('Cannot align the hardware loops of the application');
		const pad = '\tnop.n\n';
		let result = '', from = 0;
		for (const loop of found) {
			const before = text.slice(from, starts[loop].index);
			result += before.endsWith(pad) ? before.slice(0, -pad.length) : before + pad;
			from = starts[loop].index;
		}
		await writeFile(assembly, result + text.slice(from));
	}
}

/** Names of the functions with hardware loops in an application object. */
export function hardwareLoopFunctions(disassembly) {
	return functions(disassembly).filter(({ name, lines }) => checkHardwareLoops(lines, name)).map(({ name }) => name);
}

/**
 * Check and count the linked loops of the named functions. `symbols` is GNU
 * nm -C -S --defined-only output and `dump(start, stop)` disassembles the ELF.
 * The linker may drop unreferenced functions.
 */
export function linkedHardwareLoops(names, symbols, dump) {
	const wanted = new Set(names), found = new Map();
	for (const line of symbols.split(/\r?\n/)) {
		const entry = /^\s*([\da-f]+)\s+([\da-f]+)\s+[TtWw]\s+(.+?)\s*$/i.exec(line);
		if (!entry || !wanted.has(entry[3])) continue;
		const start = parseInt(entry[1], 16), lines = dump(start, start + parseInt(entry[2], 16)).split(/\r?\n/);
		if (!lines.some(line => instruction.test(line))) throw new Error('Missing linked application disassembly');
		const loops = checkHardwareLoops(lines, entry[3]);
		if (!loops || found.has(entry[3])) throw new Error('Ambiguous or missing hardware loops in ' + entry[3]);
		found.set(entry[3], loops);
	}
	const functions = Object.fromEntries([...found].sort(([a], [b]) => a < b ? -1 : 1));
	return { version: 1, loops: Object.values(functions).reduce((sum, count) => sum + count, 0), functions };
}
