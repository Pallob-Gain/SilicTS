// SilicTS native library management. Project license not selected.
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { exists, globalRoot, inside, jsonFile, libraryPaths, loadBinding, pinsMatch, slash, treeFiles, validId, validVersion } from '../compiler/library-store.mjs';
import { checkSpec, generateBinding, nameOf } from './managed-bindings.mjs';
import { loadBoard } from '../hardware/board-packages.mjs';
import { parseLibraryOptions } from './libraries.mjs';

function parseAction(args) {
	const global = args.filter(arg => arg === '--global' || arg === '-g');
	if (global.length > 1) throw new Error('Use --global or -g once');
	const [command, ...rest] = args.filter(arg => !global.includes(arg));
	const shared = !!global.length;
	if (command === 'restore' && !shared && rest.every(arg => arg === '--locked'))
		return { action: 'restore', locked: rest.includes('--locked') };
	if (command === 'library' && rest[0] === 'list' && rest.length === 1) return { action: 'list', shared };
	if (command === 'remove' || command === 'library' && rest[0] === 'use') {
		const action = command === 'remove' ? command : rest.shift();
		const versionAt = rest.indexOf('--version');
		const version = versionAt < 0 ? undefined : validVersion(rest.splice(versionAt, 2)[1]);
		if (rest.length !== 1 || action === 'use' && shared || action === 'remove' && !shared && version)
			throw new Error('Use library use NAME [--version VERSION] or remove NAME [--global [--version VERSION]]');
		if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(rest[0])) throw new Error('Expected a library ID, not a path');
		return { action, id: nameOf(rest[0]), shared, version };
	}
	const { options, positional } = parseLibraryOptions([command, ...rest]);
	const { clang, name, version, recipe, sdk, ...fields } = options;
	if (sdk) throw new Error('SDK bindings require the development checkout and cannot be global');
	if (command === 'bind' && positional.length === 1 && !recipe) {
		const header = slash(positional[0]);
		const id = nameOf(name ?? path.basename(header, path.extname(header)));
		for (const key of ['sources', 'includeDirectories']) fields[key] = fields[key].map(slash);
		for (const key of ['sources', 'includeDirectories', 'defines', 'syncCallbacks']) if (!fields[key].length) delete fields[key];
		return { action: 'install', shared, clang, id, spec: { provider: 'local', version: version ?? '1.0.0', header, ...fields } };
	}
	if (command === 'add' && positional.length === 2 && positional[0] === 'arduino' && name === undefined &&
		!Object.values(fields).some(value => !Array.isArray(value) || value.length))
		return { action: 'install', shared, clang, id: nameOf(positional[1]),
			spec: { provider: 'arduino', name: positional[1], version, ...(recipe && { recipe: slash(recipe) }) } };
	throw new Error('Expected bind HEADER, add arduino NAME, library list, library use NAME or remove NAME');
}

const subdirs = root => exists(root) ? fs.readdirSync(root, { withFileTypes: true })
	.filter(entry => entry.isDirectory() && !entry.name.startsWith('.')).map(d => d.name).sort() : [];
const brief = (id, spec, integrity) => ({ id, provider: spec.provider, version: spec.version, integrity });
function globalVersion(id, version) {
	if (version) return validVersion(version);
	const versions = subdirs(inside(globalRoot(), id));
	if (versions.length !== 1) throw new Error(versions.length ?
		'Choose --version for ' + id + ' (' + versions.join(', ') + ')' : 'No global installation of ' + id);
	return validVersion(versions[0]);
}

function listGlobal() {
	const libraries = [];
	for (const id of subdirs(globalRoot())) {
		for (const version of subdirs(inside(globalRoot(), validId(id)))) {
			const binding = loadBinding(null, id, { provider: 'global', version });
			libraries.push(brief(id, { provider: binding.needsArduino ? 'arduino' : 'local', version }, binding.integrity));
		}
	}
	return libraries;
}

