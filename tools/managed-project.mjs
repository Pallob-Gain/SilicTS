// SilicTS portable preview. Project license not selected.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pinsMatch } from '../compiler/library-pins.mjs';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import { TYPED_AOT_ABI_VERSION } from './aot-lowering.mjs';

export const engineRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const bundle = path.dirname(engineRoot);
const sha = text => createHash('sha256').update(text).digest('hex');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

export function fail(code, message, hint) {
	throw Object.assign(new Error(message), { diagnosticCode: code, hint });
}

export function selectEngine(request) {
	const { version } = read(path.join(engineRoot, 'package.json'));
	const identity = { version, packageVersion: CURRENT_PACKAGE_VERSION, aotAbiVersion: TYPED_AOT_ABI_VERSION };
	if (request.protocolVersion !== 1 || !['source', 'preview'].includes(request.mode) || request.managerVersion !== version)
		fail('SIL1002', 'This manager and engine are incompatible.', 'Select a matching version of SilicTS.');
	if (request.mode === 'source') {
		function git(...args) {
			const r = spawnSync('git', args, { cwd: engineRoot, encoding: 'utf8', windowsHide: true });
			return r.status === 0 ? r.stdout.trim() : null;
		}
		const dirty = git('status', '--porcelain');
		return { ...identity, revision: git('rev-parse', '--short', 'HEAD'), dirty: dirty === null ? null : !!dirty };
	}
	process.env.UVM_LVGL_SOURCE = path.join(engineRoot, 'vendor/lvgl');
	process.env.SILICTS_TOOLCHAIN = 'checkout';
	const manifest = read(path.join(engineRoot, 'preview.json'));
	if (!Array.isArray(manifest.files) || sha(JSON.stringify(manifest.files)) !== manifest.digest ||
		manifest.nodeVersion !== process.versions.node || Object.keys(identity).some(k => manifest[k] !== identity[k]))
		fail('SIL1003', 'The portable engine and its file inventory do not match.', 'Extract a complete copy of the same preview.');
	return { ...identity, digest: manifest.digest, host: manifest.host, nodeVersion: manifest.nodeVersion, gtkVersion: manifest.gtkVersion };
}

// This checks local consistency. Release signing and trust verification belong to the release manager.
export async function inspectBundle() {
	const { files } = read(path.join(engineRoot, 'preview.json'));
	const required = new Set(['bin/silicts.exe', 'engine/node.exe', 'engine/tools/managed.mjs', 'engine/compiler/index.mjs',
		'engine/bin/uvm-runtime.exe', 'engine/bin/uvm-simulator.exe', 'engine/bin/gtk-4-1.dll',
		'engine/target/release/uvm-aot.exe', 'engine/tools/firmware.mjs',
		'engine/tools/managed-core.mjs', 'engine/hardware/cores.mjs', 'engine/hardware/host.mjs', 'engine/hardware/decoders.mjs',
		'engine/share/glib-2.0/schemas/gschemas.compiled', 'engine/share/icons/Adwaita/index.theme',
		'engine/share/icons/hicolor/index.theme']);
	const errors = [];
	let bytes = 0;
	for (const item of files) {
		if (!item.path || /\\|:|^\/|(?:^|\/)\.\.?(?:$|\/)/.test(item.path)) fail('SIL1003', 'Invalid preview inventory path.');
		const file = path.join(bundle, item.path);
		try {
			const info = fs.lstatSync(file);
			if (!info.isFile() || info.size !== item.bytes) throw new Error();
			const hash = createHash('sha256');
			if (info.size < 1024 * 1024) hash.update(fs.readFileSync(file));
			else for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
			if (item.sha256 !== hash.digest('hex')) throw new Error();
			bytes += info.size;
			required.delete(item.path);
		} catch { errors.push(item.path); }
	}
	// Verify inventory hashes before loading the core registry. A damaged
	// resolver should yield a repair diagnostic, not a module loader error.
	if (!errors.length && !required.size) {
		try {
			const { coreBundleFiles } = await import('./managed-core.mjs');
			const entries = new Set(files.map(item => item.path));
			for (const name of coreBundleFiles()) {
				if (!entries.has('engine/' + name)) required.add('engine/' + name);
			}
		} catch (error) {
			errors.push('core registry (' + error.message + ')');
		}
	}
	if (errors.length || required.size) fail('SIL1004', 'Missing or changed preview files: ' +
		[...new Set([...errors, ...required])].slice(0, 6).join(', '), 'Extract the complete preview again.');
	return { files: files.length, bytes };
}

export function projectFolder(folder, mode) {
	const absolute = path.resolve(folder);
	if (mode !== 'preview') return absolute;
	let existing = absolute;
	while (!fs.existsSync(existing) && existing !== path.dirname(existing)) existing = path.dirname(existing);
	const real = path.resolve(fs.realpathSync(existing), path.relative(existing, absolute));
	const inside = path.relative(fs.realpathSync(bundle), real);
	if (!(path.isAbsolute(inside) || inside === '..' || inside.startsWith('..' + path.sep)))
		fail('SIL1101', 'A project must be outside the SilicTS installation.', 'Choose a separate folder for your application.');
	return real;
}

