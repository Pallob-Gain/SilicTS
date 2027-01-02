// SilicTS managed ESP tool maintenance. MIT license, see LICENSE.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { withHostLock } from './host-lock.mjs';
import { ESP_ARCHIVES, ESP_VERSIONS, toolchainId } from './toolchain-paths.mjs';

const archives = [
	['rust-' + ESP_VERSIONS.rust + '.zip', ESP_ARCHIVES.rust],
	['clang-esp-' + ESP_VERSIONS.clang + '.tar.xz', ESP_ARCHIVES.clang],
	['clang-esp-' + ESP_VERSIONS.clang.split('_')[0] + '.tar.xz', ESP_ARCHIVES.clang],
];
const receipt = paths => join(paths.packages, '.silicts-compilers.json');
const compilers = paths => [join(paths.packages, 'rust', 'esp'), join(paths.llvm, 'esp-clang')];
const stat = file => lstatSync(file, { throwIfNoEntry: false });

// Check every parent, including SILICTS_HOME. A junction in an ancestor
// redirects even an ordinary-looking file in the correct version directory.
export function checkDirectory(directory) {
	const parent = dirname(directory);
	if (parent !== directory) checkDirectory(parent);
	const info = stat(directory);
	if (info && !info.isDirectory()) throw new Error('Expected a directory without links at ' + directory);
}

function regular(file) {
	const info = stat(file);
	if (info && (!info.isFile() || info.nlink !== 1))
		throw Object.assign(new Error('Expected a file without links at ' + file), { code: 'UNOWNED_FILE' });
	return info;
}

async function digest(file, signal) {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
	return hash.digest('hex');
}

// A unique native lock survives only while this worker is using the tools.
// Publish it before checking setup.lock. Removal does the opposite, so the
// two cannot race and independent builds can still run concurrently.
export function withCoreUse(tools, action) {
	const path = join(tools.paths.envRoot, 'use-' + randomUUID() + '.lock');
	return withHostLock({ python: tools.python, path, label: 'Core tools', waitSec: 0 }, () => {
		if (stat(join(tools.paths.envRoot, 'setup.lock'))) throw new Error('Core tool maintenance in progress. Try again later.');
		return action();
	});
}

function checkIdle(paths) {
	if (readdirSync(paths.envRoot).some(name => /^use-.*\.lock$/i.test(name)))
		throw new Error('Core tools are in use. Wait for the device command to finish.');
	const builds = dirname(paths.build);
	if (!stat(builds)) return;
	for (const name of readdirSync(builds)) {
		const dir = join(builds, name);
		const info = stat(dir);
		if (info?.isSymbolicLink() || info?.isDirectory() && stat(join(dir, 'firmware-cargo.lock')))
			throw new Error('Cannot rule out an active firmware build in ' + dir);
	}
}

function underSetupLock(paths, environment, action) {
	mkdirSync(paths.envRoot, { recursive: true });
	return withHostLock({ python: environment.UVM_PYTHON ?? 'python', path: join(paths.envRoot, 'setup.lock'),
		label: 'Core toolchain', waitSec: 0 }, action);
}

// Only take ownership of both compiler trees when neither existed before
// provisioning. Never adopt a checkout, imported package or mutable environment.
export function freshCompilers(paths) {
	return !stat(receipt(paths)) && !stat(join(paths.packages, 'import.json')) &&
		compilers(paths).every(directory => !stat(directory));
}

async function inventory(paths, signal) {
	const hash = createHash('sha256');
	const files = [], directories = [];
	let bytes = 0;
	async function visit(directory) {
		if (!stat(directory)?.isDirectory()) throw new Error('Expected compiler directory without links at ' + directory);
		hash.update(JSON.stringify([relative(paths.packages, directory)]));
		for (const name of readdirSync(directory).sort()) {
			signal?.throwIfAborted();
			const file = join(directory, name);
			if (stat(file)?.isDirectory()) await visit(file);
			else {
				const info = regular(file);
				hash.update(JSON.stringify([relative(paths.packages, file), await digest(file, signal)]));
				files.push({ file, info });
				bytes += info.size;
			}
		}
		directories.push(directory);
	}
	for (const directory of compilers(paths)) await visit(directory);
	return { files, directories, bytes, sha256: hash.digest('hex') };
}

export async function recordCompilers(paths, environment, signal) {
	return underSetupLock(paths, environment, async check => {
		if (stat(receipt(paths)) || stat(join(paths.packages, 'import.json'))) return;
		let tree;
		try { tree = await inventory(paths, signal); }
		catch (error) {
			// Some archive extractors share files via hard links. Such tools
			// are still usable, but are ineligible for automatic removal.
			if (error.code === 'UNOWNED_FILE') return;
			throw error;
		}
		check();
		writeFileSync(receipt(paths), JSON.stringify({ toolchainId, sha256: tree.sha256 }) + '\n', { flag: 'wx' });
	});
}

// Retire the two compiler directories together. If either rename fails,
// restore the original layout. Once retired, even an interrupted cleanup
// leaves the normal install paths available for a new installation.
function retireCompilers(paths, tree) {
	const stage = mkdtempSync(join(paths.packages, '.remove-'));
	const staged = name => join(stage, relative(paths.packages, name));
	const moved = [];
	const parents = [];
	try {
		for (const directory of compilers(paths)) {
			const parent = dirname(staged(directory));
			mkdirSync(parent);
			parents.push(parent);
			renameSync(directory, staged(directory));
			moved.push(directory);
		}
		// The inventory may have taken some time. Check again for links or
		// replacements before unlinking anything, starting with the parents.
		for (const directory of [...tree.directories].reverse()) {
			if (!stat(staged(directory))?.isDirectory()) throw new Error('Compiler directory changed during removal.');
		}
		for (const { file, info } of tree.files) assertUnchanged(staged(file), info);
		unlinkSync(receipt(paths));
	} catch (error) {
		for (const directory of moved.reverse()) renameSync(staged(directory), directory);
		for (const parent of parents) rmdirSync(parent);
		rmdirSync(stage);
		throw error;
	}
	// Only unlink inventoried leaves, then empty directories.
	for (const { file } of tree.files) unlinkSync(staged(file));
	for (const directory of tree.directories) rmdirSync(staged(directory));
	for (const parent of parents) rmdirSync(parent);
	rmdirSync(stage);
}

