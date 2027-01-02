// SilicTS firmware-only Cargo workspace. Project license not selected.
import { defaultFirmwareCore } from '../hardware/cores.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

// Cargo includes the absolute location of path dependencies outside its
// workspace in crate identities. Keep the same firmware package, resolver,
// profile and lockfile, but put both dependencies under that workspace.
// Exclude them from membership to avoid resolving their host dev-dependencies.
function firmwareManifest(text) {
	const replacements = [
		['path = "../../runtime"', 'path = "runtime"'],
		['path = "../lvgl"', 'path = "platforms/lvgl"'],
		['[workspace]', '[workspace]\nexclude = ["runtime", "platforms/lvgl"]'],
	];
	for (const [before, after] of replacements) {
		if (text.split(before).length !== 2) throw new Error('Unexpected ESP firmware manifest layout at ' + before);
		text = text.replace(before, after);
	}
	return Buffer.from(text);
}

const index = '.silicts-sources.json';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
async function directory(path) {
	await mkdir(path, { recursive: true });
	if (!(await lstat(path)).isDirectory()) throw new Error('Expected a real firmware workspace directory at ' + path);
}

// The caller holds the firmware Cargo lock for this target throughout the build.
export async function prepareFirmwareWorkspace(root, cargoTarget, core = defaultFirmwareCore) {
	const target = resolve(cargoTarget);
	await directory(target);
	const workspace = join(target, 'silicts-rust');
	await directory(workspace);

	const files = new Map();
	async function sources(from, to) {
		for (const entry of await readdir(from, { withFileTypes: true })) {
			const source = join(from, entry.name), key = to + '/' + entry.name;
			if (entry.isDirectory()) await sources(source, key);
			else if (entry.isFile() && entry.name.endsWith('.rs')) files.set(key, await readFile(source));
			else if (entry.isSymbolicLink()) throw new Error('Unexpected Rust source link at ' + source);
		}
	}
	for (const crate of [core.platformSources, 'runtime', 'platforms/lvgl']) {
		const from = join(root, crate), prefix = crate === core.platformSources ? '' : crate + '/';
		const manifest = await readFile(join(from, 'Cargo.toml'));
		files.set(prefix + 'Cargo.toml', prefix ? manifest : firmwareManifest(manifest.toString()));
		if (crate !== 'runtime') files.set(prefix + 'build.rs', await readFile(join(from, 'build.rs')));
		await sources(join(from, 'src'), prefix + 'src');
	}
	files.set('Cargo.lock', await readFile(join(root, core.platformSources, 'Cargo.lock')));

	// Only remove obsolete files that this workspace previously wrote and
	// which still match its record. Never use paths taken from the record.
	const existing = new Set();
	async function inspect(dir, prefix) {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const key = prefix + entry.name;
			if (entry.isDirectory()) await inspect(join(dir, entry.name), key + '/');
			else if (entry.isFile()) existing.add(key);
			else throw new Error('Unexpected link or special file in firmware workspace at ' + key);
		}
	}
	await inspect(workspace, '');
	if (existing.size && !existing.has(index)) throw new Error('Unrecognized firmware workspace at ' + workspace);
	const previous = existing.has(index) ? JSON.parse(await readFile(join(workspace, index), 'utf8')) : {};
	for (const key of existing) {
		if (key === index || files.has(key)) continue;
		const file = join(workspace, key);
		if (previous[key] !== digest(await readFile(file))) throw new Error('Unrecognized firmware workspace file at ' + file);
		await unlink(file);
	}

	const record = Object.fromEntries([...files].map(([key, bytes]) => [key, digest(bytes)]));
	// Record ownership before writing, so an interrupted copy can be resumed.
	const entries = [[index, Buffer.from(JSON.stringify(record))], ...files];
	// LVGL's external-native build script watches native/ but compiles no C.
	const directories = new Set(['platforms', 'platforms/lvgl', 'platforms/lvgl/native']);
	for (const [key] of entries) {
		const parts = key.split('/');
		for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join('/'));
	}
	for (const dir of directories) await directory(join(workspace, dir));
	for (const [key, bytes] of entries) {
		const file = join(workspace, key);
		if (existing.has(key) && (await readFile(file)).equals(bytes)) continue;
		// Atomic replacement protects hard links. A crash can only leave a
		// temporary file outside the workspace, where it won't affect Cargo.
		const temporary = join(target, 'silicts-' + randomUUID() + '.tmp');
		await writeFile(temporary, bytes, { flag: 'wx' });
		await rename(temporary, file);
	}
	return join(workspace, 'Cargo.toml');
}
