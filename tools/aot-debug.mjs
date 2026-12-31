// SilicTS host-side source locations for native firmware. No project license selected.
import { open, writeFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, dirname } from 'node:path';

const MAX_MAP_BYTES = 16 * 1024 * 1024;
export const packageHash = bytes => createHash('sha256').update(bytes).digest('hex');
export function validateSourceMap(map, binary) {
	if (map?.format !== 'silicts-source-map-v1' || map.packageSha256 !== packageHash(binary)) throw new Error('Source map does not match the compiled package; rebuild the package');
	if (!Array.isArray(map.files) || map.files.length > 16384 || !Array.isArray(map.functions) || map.functions.length > 65536) throw new Error('Invalid source-map tables');
	for (const file of map.files) {
		if (typeof file.path !== 'string' || !file.path.length || file.path.length > 8192 || /[\0\r\n]/.test(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error('Invalid source-map file');
	}
	const seen = new Set();
	let total = 0;
	for (const fn of map.functions) {
		if (!Number.isInteger(fn.id) || fn.id < 0 || fn.id > 65535 || seen.has(fn.id) || typeof fn.name !== 'string' || fn.name.length > 4096 || !Array.isArray(fn.positions)) throw new Error('Invalid source-map function');
		seen.add(fn.id);
		let previous = -1;
		for (const p of fn.positions) {
			if (++total > 1000000 || !Number.isInteger(p.pc) || p.pc <= previous || p.pc > 1000000 || !Number.isInteger(p.file) || !map.files[p.file] || !Number.isInteger(p.line) || p.line < 1 || p.line > 10000000 || !Number.isInteger(p.column) || p.column < 1 || p.column > 1000000) throw new Error('Invalid source-map instruction location');
			previous = p.pc;
		}
	}
	return map;
}

export async function readSourceMap(input, binary) {
	let handle;
	try { handle = await open(`${input}.map.json`, 'r'); }
	catch (error) { if (error.code === 'ENOENT') return null; throw error; }
	try {
		const info = await handle.stat();
		if (!info.isFile() || info.size > MAX_MAP_BYTES) throw new Error('Source map must be a regular file no larger than 16 MiB');
		const data = Buffer.alloc(info.size);
		let offset = 0;
		while (offset < data.length) {
			const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
			if (!bytesRead) throw new Error('Source map changed while being read');
			offset += bytesRead;
		}
		return validateSourceMap(JSON.parse(data.toString('utf8')), binary);
	} finally { await handle.close(); }
}

export function sourceLocation(map, functionId, pc) {
	const matches = map.functions.filter(fn => String(fn.id) === String(functionId) || fn.name === functionId);
	if (!matches.length) throw new Error(`Unknown source-map function: ${functionId}`);
	const fn = matches[0];
	// Exact PCs only: generated bookkeeping must not be attributed to nearby TS.
	const position = fn.positions.find(p => p.pc === pc);
	if (matches.length === 1)
		return position ? { functionId: fn.id, name: fn.name, ...position, ...map.files[position.file] } : null;
	// Startup and callbacks can have separate compiled copies of one declaration.
	// Preserve all candidate IDs and require consensus at the exact PC.
	if (!position || !matches.slice(1).every(candidate => {
		const other = candidate.positions.find(p => p.pc === pc);
		return other && other.file === position.file && other.line === position.line && other.column === position.column;
	})) throw new Error('Ambiguous function name; use its numeric ID');
	return { functionIds: matches.map(candidate => candidate.id), name: fn.name, ...position, ...map.files[position.file] };
}

// LLVM quoted strings use hexadecimal byte escapes, not JSON escapes.
const quoted = value => '"' + [...Buffer.from(value)].map(byte => byte >= 32 && byte < 127 && byte !== 34 && byte !== 92 ? String.fromCharCode(byte) : '\\' + byte.toString(16).padStart(2, '0')).join('') + '"';
export function annotateLlvm(llvm, map) {
	// AOT uses numbered tuples for position alias scopes and branch weights.
	// Keep these intact and allocate the debug nodes after the native tuples.
	if (/!llvm\.dbg\.cu|!llvm\.module\.flags|!dbg\b|!DI\w+/.test(llvm))
		throw new Error('LLVM input already contains debug metadata; source mapping requires undecorated compiler output');
	let next = 0;
	for (const [, id, tuple] of llvm.matchAll(/!(\d+)\s*=\s*((?:distinct )?!\{)?/g)) {
		if (!tuple || Number(id) !== next) throw new Error('Unexpected compiler metadata in LLVM input');
		next++;
	}
	const metadata = [], add = body => { const id = next++; metadata.push(`!${id} = ${body}`); return id; };
	const empty = add('!{}');
	const files = map.files.map(file => add(`!DIFile(filename: ${quoted(basename(file.path))}, directory: ${quoted(dirname(file.path))}, checksumkind: CSK_SHA256, checksum: ${quoted(file.sha256)})`));
	if (!files.length) return llvm;
	const unit = add(`distinct !DICompileUnit(language: DW_LANG_C_plus_plus, file: !${files[0]}, producer: "SilicTS LLVM AOT", isOptimized: true, runtimeVersion: 0, emissionKind: FullDebug)`);
	const type = add(`!DISubroutineType(types: !${empty})`);
	const functions = new Map(map.functions.map(fn => [fn.id, { ...fn, byPc: new Map(fn.positions.map(p => [p.pc, p])) }]));
	let active, pc, scope, multiline = false;
	const locations = new Map();
	const result = llvm.split('\n').map(line => {
		const definition = /^define\b.*?@((?:uvm_aot_fn_|uvm_aot_scalar_kernel_|uvm_aot_scalar_adapter_)(\d+)[\w]*)\(/.exec(line);
		if (definition) {
			active = functions.get(Number(definition[2])); pc = undefined; multiline = false;
			const first = active?.positions[0];
			if (!first) { active = undefined; return line; }
			scope = add(`distinct !DISubprogram(name: ${quoted(active.name)}, linkageName: ${quoted(definition[1])}, scope: !${files[first.file]}, file: !${files[first.file]}, line: ${first.line}, type: !${type}, scopeLine: ${first.line}, spFlags: DISPFlagDefinition | DISPFlagOptimized, unit: !${unit}, retainedNodes: !${empty})`);
			return line.replace(/\{\s*$/, `!dbg !${scope} {`);
		}
		if (line === '}') { active = undefined; return line; }
		if (!active) return line;
		const block = /^pc_(\d+):/.exec(line);
		if (block) pc = Number(block[1]);
		const marker = /^\s*; silicts-pc (\d+)\s*$/.exec(line);
		if (marker) pc = Number(marker[1]);
		if (/^\s*; silicts-internal\s*$/.test(line) || /^(?:entry|invalid_resume|invalid_fallthrough|primitive_reload_trap|guard_fallback):/.test(line)) pc = undefined;
		if (/^\s*switch\b/.test(line) && !line.includes(']')) { multiline = true; return line; }
		if (multiline) { if (/^\s*\]/.test(line)) multiline = false; return line; }
		if (!/^\s+(?:%[^=]+ = |(?:ret|br|call|store|unreachable)\b)/.test(line)) return line;
		// Labels locate strict operations; explicit markers locate individual
		// operations inside fused scalar regions and native leaf kernels.
		// LLVM requires a location on calls to inlinable definitions whenever
		// the caller has debug info. Line zero explicitly marks bookkeeping;
		// omitting it would make LLVM discard the entire module's debug data.
		const position = active.byPc.get(pc) ?? { file: active.positions[0].file, line: 0, column: 0 };
		const key = `${scope}:${position.file}:${position.line}:${position.column}`;
		if (!locations.has(key)) {
			const lexical = add(`!DILexicalBlockFile(scope: !${scope}, file: !${files[position.file]}, discriminator: 0)`);
			locations.set(key, add(`!DILocation(line: ${position.line}, column: ${Math.min(position.column, 65535)}, scope: !${lexical})`));
		}
		return `${line}, !dbg !${locations.get(key)}`;
	});
	const debugVersion = add('!{i32 2, !"Debug Info Version", i32 3}');
	const dwarfVersion = add('!{i32 2, !"Dwarf Version", i32 4}');
	return result.join('\n') + `\n!llvm.dbg.cu = !{!${unit}}\n!llvm.module.flags = !{!${debugVersion}, !${dwarfVersion}}\n` + metadata.join('\n') + '\n';
}

// The app descriptor hashes the ELF including DWARF. Name each firmware
// source by its stable map index and basename, keeping full paths in the
// local sidecar for symbolication. Equal basenames remain distinguishable.
export function firmwareDebugMap(map) {
	if (!map) return map;
	return { ...map, files: map.files.map((file, i) => ({
		...file, path: 'silicts-ts/' + i + '/' + basename(file.path),
	})) };
}

export function restoreFirmwareSources(text, map) {
	if (!map) return text;
	return text.replace(/\bsilicts-ts[\\/](\d+)[\\/]/g, (prefix, id, offset) => {
		const path = map.files[id]?.path;
		if (!path) return prefix;
		const name = basename(path);
		if (!text.startsWith(name, offset + prefix.length)) return prefix;
		return path.slice(0, -name.length);
	});
}

export async function annotateLlvmFile(path, map) {
	if (map) await writeFile(path, annotateLlvm(await readFile(path, 'utf8'), map));
}
