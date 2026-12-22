// uVM LLVM AOT build orchestration. Project license not yet selected.
import { selectEmitter } from './ownership-audit.mjs';
import { existsSync } from 'node:fs';
import { constants as fsConstants } from 'node:fs';
import { mkdir, mkdtemp, open, lstat, realpath, readFile, writeFile, rename, unlink, rm, link, stat } from 'node:fs/promises';
import { readSourceMap, annotateLlvmFile } from './aot-debug.mjs';
import { buildPrelude, layoutHeader } from './aot-layout.mjs';
import { aotLoweringArgs, expectedAotLowering, readAotLowering, requireCurrentPackage, TYPED_AOT_ABI_VERSION } from './aot-lowering.mjs';
import { formatLoopReport, integerLoopArgs, integerLoopsEnabled, integerLoopSummary, readLlvmHeader, readLoopReport } from './aot-integer-loops.mjs';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, basename, resolve, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from '../compiler/bytecode.mjs';
import { nativeRegistryForProject, prepareNativeBuild } from './libraries.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const LLVM_MAJOR = 20;
export const LLVM_VERSION = '20.1.8';
const executableSuffix = process.platform === 'win32' ? '.exe' : '';

function run(command, args, options = {}) {
	const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', windowsHide: true,
		timeout: 180000, maxBuffer: 8 * 1024 * 1024, ...options });
	if (result.error) throw new Error(`Could not run ${command}: ${result.error.message}`);
	if (result.status !== 0) throw new Error(`${basename(command)} failed (${result.status ?? result.signal}):\n${result.stderr || result.stdout || ''}`);
	if (/ignoring invalid debug info/.test(result.stderr ?? '')) throw new Error(`LLVM rejected source locations:\n${result.stderr}`);
	return result.stdout;
}

export function inspectClang(path) {
	const version = run(path, ['--version'], { timeout: 10000 }).trim().split(/\r?\n/)[0];
	const match = /clang version (\d+)\.(\d+)\.(\d+)/i.exec(version);
	if (!match) throw new Error(`Could not identify LLVM Clang: ${version}`);
	return { path, version, major: Number(match[1]), target: run(path, ['-dumpmachine'], { timeout: 10000 }).trim() };
}

export function findClang(explicit) {
	const requested = explicit ?? process.env.UVM_CLANG;
	if (requested) { inspectClang(requested); return requested; }
	const candidates = [
		process.env.UVM_LLVM_DIR && join(process.env.UVM_LLVM_DIR, 'bin', `clang${executableSuffix}`),
		join(root, '.cache', 'llvm', LLVM_VERSION, 'bin', `clang${executableSuffix}`),
		'clang',
		...(process.platform === 'win32' ? ['C:/Program Files/LLVM/bin/clang.exe'] : []),
	].filter(Boolean);
	for (const candidate of candidates) {
		try { if (inspectClang(candidate).major === LLVM_MAJOR) return candidate; } catch {}
	}
	throw new Error(`LLVM ${LLVM_MAJOR} is required for AOT (tested with ${LLVM_VERSION}). Install LLVM or set UVM_CLANG to clang's executable path. See docs/aot-guide.md.`);
}

export function parseAot(args) {
	const result = { command: 'aot', opt: '2' };
	const names = { '-o': 'output', '--output': 'output', '--clang': 'clang', '--opt': 'opt', '--emit-ir': 'emitIr', '--target': 'target',
		'--integer-loops': 'integerLoops', '--loop-report': 'loopReport' };
	const seen = new Set();
	for (let i = 0; i < args.length; i++) {
		const argument = args[i];
		if (argument === '--fixed-shape' || argument === '--legacy-lowering') {
			const key = argument === '--fixed-shape' ? 'fixedShape' : 'legacyLowering';
			if (result[key]) throw new Error(`Repeated AOT option: ${argument}`);
			result[key] = true;
		} else if (names[argument]) {
			const key = names[argument];
			if (seen.has(key)) throw new Error(`Repeated AOT option: ${argument}`);
			seen.add(key);
			const value = args[++i];
			if (!value || value.startsWith('-')) throw new Error(`Missing value for ${argument}`);
			result[key] = ['output', 'emitIr', 'loopReport'].includes(key) ? resolve(value) : value;
		} else if (argument.startsWith('-')) throw new Error(`Unknown AOT option: ${argument}`);
		else if (result.input) throw new Error(`Unexpected AOT argument: ${argument}`);
		else result.input = resolve(argument);
	}
	if (!result.input) throw new Error('aot requires a compiled .uvm package');
	if (!['0', '1', '2', '3', 's', 'z'].includes(result.opt)) throw new Error('AOT optimization must be 0, 1, 2, 3, s, or z');
	if (result.target && result.target !== 'host') throw new Error('Use --target host for desktop AOT, or the firmware command for an ESP32-S3 ELF and flash image.');
	if (result.integerLoops !== undefined && !['on', 'off'].includes(result.integerLoops)) throw new Error('--integer-loops must be on or off');
	if (result.integerLoops !== undefined && result.legacyLowering) throw new Error(`--integer-loops needs ABI v${TYPED_AOT_ABI_VERSION} lowering, without --legacy-lowering`);
	if (result.loopReport && (!result.fixedShape || result.legacyLowering)) throw new Error('--loop-report needs --fixed-shape without --legacy-lowering');
	return result;
}