export function checkLock(project, engine, create, defer = false) {
	const file = path.join(project.root, 'silicts.lock.json');
	const expected = { schemaVersion: 1, target: project.target, engine, dependencies: {} };
	const info = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!info && create) {
		if (defer) return 'created';
		fs.writeFileSync(file, JSON.stringify(expected, null, '\t') + '\n', { flag: 'wx' });
		return 'created';
	}
	if (!info) fail('SIL1102', 'No silicts.lock.json in this app.', 'Run silicts restore to pin this local preview.');
	if (!info.isFile()) fail('SIL1103', 'Expected a regular silicts.lock.json file.');
	let actual;
	try { actual = read(file); } catch { fail('SIL1103', 'Cannot read silicts.lock.json.', 'Restore the project lock from version control.'); }
	// Checkout-native commands can create a source-only lock first. Only an
	// explicit, unlocked restore may then attach the portable engine identity.
	const pins = actual?.dependencies;
	const compatible = actual?.schemaVersion === 1 && actual.target === project.target &&
		pins && typeof pins === 'object' && !Array.isArray(pins);
	if (compatible && create && defer && !Object.hasOwn(actual, 'engine')) return 'created';
	if (!compatible || !isDeepStrictEqual({ ...expected, dependencies: pins }, actual))
		fail('SIL1104', 'Project lock does not match the selected target or local preview.',
			'Use the matching preview and project target. To deliberately re-pin, back up and remove the lock, then run silicts restore.');
	if (!create && !pinsMatch(project.dependencies ?? {}, pins))
		fail('SIL1109', 'Dependency selections differ from the project lock.', 'Run silicts restore and review the updated lock.');
	return 'matched';
}

// Change just the two top-level target literals. Preserve dependency pins,
// formatting, and nested library target settings exactly as supplied.
export async function changeTarget(project, engine, target) {
	const { default: ts } = await import('typescript');
	const { root } = project;
	function metadata(file) {
		const info = fs.lstatSync(file);
		if (!info.isFile() || info.nlink !== 1)
			fail('SIL1111', 'Expected an unlinked regular file at ' + file);
		return info;
	}
	function replacement(name) {
		const file = path.join(root, name);
		const { mode } = metadata(file);
		const before = fs.readFileSync(file, 'utf8');
		const doc = ts.parseJsonText(name, before);
		const fields = doc.statements[0]?.expression?.properties?.filter(p => p.name.text === 'target');
		const value = fields?.[0]?.initializer;
		if (fields?.length !== 1 || !ts.isStringLiteral(value) || value.text !== project.target)
			fail('SIL1111', 'Expected one matching target in ' + name + '.');
		const after = before.slice(0, value.getStart(doc)) + JSON.stringify(target) + before.slice(value.end);
		return { file, name, before, after, mode };
	}
	checkLock(project, engine, false);
	const app = replacement('silicts.json');
	const lock = replacement('silicts.lock.json');
	if (target === project.target) return 'matched';

	// Serialize retargeting. Publish the manifest last so a watcher sees the
	// new lock when it notices the new board. Never truncate a project file.
	const stage = path.join(root, '.silicts-target');
	fs.mkdirSync(stage);
	const backup = path.join(stage, 'original.lock.json');
	let keepBackup = false;
	try {
		fs.writeFileSync(backup, lock.before, { mode: lock.mode, flag: 'wx' });
		for (const item of [lock, app]) {
			item.next = path.join(stage, item.name);
			fs.writeFileSync(item.next, item.after, { mode: item.mode, flag: 'wx' });
		}
		for (const item of [lock, app]) {
			metadata(item.file);
			if (fs.readFileSync(item.file, 'utf8') !== item.before)
				fail('SIL1111', 'The project changed during target selection. Retry with the updated settings.');
		}
		fs.renameSync(lock.next, lock.file);
		try {
			fs.renameSync(app.next, app.file);
		} catch (error) {
			try { fs.renameSync(backup, lock.file); }
			catch {
				keepBackup = true;
				fail('SIL1111', 'Could not restore the previous lock.', 'Restore silicts.lock.json from ' + backup);
			}
			throw error;
		}
		return 'updated';
	} finally {
		for (const item of [lock, app]) if (item.next) fs.rmSync(item.next, { force: true });
		if (!keepBackup) {
			fs.rmSync(backup, { force: true });
			fs.rmdirSync(stage);
		}
	}
}

export function outputFolder(project, engine, target, entry) {
	const variant = engine.digest ? 'preview-' + engine.digest.slice(0, 16) : 'source-' + sha(engineRoot).slice(0, 16);
	return outputPath(project.root, ['out', variant, target, sha(entry).slice(0, 16)]);
}

export function outputPath(root, parts) {
	let output = root;
	for (const part of parts) {
		output = path.join(output, part);
		try { fs.mkdirSync(output); } catch (e) { if (e.code !== 'EEXIST') throw e; }
		const stat = fs.lstatSync(output);
		if (!stat.isDirectory() || stat.isSymbolicLink()) fail('SIL1105', 'Expected a regular output directory at ' + output);
	}
	return output;
}

export async function hostPrograms(mode, gui, signal) {
	const suffix = process.platform === 'win32' ? '.exe' : '';
	let bin = path.join(engineRoot, 'bin');
	if (mode === 'source') {
		const { rendererEnvironment } = await import('./development-cargo.mjs');
		const args = ['build', '--locked', '--offline', '-p', 'uvm-runtime'];
		if (gui) args.push('-p', 'uvm-simulator');
		await new Promise((resolve, reject) => {
			const child = spawn('cargo', args, { cwd: engineRoot, stdio: ['ignore', 2, 2], windowsHide: true,
				env: rendererEnvironment(), signal });
			child.on('error', reject);
			child.on('exit', code => code === 0 ? resolve() : reject(new Error('Source runtime build failed. Check the development setup.')));
		});
		bin = path.resolve(engineRoot, process.env.CARGO_TARGET_DIR || 'target', 'debug');
	}
	return { runtime: path.join(bin, 'uvm-runtime' + suffix), simulator: path.join(bin, 'uvm-simulator' + suffix) };
}