function assertUnchanged(file, info) {
	const now = regular(file);
	if (!now || info.ino !== now.ino || info.size !== now.size || info.mtimeMs !== now.mtimeMs)
		throw new Error('File changed during maintenance. Try again when it is idle. ' + file);
}

// A GCC install can make several chips available at once. Removing one
// hides only that chip while other installed targets still need this pin.
// A marker is per environment, never part of the imported compiler trees.
function marker(paths, id) {
	if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new Error('Invalid core identifier');
	return join(paths.envRoot, '.silicts-disabled-' + id);
}
const markerContents = (paths, id) => JSON.stringify({ toolchainId: paths.toolchainId ?? toolchainId, id });

export function coreDisabled(paths, id) {
	const file = marker(paths, id);
	const info = regular(file);
	if (!info) return false;
	if (info.size > 512 || readFileSync(file, 'utf8') !== markerContents(paths, id))
		throw new Error('Unrecognized core marker at ' + file);
	return true;
}

export async function enableCore(paths, environment, id, signal) {
	return underSetupLock(paths, environment, check => {
		if (!coreDisabled(paths, id)) return;
		signal?.throwIfAborted();
		check();
		unlinkSync(marker(paths, id));
	});
}

export async function disableCore(paths, environment, id, signal) {
	return underSetupLock(paths, environment, check => {
		if (coreDisabled(paths, id)) return;
		checkIdle(paths);
		signal?.throwIfAborted();
		check();
		writeFileSync(marker(paths, id), markerContents(paths, id), { flag: 'wx' });
	});
}

export async function removeCompilers(paths, environment, { yes, signal, id, siblings }) {
	const directories = compilers(paths);
	const file = receipt(paths);
	if (!regular(file) && directories.every(directory => !stat(directory)))
		return { changed: false, bytes: 0, directories: [], message: 'No ESP compilers to remove.' };
	const remove = async check => {
		if (yes) checkIdle(paths);
		const shared = await siblings();
		if (shared.length) {
			if (yes && !coreDisabled(paths, id)) {
				signal?.throwIfAborted();
				check();
				writeFileSync(marker(paths, id), markerContents(paths, id), { flag: 'wx' });
			}
			return { changed: yes, bytes: 0, directories: [], shared,
				message: (yes ? 'Disabled ' : 'Would disable ') + id + '. Shared tools retained for ' + shared.join(', ') + '.' +
					(yes ? '' : ' Repeat with --yes to proceed.') };
		}
		if (stat(paths.selection) || stat(join(paths.packages, 'import.json')))
			throw new Error('Refusing to remove imported tools or tools activated by a development checkout.');
		const info = regular(file);
		if (!info || info.size > 512) throw new Error('No installation receipt for these compilers. Existing tools were left unchanged.');
		const record = JSON.parse(readFileSync(file, 'utf8'));
		if (record.toolchainId !== toolchainId) throw new Error('Unexpected compiler receipt identity.');
		const tree = await inventory(paths, signal);
		if (tree.sha256 !== record.sha256) throw new Error('Compiler files have changed since installation. Existing tools were left unchanged.');
		if (yes) {
			check();
			signal?.throwIfAborted();
			checkIdle(paths);
			for (const directory of directories) checkDirectory(directory);
			assertUnchanged(file, info);
			retireCompilers(paths, tree);
		}
		return { directories, bytes: tree.bytes, changed: yes,
			message: (yes ? 'Removed' : 'Would remove') + ' shared ESP Rust and Clang compilers (' + tree.bytes +
				' bytes) from ' + paths.packages + '. This affects all checkouts using this pin.' +
				(yes ? '' : ' Stop all builds and repeat with --yes to remove them.') };
	};
	return yes ? underSetupLock(paths, environment, remove) : remove();
}

export async function cleanDownloads(paths, environment, { yes, signal }) {
	const directory = paths.downloads;
	const candidates = archives.map(([name, sha256]) => [join(directory, name), sha256]).filter(([file]) => regular(file));
	async function clean(check) {
		const files = [], verified = [];
		let bytes = 0;
		for (const [file, pin] of candidates) {
			const info = regular(file);
			if (!info) continue;
			if (await digest(file, signal) !== pin) throw new Error('Unexpected archive checksum. Leaving downloads in place at ' + directory);
			files.push(file);
			verified.push({ file, info });
			bytes += info.size;
		}
		if (yes && files.length) {
			check();
			signal?.throwIfAborted();
			checkIdle(paths);
			checkDirectory(directory);
			for (const { file, info } of verified) assertUnchanged(file, info);
			for (const file of files) unlinkSync(file);
		}
		return { directory, files, bytes, changed: yes && !!files.length, dryRun: !yes,
			message: !files.length ? 'No verified compiler downloads to clean in ' + directory + '.' :
				(yes ? 'Removed' : 'Would remove') + ' ' + files.length + ' cached compiler archive(s) (' + bytes + ' bytes) from ' +
				directory + '.' + (yes ? '' : ' Repeat with --yes to clean them.') };
	}
	return yes && candidates.length ? underSetupLock(paths, environment, clean) : clean();
}