async function regularDestination(file) {
	try {
		const metadata = await lstat(file);
		if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`Output must be a regular file, not a link: ${file}`);
	} catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function boundedRead(file, maximum, expected) {
	const metadata = await lstat(file);
	if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`Input must be a regular file, not a link: ${file}`);
	const handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
	try {
		const current = await handle.stat();
		if (!current.isFile() || current.size > maximum || (expected !== undefined && current.size !== expected)) throw new Error(`Invalid file size: ${file}`);
		const data = Buffer.alloc(current.size);
		let offset = 0;
		while (offset < data.length) {
			const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
			if (!bytesRead) throw new Error(`Input changed while being read: ${file}`);
			offset += bytesRead;
		}
		if ((await handle.read(Buffer.alloc(1), 0, 1, offset)).bytesRead) throw new Error(`Input grew while being read: ${file}`);
		return data;
	} finally { await handle.close(); }
}

async function copyAssets(packageDirectory, outputDirectory, assets) {
	const external = assets.filter(asset => asset.storage === 'external');
	if (!external.length) return;
	const source = join(packageDirectory, 'assets');
	const destination = join(outputDirectory, 'assets');
	await mkdir(destination, { recursive: true });
	for (const directory of [source, destination]) {
		const metadata = await lstat(directory);
		if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error(`Asset directory must not be a link: ${directory}`);
		if (dirname(await realpath(directory)) !== await realpath(dirname(directory))) throw new Error(`Asset directory escapes its package: ${directory}`);
	}
	for (const asset of external) {
		if (!/^assets\/[0-9a-f]{64}\.(rgba8|rgb565|rgb565a8|bin|ttf)$/.test(asset.path) || !Number.isSafeInteger(asset.byteLength) || asset.byteLength < 0 || asset.byteLength > 4 * 1024 * 1024)
			throw new Error('Invalid external asset descriptor');
		const file = join(packageDirectory, asset.path);
		if (dirname(await realpath(file)) !== await realpath(source)) throw new Error(`Asset escapes its package: ${file}`);
		const bytes = await boundedRead(file, 4 * 1024 * 1024, asset.byteLength);
		if (crc32(bytes) !== (asset.crc32 ?? asset.checksum)) throw new Error(`Asset checksum mismatch: ${file}`);
		const target = join(outputDirectory, asset.path);
		if (existsSync(target)) {
			const previous = await boundedRead(target, bytes.length, bytes.length);
			if (!previous.equals(bytes)) throw new Error(`Asset collision: ${target}`);
			continue;
		}
		const temporary = join(destination, `.uvm-aot-${randomUUID()}.tmp`);
		await writeFile(temporary, bytes, { flag: 'wx' });
		try { await link(temporary, target); } finally { await unlink(temporary); }
	}
}

function buildRuntime(quiet) {
	return run('cargo', ['build', '--release', '-p', 'uvm-runtime', '-p', 'uvm-aot', '--message-format=json'], { stdio: ['ignore', 'pipe', quiet ? 'pipe' : 'inherit'] });
}

/** Native search paths reported for the active Cargo build graph. */
export function cargoNativeLinkPaths(messages) {
	const paths=new Set();
	for(const line of messages.split(/\r?\n/)) {
		if(!line.trim())continue;
		const message=JSON.parse(line);
		if(message.reason==='build-script-executed')for(const path of message.linked_paths ?? [])paths.add(path);
	}
	return [...paths];
}