// Publish a complete version in one rename. The same version can never silently
// become a different implementation, even when two installations race.
async function sharedAction(root, { action, id, spec, version, clang }, offline) {
	if (action === 'list') return listGlobal();
	const parent = inside(globalRoot(), id);
	if (action === 'remove') {
		const selected = { provider: 'global', version: globalVersion(id, version) };
		const current = loadBinding(null, id, selected);
		assertGenerated(current.directory, ['source', ...generated]);
		const snapshot = path.join(current.directory, 'source');
		if (!isDeepStrictEqual(treeFiles(snapshot), Object.keys(current.inputHashes).sort()))
			throw new Error('Unexpected files in global library ' + id);
		fs.rmSync(current.directory, { recursive: true });
		return [brief(id, selected, current.integrity)];
	}
	if (action !== 'install') throw new Error('Unsupported shared library action');
	fs.mkdirSync(parent, { recursive: true });
	const stage = fs.mkdtempSync(path.join(parent, '.install-'));
	try {
		const pin = await generateBinding(root, id, spec, stage, { global: true, offline, clang });
		const selected = { provider: 'global', version: pin.spec.version };
		const { directory } = libraryPaths(null, id, 'global', selected.version);
		if (!exists(directory)) fs.renameSync(stage, directory);
		else if (loadBinding(null, id, selected).integrity !== pin.integrity)
			throw new Error('Different content already installed for ' + id + ' ' + selected.version + '. Choose another --version.');
		return [brief(id, pin.spec, pin.integrity)];
	} finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

const generated = ['binding.json', 'index.d.ts', 'wrapper.cpp'];
function assertGenerated(directory, allowed) {
	if (!fs.lstatSync(directory).isDirectory() || fs.readdirSync(directory).some(name => !allowed.includes(name)))
		throw new Error('Refusing to replace unrelated files in ' + directory);
}

// Finish discovery, snapshots and checksum checks before swapping generated
// folders or the two JSON files. Roll back earlier renames on any failure.
function publish(stage, changes) {
	const undo = [];
	try {
		for (const [file, replacement] of changes) {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			if (exists(file)) {
				const backup = path.join(stage, '.previous-' + undo.length);
				fs.renameSync(file, backup);
				undo.push([backup, file]);
			}
			if (replacement) {
				fs.renameSync(replacement, file);
				undo.push([file, replacement]);
			}
		}
	} catch (error) {
		for (const [from, to] of undo.reverse()) fs.renameSync(from, to);
		throw error;
	}
}

const sorted = value => Object.fromEntries(Object.keys(value).sort().map(id => [id, value[id]]));
function writeChange(stage, changes, file, value) {
	const next = path.join(stage, path.basename(file));
	fs.writeFileSync(next, JSON.stringify(value, null, '\t') + '\n', { flag: 'wx' });
	changes.push([file, next]);
}

function stageFolders(root, stage, changes, id, old, spec) {
	const before = old?.spec;
	if (spec?.provider === 'global' && before?.provider === 'global') return;
	const binding = inside(root, '.silicts/bindings/' + id);
	const library = inside(root, '.silicts/libraries/' + id);
	if (exists(binding)) assertGenerated(binding, generated);
	if (exists(library)) {
		if (before?.provider !== 'arduino') throw new Error('Unmanaged library directory ' + library);
		const file = inside(binding, 'binding.json');
		// The public restore command can regenerate a missing bindings folder.
		// Replacing a remaining source tree requires a known inventory.
		const hashes = exists(file) ? jsonFile(file).inputHashes : undefined;
		const next = spec?.provider === 'arduino' ? jsonFile(path.join(stage, 'bindings', id, 'binding.json')).inputHashes : undefined;
		if (treeFiles(library).some(name => !Object.hasOwn(hashes ?? next ?? {}, name)))
			throw new Error('Refusing to remove extra files in ' + library);
		assertGenerated(library, ['arduino', 'recipe']);
	}
	if (spec?.provider === 'arduino' || before?.provider === 'arduino')
		changes.push([library, spec?.provider === 'arduino' ? path.join(stage, 'libraries', id) : null]);
	if (spec && spec.provider !== 'global' || before && before.provider !== 'global')
		changes.push([binding, spec && spec.provider !== 'global' ? path.join(stage, 'bindings', id) : null]);
}

async function stagePin(root, stage, changes, id, spec, old, options) {
	checkSpec(id, spec, true);
	const same = old && isDeepStrictEqual(spec, old.spec);
	if (spec.provider === 'global') {
		const binding = loadBinding(root, id, spec, same ? old.integrity : undefined);
		return { spec, integrity: binding.integrity };
	}
	if (options.restore && same) {
		const { directory, source } = libraryPaths(root, id, spec.provider, spec.version);
		if (generated.every(name => exists(inside(directory, name))) && exists(source)) {
			loadBinding(root, id, spec, old.integrity);
			return old;
		}
	}
	const pin = await generateBinding(root, id, spec, stage, {
		...options, locked: options.restore && same ? old.archives : undefined,
	});
	if (options.restore && same && !isDeepStrictEqual(old, pin))
		throw new Error('Restored library differs from the pin for ' + id + '. Run bind or add explicitly to update it.');
	stageFolders(root, stage, changes, id, old, spec);
	return pin;
}

async function projectAction(root, request, offline, engine) {
	const { action, id, version, locked, clang } = request;
	const manifest = inside(root, 'silicts.json');
	const app = jsonFile(manifest);
	if (app.kind !== 'app' || app.schemaVersion !== 1) throw new Error('Select an application with silicts.json.');
	const file = inside(root, 'silicts.lock.json');
	const legacy = path.join(root, 'uvm.lock.json');
	if (exists(legacy) && jsonFile(legacy).libraries?.length)
		throw new Error('This project has legacy native bindings. Keep the existing checkout workflow or migrate them in a fresh app.');
	if (locked && !exists(file)) throw new Error('Missing silicts.lock.json for locked restore');
	const hadLock = exists(file);
	const lock = hadLock ? jsonFile(file) : { schemaVersion: 1, target: app.target, ...(engine && { engine }), dependencies: {} };
	if (lock.schemaVersion !== 1 || lock.target !== app.target || !lock.dependencies || Array.isArray(lock.dependencies))
		throw new Error('Invalid or mismatched project lock');
	const specs = { ...app.dependencies }, pins = { ...lock.dependencies };
	const restore = action === 'restore';
	if ((!restore || locked) && !pinsMatch(specs, pins))
		throw new Error('Dependencies differ from silicts.lock.json. Run silicts restore to reconcile them.');
	if (action === 'list') return Object.entries(specs).map(([key, spec]) => brief(key, spec, pins[key].integrity));
	for (const key of Object.keys(pins)) validId(key);
	if (action === 'use') {
		if (Object.hasOwn(specs, id) && specs[id].provider !== 'global')
			throw new Error('A local library already provides ' + id + '. Remove it before selecting a global version.');
		specs[id] = { provider: 'global', version: globalVersion(id, version) };
	} else if (action === 'remove') {
		if (!Object.hasOwn(specs, id)) throw new Error('No project library named ' + id);
		delete specs[id];
	} else if (action === 'install') {
		const spec = request.spec;
		// Resolve once at bind time and pin the result. A board change must
		// never silently reinterpret the library's ABI during a locked restore.
		if (spec.provider === 'local' && spec.targets === undefined) {
			const { chip } = loadBoard(app.target, { project: root });
			specs[id] = { ...spec, targets: [chip === 'desktop' ? 'host' : chip] };
		} else specs[id] = spec;
	}
	if (Object.keys(specs).length > 64) throw new Error('Too many native libraries');
	const local = inside(root, '.silicts');
	fs.mkdirSync(local, { recursive: true });
	const stage = fs.mkdtempSync(path.join(local, '.install-'));
	const changes = [];
	try {
		const ids = restore ? new Set([...Object.keys(specs), ...Object.keys(pins)]) : [id];
		for (const key of ids) {
			validId(key);
			if (!Object.hasOwn(specs, key)) {
				stageFolders(root, stage, changes, key, pins[key]);
				delete pins[key];
				continue;
			}
			const pin = await stagePin(root, stage, changes, key, specs[key], pins[key], { restore, offline, clang });
			pins[key] = pin;
			specs[key] = pin.spec;
		}
		if (!isDeepStrictEqual(app.dependencies ?? {}, specs)) {
			if (locked) throw new Error('Locked restore cannot change project dependencies');
			writeChange(stage, changes, manifest, { ...app, dependencies: sorted(specs) });
		}
		if (!hadLock || !isDeepStrictEqual(lock.dependencies, pins) || (engine && !lock.engine)) {
			if (locked) throw new Error('Locked restore cannot update library identities');
			writeChange(stage, changes, file, { ...lock, ...(engine && { engine }), dependencies: sorted(pins) });
		}
		if (!isDeepStrictEqual(jsonFile(manifest), app) || hadLock !== exists(file) ||
			(hadLock && !isDeepStrictEqual(jsonFile(file), lock)))
			throw new Error('The project changed during installation. Retry with the updated settings.');
		publish(stage, changes);
		return [...ids].filter(key => pins[key] || lock.dependencies[key]).map(key => {
			const pin = pins[key] ?? lock.dependencies[key];
			return brief(key, pin.spec, pin.integrity);
		});
	} finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

export async function manageLibraries(args, root, { offline = false, engine } = {}) {
	const request = parseAction(args);
	const libraries = request.shared ? await sharedAction(root, request, offline) : await projectAction(root, request, offline, engine);
	return { scope: request.shared ? 'global' : 'project', action: request.action, libraries };
}

export function librarySummary({ action, scope, libraries }) {
	const verb = { use: 'Selected', install: 'Installed', remove: 'Removed', list: 'Available', restore: 'Restored' }[action];
	return libraries.length ? libraries.map(l => [verb, scope, l.id, l.version, '(' + l.provider + ')'].join(' ')).join('\n')
		: 'No ' + scope + ' libraries.';
}

// The source checkout has a workspace-level uvm.lock.json used by its npm
// scripts. Keep that flow available outside an app, including bind --sdk.
export async function checkoutLibraryCommand(args) {
	const shared = args.includes('--global') || args.includes('-g');
	if (args.includes('--sdk')) {
		if (shared) throw new Error('SDK bindings cannot be global');
		return false;
	}
	const cwd = process.cwd();
	let root = cwd;
	while (!shared && !exists(path.join(root, 'silicts.json')) && path.dirname(root) !== root)
		root = path.dirname(root);
	const file = path.join(root, 'silicts.json');
	if (!shared && (!exists(file) || jsonFile(file).kind !== 'app')) {
		if (args[0] === 'bind' || args[0] === 'add') return false;
		throw new Error('Select a SilicTS app, or use --global for shared libraries.');
	}
	const report = await manageLibraries(args.filter(arg => arg !== '--offline'), root, { offline: args.includes('--offline') });
	if (!shared && report.action !== 'list') {
		const { prepareEditor } = await import('./starter.mjs');
		await prepareEditor(root, { tasks: false, checkout: true, entries: jsonFile(file).entries });
	}
	console.log(librarySummary(report));
	return true;
}
