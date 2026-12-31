#!/usr/bin/env node
// SilicTS offline firmware and source-map decoder. No project license selected.
import { readFile, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { readSourceMap, sourceLocation, packageHash, restoreFirmwareSources } from './aot-debug.mjs';
import { firmwarePathLocations, localPathPrefixes, mapFirmwarePaths } from './firmware-paths.mjs';

// host-v1 is emitted only for fatal typed and execution traps (runtime/src/typed/panic.rs).
// Preserve the runtime's decimal spelling, including i64/u64 and negative zero.
function typedPanic(prefix) {
	const header = 'console.error: RuntimeError: ';
	if (prefix.length > 128 || !prefix.startsWith(header) || !prefix.endsWith(' ')) return;
	const code = prefix.slice(header.length, -1);
	switch (code) {
		case 'P1': return 'panic: unwrap of null or undefined';
		case 'P2': return 'panic: reached unreachable code';
		case 'P3': return 'panic: missing required key';
		case 'P4': return 'panic: typed violation';
		case 'C1': return 'optimized native checkpoints require an unlimited instruction budget';
		case 'C2': return 'native checkpoint exceeds 256 instructions';
		case 'C3': return 'instruction pointer out of bounds';
		case 'C4': return 'invalid native reference projection';
		case 'C5': return 'native catch without an application exception';
		case 'C6': return 'native return without a caller';
		case 'C7': return 'native function returned without a value';
		case 'C8': return 'invalid native function status';
		case 'C9': return 'invalid native import';
		case 'C10': return 'invalid native call arguments';
		case 'C11': return 'invalid native execution completion';
		case 'C12': return 'invalid register';
		case 'C13': return 'invalid call arguments';
		case 'C14': return 'invalid call target';
		case 'C15': return 'invalid JSON decode arguments';
		case 'C16': return 'invalid buffer arguments';
		case 'C17': return 'invalid buffer operation arguments';
		case 'C18': return 'invalid scalar operation';
		case 'C19': return 'invalid native JSON operation';
		case 'C20': return 'invalid ordinary value arguments';
		case 'C21': return 'invalid string switch arguments';
		case 'C22': return 'invalid number list arguments';
		case 'C23': return 'invalid numeric source';
		case 'C24': return 'invalid opcode';
		case 'C25': return 'fixed AOT firmware requires native execution';
		case 'C26': return 'instruction budget exhausted';
		case 'C27': return 'native scalar entry exceeds 256 slots';
		case 'C28': return 'invalid native Boolean';
		case 'C29': return 'mounted application resources cannot be accessed from a worker thread';
		case 'C30': return 'cannot await while holding a thread mutex or Shared update lock';
		case 'C31': return 'native binding is not transferable to an application worker thread';
		case 'C32': return 'native call argument count mismatch';
		case 'C33': return 'call stack depth exceeds 32 frames';
		case 'C34': return 'uninitialized register';
		case 'C35': return 'unverified clock collection hint';
		case 'C36': return 'invalid strict native continuation';
		case 'C37': return 'invalid native scalar kernel result';
		case 'C38': return 'invalid async execution completion';
		case 'C39': return 'invalid async status';
		case 'C40': return 'missing async exception';
		case 'C41': return 'invalid async argument window';
		case 'C42': return 'invalid async operation';
		case 'C43': return 'invalid async completion';
		case 'C44': return 'invalid collection receiver flag';
		case 'C45': return 'closure capture count mismatch';
		case 'C46': return 'expected a captured variable';
		case 'C47': return 'missing method receiver';
		case 'C48': return 'missing argument array';
		case 'C49': return 'invalid thread arguments';
		case 'C50': return 'invalid iterator builtin method';
		case 'C51': return 'generator storage exceeds 4 MiB';
	}
	const payload = /^P([56]) (-?(?:\d+(?:\.\d+)?(?:e[+-]?\d+)?|inf|NaN)) (\d+)$/.exec(code);
	if (!payload) return;
	const [, id, number, length] = payload;
	return id === '5' ? `panic: index ${number} outside sequence of length ${length}` :
		`panic: invalid array length ${number} for length ${length}`;
}

async function bounded(path, max) {
	const info = await stat(path);
	if (!info.isFile() || info.size > max) throw new Error(`Invalid or oversized debug input: ${path}`);
	const bytes = await readFile(path);
	if (bytes.length > max) throw new Error('Debug input grew beyond its size limit');
	return bytes;
}
export async function debugFirmware(args) {
	const directory = resolve(args.shift() ?? '');
	const options = {}, addresses = [];
	while (args.length) {
		const key = args.shift();
		if (['--function', '--pc', '--trace', '--addr2line'].includes(key)) {
			if (options[key] !== undefined || !args.length) throw new Error(`Missing or repeated ${key}`);
			options[key] = args.shift();
		} else if (/^0x[0-9a-fA-F]{1,16}$/.test(key)) addresses.push(key);
		else throw new Error(`Unknown debug argument: ${key}`);
	}
	const manifest = JSON.parse((await bounded(join(directory, 'firmware.json'), 4 * 1024 * 1024)).toString('utf8'));
	const binary = await bounded(join(directory, 'application.uvm'), 8 * 1024 * 1024);
	if (manifest.packageSha256 !== packageHash(binary)) throw new Error('Firmware manifest and application package do not match');
	const map = await readSourceMap(join(directory, 'application.uvm'), binary);
	const results = [];
	// Remapped build paths (silicts/, cargo/, rust/) back to this machine's
	// directories. The ESP tools locate cargo and the Rust sources.
	let local;
	async function localPaths(text) {
		if (!manifest.debug?.pathPrefixes) return text;
		local ??= localPathPrefixes(manifest.debug.pathPrefixes, await firmwarePathLocations());
		return mapFirmwarePaths(text, local);
	}
	function location(fn, pc, panic) {
		if (panic) results.push(panic);
		if (!map && panic) {
			results.push(`${fn}, pc ${pc} (no source map)`);
			return;
		}
		if (!map) throw new Error('This firmware has no source map; rebuild its .uvm package with current tooling');
		if (!/^\d+$/.test(String(pc))) throw new Error('--pc must be a non-negative integer');
		const p = sourceLocation(map, fn, Number(pc));
		results.push(p ? `${p.name} [function ${p.functionId ?? p.functionIds.join('/')}, pc ${pc}]\n${p.path}:${p.line}:${p.column}${p.generated ? ' (generated source)' : ''}` : `${fn}, pc ${pc}: compiler-generated instruction without a source location`);
	}
	if (options['--function'] !== undefined) {
		if (options['--pc'] === undefined) throw new Error('--function requires --pc');
		location(options['--function'], options['--pc']);
	} else if (options['--pc'] !== undefined) throw new Error('--pc requires --function');
	if (options['--trace']) {
		const trace = (await bounded(resolve(options['--trace']), 4 * 1024 * 1024)).toString('utf8');
		for (const line of trace.split(/\r?\n/)) {
			for (const match of line.matchAll(/\([^()]*? in ([^,]+), pc (\d+)\)/g)) {
				const panic = manifest.debug?.panicSites === 'host-v1' && match.index + match[0].length === line.length
					? typedPanic(line.slice(0, match.index)) : undefined;
				location(match[1], match[2], panic);
			}
			if (/Backtrace:/i.test(line)) for (const match of line.matchAll(/(0x[0-9a-fA-F]+):0x[0-9a-fA-F]+/g)) addresses.push(match[1]);
			// Rust panics name their source location (runtime or std).
			const rust = /panicked at (.+)$/.exec(line);
			if (rust) results.push(`Rust panic at ${await localPaths(rust[1])}`);
		}
	}
	if (addresses.length) {
		if (addresses.length > 2048) throw new Error('At most 2048 backtrace addresses are supported');
		const elf = join(directory, 'firmware.elf');
		const elfBytes = await bounded(elf, 128 * 1024 * 1024);
		if (!manifest.debug?.elfSha256 || manifest.debug.elfSha256 !== packageHash(elfBytes)) throw new Error('ELF identity is missing or mismatched; rebuild firmware before decoding addresses');
		let decoder = options['--addr2line'];
		if (!decoder) {
			const { ensureEspTools } = await import('./setup-esp.mjs');
			const tools = await ensureEspTools({ setup: false });
			decoder = tools.gcc.replace(/gcc(\.exe)?$/, 'addr2line$1');
		}
		const run = spawnSync(decoder, ['-a', '-f', '-C', '-i', '-e', elf, ...addresses], { windowsHide: true, encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
		if (run.error || run.status !== 0) throw new Error(run.error?.message ?? run.stderr);
		results.push(restoreFirmwareSources(await localPaths(run.stdout.trim()), map));
	}
	if (!results.length) throw new Error('Usage: node tools/debug-firmware.mjs DIRECTORY --function ID_OR_NAME --pc PC | --trace SERIAL_LOG | 0xADDRESS ...');
	return results.join('\n\n');
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	try { console.log(await debugFirmware(process.argv.slice(2))); }
	catch (error) { console.error(`SilicTS debug: ${error.message}`); process.exitCode = 1; }
}