/** Resolve a runtime's native linker arguments, refreshing its active Cargo graph when needed. */
export async function cargoNativeLinkArgs(target, { messages, quiet = true, build = buildRuntime } = {}) {
	// This host is linked directly by rustc rather than Cargo. Cargo's dependency
	// search path contains rlibs, but build-script native libraries can live
	// elsewhere (for example, platform import libraries shipped inside a crate).
	let metadata;
	try { metadata=await stat(join(target,'release','libuvm_runtime.rlib')); }
	catch(error) { if(messages!==undefined||error.code!=='ENOENT')throw error; }
	const file=join(target,'release','uvm-aot-native-search.json');
	let cache;
	if(messages!==undefined) {
		cache={format:1,runtimeBytes:metadata.size,runtimeMtimeMs:metadata.mtimeMs,paths:cargoNativeLinkPaths(messages)};
		const temporary=file+'.'+randomUUID()+'.tmp';
		await writeFile(temporary,JSON.stringify(cache));
		try { await rename(temporary,file); } finally { await rm(temporary,{force:true}); }
	} else {
		try { cache=JSON.parse((await boundedRead(file,1024*1024)).toString('utf8')); }
		catch { /* Recreate missing/unreadable metadata from the active Cargo graph. */ }
	}
	if(!metadata||cache?.format!==1||cache.runtimeBytes!==metadata.size||cache.runtimeMtimeMs!==metadata.mtimeMs||!Array.isArray(cache.paths)||cache.paths.some(path=>typeof path!=='string'||path.includes('\0'))) {
		// Another build can replace the runtime between AOT calls. build:false
		// normally reuses cached artifacts, but must refresh their native search
		// paths after replacement instead of rejecting an otherwise valid build.
		if(messages!==undefined)throw new Error('Cargo produced invalid AOT native link metadata');
		return cargoNativeLinkArgs(target,{messages:await build(quiet),quiet,build});
	}
	return cache.paths.flatMap(path=>['-L',path]);
}

