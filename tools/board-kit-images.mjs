// SilicTS board-session build and image integrity checks. Project license not selected.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareFlashSegments } from './upload-firmware.mjs';
import { parseReferenceId, referenceSource } from './board-kit-references.mjs';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export function requireKit(ok, message) { if (!ok) throw new Error(message); }
export function allowed(value) {
	requireKit(typeof value === 'string' && !/voice[-_ ]?assistant|echo[-_ ]?bot|(?:^|[\\/])config\.ts(?:$|["\\/])/i.test(value),
		'Forbidden board image or private configuration');
	return value;
}
export function key(name) {
	requireKit(typeof name === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(name), 'Invalid board image key');
	return allowed(name);
}

function contained(folder, file) {
	const part = relative(folder, file);
	requireKit(part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part), 'Path outside board output directory');
	return file;
}

export function existing(folder, file) {
	return allowed(contained(realpathSync(folder), realpathSync(allowed(resolve(folder, file)))));
}

export function output(name) {
	const out = existing(root, 'out');
	return existing(out, resolve(root, allowed(name)));
}

export function createFolder(parent, name) {
	const target = join(parent, name);
	try { mkdirSync(target); }
	catch (error) { if (error.code !== 'EEXIST') throw error; }
	return existing(parent, name);
}

export function readJson(file) {
	return JSON.parse(readFileSync(allowed(file), 'utf8'));
}
export function writeJson(file, value) {
	writeFileSync(file, JSON.stringify(value, null, '\t') + '\n', { flag: 'wx' });
}

const sourcePattern = /^examples\/(?:benchmark\/src\/(?:main|extended|async|numeric|async-handoff|async-controls|async-calls|async-parity|async-native|vary|strings|functions|calls|dispatch|json-rows|records|typed-memory|json-stringify|json|ownership|ng3-internal|ng3-psram|ng4-soak|keys|growth|growth-memory)\.ts|(?:widgets|display|smart-hub|timers|buffer)\/src\/main\.ts|music\/src\/silent\.tsx)$/;
export function validateSource(source, reference) {
	if (reference !== undefined) {
		const { name, variant } = parseReferenceId(reference);
		requireKit(source === referenceSource(name, variant), 'Reference and source disagree');
		return;
	}
	requireKit(sourcePattern.test(allowed(source)), 'Unsupported board source. Network and audio fixtures must be isolated first.');
}

export const ownershipSource = 'examples/benchmark/src/ownership.ts';
export const silentMusicSource = 'examples/music/src/silent.tsx';

function ownershipImage(spec) {
	const trial = spec.name === 'control-only-ownership';
	requireKit(trial === (spec.source === ownershipSource) && (!trial ||
		(spec.target === 'ES3C28P' && !spec.placement && !spec.profile && !spec.testMode)),
		'Ownership trial requires the dedicated uninstrumented ES3C28P control');
	return trial;
}

// Never inherit a developer's opt-in for the control, display, package or
// verifier processes. Re-verification uses the frozen manifest exclusively.
export function imageEnvironment(spec, firmware, source = process.env) {
	const env = { ...source };
	for (const name of Object.keys(env)) if (['SILICTS_D7', 'UVM_TEST_CONTROL_PSRAM'].includes(name.toUpperCase())) delete env[name];
	if (firmware && spec.name === 'control-only-ng3-psram' && spec.testMode) env.UVM_TEST_CONTROL_PSRAM = '1';
	if (ownershipImage(spec) && firmware) env.SILICTS_D7 = 'trial';
	return env;
}

export function validateManifest(m, spec) {
	allowed(JSON.stringify(m));
	requireKit(m.format === 'uvm-firmware-v1' && m.target === spec.target && m.mode === 'aot' &&
		m.console?.transport === 'usb' && m.buildOptions?.cpuFrequencyMHz === 240 &&
		m.buildOptions.performance?.profile === 'speed', 'Board, clock, console or build profile mismatch');
	requireKit(m.testMode === Boolean(spec.testMode) && m.profiling === Boolean(spec.profile) &&
		(!spec.placement || m.asyncHotPath?.placement === spec.placement), 'Unexpected instrumentation or placement');
	requireKit(!spec.placement || (!spec.testMode && !spec.profile && ['flash', 'iram'].includes(spec.placement)),
		'Only uninstrumented async placement trials are permitted');
	requireKit(/^[0-9a-f]{64}$/.test(m.packageSha256), 'Missing package digest');
	if (ownershipImage(spec)) {
		const audit = m.ownershipAudit;
		requireKit(m.nativeDispatch === 'fast-only' && audit?.trial === true &&
			audit.packageSha256 === m.packageSha256 &&
			/^[0-9a-f]{64}$/.test(audit.proof) && /^[0-9a-f]{64}$/.test(audit.emitterSha256),
			'Missing audited ownership trial');
	} else requireKit(m.ownershipAudit === undefined, 'Unexpected ownership audit outside the dedicated trial');
}

// A reference has no package. Its own verifier checks sources and settings.
async function referenceRecord(folder, spec) {
	requireKit(!spec.testMode && !spec.profile && !spec.placement, 'References cannot be instrumented');
	const json = readFileSync(existing(folder, 'firmware.json'));
	const manifest = JSON.parse(json);
	requireKit(manifest.format === 'silicts-reference-v1' && manifest.id === spec.reference && manifest.target === spec.target &&
		manifest.buildOptions?.cpuFrequencyMHz === 240 && manifest.buildOptions.performance?.profile === 'speed' &&
		manifest.console?.transport === 'usb', 'Reference manifest disagrees with the plan');
	const segments = await prepareFlashSegments(folder);
	const flash = segments.map(s => ({ offset: s.offset, hash: sha256(readFileSync(s.file)) }));
	const binary = sha256(readFileSync(existing(folder, 'firmware.bin')));
	requireKit(flash.some(s => s.offset === 0x10000 && s.hash === binary) && manifest.sha256['firmware.bin'] === binary,
		'Reference application changed after the build');
	return { version: 1, spec, binary, firmware: sha256(json), sources: manifest.sources, flash,
		cacheKiB: manifest.buildOptions.performance.instructionCacheKiB, trial: null, applicationBytes: manifest.applicationBytes };
}

export async function imageRecord(folder, spec, entry = spec.source) {
	validateSource(spec.source, spec.reference);
	if (spec.reference !== undefined) return referenceRecord(folder, spec);
	requireKit(entry === spec.source || entry === spec.source.replace('/src/', '/'), 'Wrong board entry');
	const read = name => readFileSync(existing(folder, name));
	const json = read('firmware.json');
	const firmware = JSON.parse(json);
	validateManifest(firmware, spec);
	const sourceMap = read('application.uvm.map.json');
	const map = JSON.parse(sourceMap);
	allowed(JSON.stringify(map));
	requireKit(map.packageSha256 === firmware.packageSha256 && sha256(read('application.uvm')) === map.packageSha256 &&
		map.files.some(f => ('/' + f.path.replaceAll('\\', '/')).endsWith('/' + entry)), 'Wrong source or package');
	const binary = read('firmware.bin');
	const segments = await prepareFlashSegments(folder);
	const flash = segments.map(s => ({ offset: s.offset, hash: sha256(read(s.file)) }));
	requireKit(flash.some(s => s.offset === 0x10000 && s.hash === sha256(binary)), 'Application segment differs from firmware.bin');
	return { version: 1, spec, ...(entry === spec.source ? {} : { entry }), package: map.packageSha256, binary: sha256(binary), firmware: sha256(json),
		sourceMap: sha256(sourceMap), flash, cacheKiB: firmware.buildOptions.performance.instructionCacheKiB,
		trial: firmware.asyncHotPath ?? null, applicationBytes: binary.length,
		...(ownershipImage(spec) ? { ownershipAudit: firmware.ownershipAudit } : {}) };
}

export async function checkImage(folder, spec, entry) {
	const record = readJson(existing(folder, 'image.json'));
	const measured = await imageRecord(folder, spec, entry);
	// Images frozen before their size was recorded remain valid.
	if (record.applicationBytes === undefined) delete measured.applicationBytes;
	requireKit(JSON.stringify(record) === JSON.stringify(measured), 'Board image or build configuration changed after verification');
	return measured;
}

export function runTool(command, args, options = {}) {
	return execFileSync(command, args, { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 16 << 20, ...options });
}

// A control may predate this tool. Select its checkout from Git, never from
// a user-provided path, and keep the freeze in the controller's output tree.
export function pinnedInputs(spec) {
	validateSource(spec.source, spec.reference);
	requireKit(typeof spec.commit === 'string' && /^[0-9a-f]{40}$/.test(spec.commit), 'Expected a full board image commit');
	const git = (cwd, ...args) => runTool('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
		{ cwd, stdio: ['ignore', 'pipe', 'pipe'] });
	const here = realpathSync(root);
	const common = realpathSync(git(here, 'rev-parse', '--path-format=absolute', '--git-common-dir').trimEnd());
	const candidates = [];
	for (const record of git(here, 'worktree', 'list', '--porcelain', '-z').split('\0\0')) {
		const [path, head, ...attributes] = record.split('\0');
		if (!path.startsWith('worktree ') || head !== 'HEAD ' + spec.commit ||
			attributes.some(s => s === 'prunable' || s.startsWith('prunable '))) continue;
		const dir = path.slice('worktree '.length);
		if (!relative(here, dir)) candidates.unshift(dir);
		else candidates.push(dir);
	}
	const inputs = ['aot', 'compiler', 'runtime', 'platforms', 'tools', 'sdk', 'hardware', 'cores', 'native', 'gui',
		'Cargo.toml', 'Cargo.lock', 'package.json', 'package-lock.json', 'tsconfig.json',
		spec.source.split('/').slice(0, 2).join('/')];
	for (const dir of candidates) {
		try {
			const cwd = allowed(realpathSync(allowed(dir)));
			// A stale worktree entry may point to another repository, or into
			// a subdirectory of this one. Check the real checkout and its HEAD.
			const [top, repo, head] = git(cwd, 'rev-parse', '--path-format=absolute', '--show-toplevel',
				'--git-common-dir', 'HEAD').trimEnd().split(/\r?\n/);
			if (head !== spec.commit || realpathSync(top) !== cwd || realpathSync(repo) !== common) continue;
			// Compare the same named workload across the move to src/. Only the
			// pinned tree may select its former flat path. Reject ambiguous trees
			// and links, and check changes to the entire app including public assets.
			const paths = [spec.source];
			if (spec.reference === undefined) paths.push(spec.source.replace('/src/', '/'));
			const match = /^100(?:644|755) blob [0-9a-f]{40}\t([^\n]+)$/.exec(
				git(cwd, 'ls-tree', spec.commit, '--', ...paths).trimEnd());
			if (!match || !paths.includes(match[1])) continue;
			const entry = match[1];
			git(cwd, 'ls-files', '--error-unmatch', '--', entry, 'tools/silicts.mjs',
				'tools/firmware.mjs', 'tools/verify-firmware.mjs', 'tools/upload-firmware.mjs',
				...(spec.reference === undefined ? [] : ['tools/reference-firmware.mjs']));
			if (!git(cwd, 'status', '--porcelain', '--untracked-files=all', '--', ...inputs)) return { cwd, entry };
		} catch {
			// Missing, inaccessible or invalid checkout. Try another copy of this pin.
		}
	}
	throw new Error('No clean registered worktree with the required build inputs at ' + spec.commit);
}

export function sourceTree(spec) {
	return pinnedInputs(spec).cwd;
}

export async function buildImage(parent, spec) {
	const { cwd, entry } = pinnedInputs(spec);
	function recheck() {
		const after = pinnedInputs(spec);
		requireKit(after.cwd === cwd && after.entry === entry, 'Build inputs or checkout changed during the freeze');
	}
	const folder = resolve(parent, key(spec.name));
	mkdirSync(folder); // Never reuse an older freeze, even after an interrupted build.
	const image = join(folder, 'device'), pkg = join(folder, 'program.uvm');
	if (spec.reference !== undefined) {
		// The references share one ESP-IDF build tree beside their images.
		runTool(process.execPath, ['tools/reference-firmware.mjs', 'build', spec.reference, '--target', spec.target,
			'-o', image, '--work', join(resolve(parent), 'build-reference')], { cwd, stdio: 'inherit', env: imageEnvironment(spec, true) });
		const record = await imageRecord(image, spec, entry);
		recheck();
		writeJson(join(image, 'image.json'), record);
		return record;
	}
	const flags = [pkg, '--console', 'usb', '--performance-profile', 'speed', '-o', image];
	if (spec.testMode) flags.push('--test-mode');
	if (spec.profile) flags.push('--profile');
	const build = ['tools/silicts.mjs', 'build', entry, '--target', spec.target, '-o', pkg];
	// The bundled track does not fit beside the code in the application partition.
	const silent = spec.source === silentMusicSource;
	if (spec.external || silent) build.push('--assets', 'external');
	if (silent) build.push('--public-dir', 'examples/music/public');
	const node = (args, firmware = false) => runTool(process.execPath, args, {
		cwd, stdio: 'inherit', env: imageEnvironment(spec, firmware),
	});
	if (spec.accounting) {
		const suite = spec.name.slice('counted-'.length);
		requireKit(spec.name === 'counted-' + suite && ['main', 'extended', 'async'].includes(suite) &&
			spec.source === 'examples/benchmark/src/' + suite + '.ts' && spec.testMode && spec.profile &&
			spec.target === 'ES3C28P', 'Invalid counted benchmark');
		// Use the pinned compiler and actual source path, just as the host
		// parity test does. The derived round never replaces the timed suite.
		node(['--input-type=module', '-e', `
			import { readFileSync, writeFileSync } from 'node:fs';
			import { compileSourceArtifact } from './compiler/index.mjs';
			import { accountingSource } from './tools/board-kit-counts.mjs';
			const [, suite, fileName, target, output] = process.argv;
			const source = accountingSource(suite, readFileSync(fileName, 'utf8'));
			const { binary, sourceMap } = compileSourceArtifact(source, { fileName, target });
			writeFileSync(output, binary, { flag: 'wx' });
			writeFileSync(output + '.map.json', JSON.stringify(sourceMap), { flag: 'wx' });
		`, '--', suite, entry, spec.target, pkg]);
	} else node(build);
	if (spec.placement) flags.push('--async-hot-path', spec.placement);
	node(['tools/silicts.mjs', 'firmware', ...flags], true);
	node(['tools/verify-firmware.mjs', image, '--output', join(folder, 'verified.json')]);
	const record = await imageRecord(image, spec, entry);
	recheck();
	writeJson(join(image, 'image.json'), record);
	return record;
}