/** Build a self-contained host executable. External asset pixels remain lazy sidecars. */
export async function buildAot(options, { build = true, quiet = false } = {}) {
	if (options.target && options.target !== 'host') throw new Error('Linked AOT executables currently support only the host target');
	if (options.fixedShape !== undefined && typeof options.fixedShape !== 'boolean') throw new Error('fixedShape must be a boolean');
	const loweringArgs = aotLoweringArgs(options);
	// Integer loop versions exist in the fast bodies of typed lowering, both
	// fast-only and dual. Fast-only builds always record the coverage report;
	// UVM_AOT_INTEGER_LOOPS=0 or integerLoops off emits the unchanged binary64
	// loops for A/B comparison.
	const fastOnly = options.fixedShape === true && !options.legacyLowering;
	if (options.legacyLowering && options.integerLoops !== undefined) throw new Error(`Integer loop options need ABI v${TYPED_AOT_ABI_VERSION} lowering, without legacyLowering`);
	if (!fastOnly && options.loopReport !== undefined) throw new Error('The loop report needs fixedShape without legacyLowering');
	const integerLoops = options.legacyLowering ? undefined : integerLoopsEnabled(options.integerLoops);
	const input = resolve(options.input);
	if (extname(input).toLowerCase() !== '.uvm') throw new Error('aot takes a compiled .uvm package; use build for TypeScript source');
	const output = resolve(options.output ?? join(dirname(input), `${basename(input, extname(input))}${executableSuffix || '.native'}`));
	if (output.toLowerCase() === input.toLowerCase() || extname(output).toLowerCase() === '.uvm') throw new Error('Native output must differ from the .uvm package');
	if (process.platform === 'win32' && extname(output).toLowerCase() !== '.exe') throw new Error('Windows AOT output must have an .exe extension');
	if (options.emitIr && [input, output, `${output}.aot.json`].some(path => path.toLowerCase() === resolve(options.emitIr).toLowerCase())) throw new Error('LLVM IR output must differ from package, executable and manifest');
	if (options.loopReport && [input, output, `${output}.aot.json`, ...(options.emitIr ? [resolve(options.emitIr)] : [])].some(path => path.toLowerCase() === resolve(options.loopReport).toLowerCase())) throw new Error('Loop report output must differ from package, executable, manifest and IR');
	const opt = options.opt ?? '2';
	if (!['0', '1', '2', '3', 's', 'z'].includes(opt)) throw new Error('Invalid AOT optimization level');
	const binary = await boundedRead(input, 8 * 1024 * 1024);
	const typed = expectedAotLowering(requireCurrentPackage(binary), options.legacyLowering).aotAbiVersion === TYPED_AOT_ABI_VERSION;
	const clang = findClang(options.clang);
	const llvm = inspectClang(clang);
	if (llvm.major !== LLVM_MAJOR) throw new Error(`AOT requires LLVM ${LLVM_MAJOR}; found ${llvm.version}`);
	const rustc = process.env.RUSTC ?? 'rustc';
	const rustVersion = run(rustc, ['-vV']);
	const triple = /^host:\s*(\S+)/m.exec(rustVersion)?.[1];
	if (!triple || !/^(x86_64|aarch64)-(pc-windows-msvc|unknown-linux-gnu|apple-darwin)$/.test(triple)) throw new Error(`Unsupported native host target: ${triple}`);
	const target = process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target');
	const cargoMessages=build?buildRuntime(quiet):undefined;
	const { emitter, ownershipAudit } = await selectEmitter(target, fastOnly);
	const runtime = join(target, 'release', `uvm-runtime${executableSuffix}`);
	const library = join(target, 'release', 'libuvm_runtime.rlib');
	const cargoNativePaths = await cargoNativeLinkArgs(target,{messages:cargoMessages,quiet});
	const sourceMap = await readSourceMap(input, binary);
	await mkdir(dirname(output), { recursive: true });
	await regularDestination(output);
	await regularDestination(`${output}.aot.json`);
	if (options.emitIr) { await mkdir(dirname(resolve(options.emitIr)), { recursive: true }); await regularDestination(resolve(options.emitIr)); }
	if (options.loopReport) { await mkdir(dirname(resolve(options.loopReport)), { recursive: true }); await regularDestination(resolve(options.loopReport)); }
	const scratch = await mkdtemp(join(dirname(output), '.uvm-aot-'));
	try {
		const snapshot = join(scratch, 'application.uvm');
		const ir = join(scratch, 'application.ll');
		const loops = join(scratch, 'application.loops.json');
		const host = join(scratch, 'application.rs');
		const object = join(scratch, process.platform === 'win32' ? 'application.obj' : 'application.o');
		const executable = join(scratch, `application${executableSuffix}`);
		await writeFile(snapshot, binary, { flag: 'wx' });
		const start = performance.now();
		const projectRoot = resolve(options.projectRoot ?? process.cwd());
		const metadata = await nativeRegistryForProject(projectRoot, { directory: scratch });
		const registryArgs = metadata?.registryTsv ? ['--native-registry', metadata.registryTsv] : [];
		const description = JSON.parse(run(emitter, [snapshot, '--describe', ...registryArgs]));
		const native = await prepareNativeBuild(projectRoot, {
			target: 'host', directory: scratch, clang,
			usedImports: (description.nativeImports ?? []).map(binding => binding.name),
		});
		const nativeArgs = native?.registryRust ? ['--native-registry', native.registryTsv, '--native-module', native.registryRust] : [];
		const emitLlvm = ['--emit-llvm', ir, '--target-triple', triple,
			...(typed ? ['--emit-layout', join(scratch, layoutHeader)] : []),
			...(options.fixedShape ? ['--fixed-shape'] : []), ...loweringArgs,
			...(ownershipAudit ? ['--ownership-proof', ownershipAudit.proof] : []),
			...integerLoopArgs({ report: fastOnly ? loops : undefined, enabled: integerLoops ?? true, fixed: fastOnly, legacyLowering: options.legacyLowering }),
			...nativeArgs];
		run(emitter, [snapshot, '--emit-host', host, ...emitLlvm]);
		// Tests only, not a command option: run production firmware's
		// checkpoint countdown on the host, whose instruction count then lacks
		// native charges.
		if (options.checkpointCountdown) run(emitter, [snapshot, ...emitLlvm, '--no-instruction-count']);
		const lowering = await readAotLowering(ir, binary, options);
		const loopReport = fastOnly ? readLoopReport(await readFile(loops, 'utf8'), { llvm: await readLlvmHeader(ir), enabled: integerLoops }) : undefined;
		await annotateLlvmFile(ir, sourceMap);
		const emitted = performance.now();
		// Clang parses and verifies LLVM IR before optimization and native emission.
		const targetFlags = ['--target=' + triple];
		const prelude = typed ? await buildPrelude(scratch, args => run(clang, [...targetFlags, ...args])) : undefined;
		run(clang, [...targetFlags, '-Wno-override-module', ...(prelude?.link ?? []), '-x', 'ir', `-O${opt}`, '-c', ir, '-o', object]);
		const compiled = performance.now();
		// Host parity tests can reuse the already compiled runtime. Keep the
		// normal CLI, firmware build and application LLVM optimization intact.
		const linkMode = process.env.NODE_TEST_CONTEXT && process.env.CARGO_PROFILE_RELEASE_LTO === 'off' ? 'off' : 'thin';
		run(rustc, ['--edition=2021', '--crate-name', 'uvm_aot_application', host,
			'--extern', `uvm_runtime=${library}`, '-L', `dependency=${join(target, 'release', 'deps')}`,
			...cargoNativePaths,
			'-C', 'opt-level=2', '-C', 'codegen-units=1', '-C', 'lto=' + linkMode, '-C', 'strip=symbols', '-C', `link-arg=${object}`,
			...(native?.objects ?? []).flatMap(file => ['-C', `link-arg=${file}`]),
			...(native?.linkLibraries ?? []).flatMap(name => ['-l', name]),
			...(native?.linkArgs ?? []).flatMap(argument => ['-C', `link-arg=${argument}`]), '-o', executable]);
		const linked = performance.now();
		// Validate the linked registry and executable identity without running application startup.
		const linkedDescription = JSON.parse(run(executable, ['--inspect']));
		if (JSON.stringify(linkedDescription) !== JSON.stringify(description)) throw new Error('Linked executable package description differs from the verified input');
		await copyAssets(dirname(input), dirname(output), [...(description.assets ?? []), ...(description.resources ?? []), ...(description.fonts ?? [])]);
		const manifest = { format: 'uvm-aot-build-v1', backend: 'llvm', target: triple, optimization: opt, llvm,
			nativeDispatch: options.fixedShape ? 'fast-only' : 'dual', ...lowering, nativeLayout: prelude?.nativeLayout,
			// Dual builds have no coverage report; record the A/B selection alone.
			...(loopReport ? { integerLoops: integerLoopSummary(loopReport) } : integerLoops !== undefined ? { integerLoops: { enabled: integerLoops } } : {}),
			...(linkMode === 'off' ? { testHostLto: false } : {}),
			rustc: rustVersion.split(/\r?\n/)[0], packageSha256: createHash('sha256').update(binary).digest('hex'),
			packageBytes: binary.length, objectBytes: (await stat(object)).size, executableBytes: (await stat(executable)).size,
			nativeLibraries: native?.libraries ?? [],
			externalAssets: [...(description.assets ?? []), ...(description.resources ?? []), ...(description.fonts ?? [])].filter(asset => asset.storage === 'external').map(asset => asset.path),
			buildMs: { lowering: emitted - start, codegen: compiled - emitted, linking: linked - compiled } };
		// Stage all artifacts before publication. Each file is replaced atomically;
		// the optional IR/manifest/executable set is not a filesystem transaction.
		if (ownershipAudit) manifest.ownershipAudit = ownershipAudit;
		await writeFile(join(scratch, 'manifest.json'), JSON.stringify(manifest, null, '\t') + '\n');
		if (options.emitIr) await rename(ir, resolve(options.emitIr));
		if (options.loopReport) await rename(loops, resolve(options.loopReport));
		await rename(executable, output);
		await rename(join(scratch, 'manifest.json'), `${output}.aot.json`);
		if (!quiet) console.log(`LLVM AOT compiled ${input}\n${output} (${manifest.executableBytes} bytes, ${triple}, -O${opt})`);
		if (!quiet && loopReport) console.log(formatLoopReport(loopReport).split('\n')[0]);
		return { output, runtime, manifest };
	} finally {
		// Only remove the exclusively-created directory immediately inside the output directory.
		if (dirname(resolve(scratch)) !== dirname(output) || !basename(scratch).startsWith('.uvm-aot-')) throw new Error('Invalid AOT temporary directory');
		await rm(scratch, { recursive: true, force: true });
	}
}
