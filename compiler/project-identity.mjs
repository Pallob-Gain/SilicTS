// SilicTS project identity and metadata-only member discovery. Project license not selected.
import fs from 'node:fs';
import path from 'node:path';
import { chipForBoard, loadBoard } from '../hardware/board-packages.mjs';

const generated = new Set(['.git', '.cache', '.silicts', '.uvm', 'node_modules', 'target', 'out', 'dist', 'build']);
const packages = ['library', 'board', 'driver', 'core'];
const fields = {
	app: ['target', 'entries', 'assets', 'build', 'dependencies', 'numericWarnings', 'warningsAsErrors'],
	workspace: ['members'],
};
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

// Only these scalar defaults can reach the firmware builder. In particular,
// paths, setup, profiling, test switches and upload options belong to the CLI.
const buildValues = {
	console: ['uart', 'usb', 'none'],
	coreDebugLevel: ['none', 'error', 'warn', 'info', 'debug', 'verbose'],
	cpuFrequency: [48, 64, 80, 96, 120, 160, 240, 360, 600, 'highest'],
	usbDfuOnBoot: [false, true],
	performanceProfile: ['baseline', 'speed'],
	icache: ['16k', '32k'],
	opt: [0, 1, 2, 3, 's', 'z'],
	mode: ['aot', 'vm'],
	panicSites: ['device', 'host'],
	h264Decoder: ['esp-h264', 'openh264'],
};

// Metadata discovery does not follow a project-supplied target path. Unknown
// targets and registry packages receive their final check against the verified
// board at build time. Only a numeric override needs to resolve a chip here.
function frequencyOptions(target, directory) {
	if (typeof target === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(target) && !/\.(json|ts)$/.test(target)) {
		try {
			const chip = chipForBoard(loadBoard(target, { project: directory }));
			if (chip.cpuFrequenciesMHz?.length) return [...chip.cpuFrequenciesMHz, 'highest'];
		} catch { /* Board lookup belongs to the target resolver. */ }
	}
	return buildValues.cpuFrequency;
}

function buildOptions(value, node, report, target, directory) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		report('build must be an object of firmware defaults', node);
		return;
	}
	const result = {};
	const seen = new Set();
	for (const property of node.properties) {
		const key = property.name.text;
		if (seen.has(key)) report('Repeated configuration key build.' + key, property.name);
		seen.add(key);
		const choices = key === 'cpuFrequency' && typeof value[key] === 'number' ? frequencyOptions(target, directory) : buildValues[key];
		if (!Object.hasOwn(buildValues, key)) report('Unknown build setting ' + key, property.name);
		else if (!choices.includes(value[key]))
			report('build.' + key + ' must be one of ' + choices.map(v => JSON.stringify(v)).join(', '), property.initializer);
		else result[key] = value[key];
	}
	return result;
}

// Project paths use portable forward slashes. A wildcard represents exactly
// one directory. Never follow a link through a manifest to an external tree.
function validPath(root, value, member = false) {
	if (!nonempty(value)) return false;
	const parts = value.split('/');
	if (member && (parts.length < 2 || parts.at(-1) !== 'silicts.json')) return false;
	for (const part of parts) {
		if (member && part === '*') continue;
		if (!part || /[. ]$|[\\:*?"<>|\u0000-\u001f]/.test(part)) return false;
		if (member && generated.has(part.toLowerCase())) return false;
	}
	if (member) return true;
	// A missing file may be a new unsaved entry. Its existing parents must
	// still be local. Existence and file type are checked by the consumer.
	let current = root;
	for (const part of parts) {
		current = path.join(current, part);
		try {
			const info = fs.lstatSync(current, { throwIfNoEntry: false });
			if (!info) break;
			if (info.isSymbolicLink()) return false;
		} catch { return false; }
	}
	return true;
}

export function projectIdentity(settings, directory, positions, report) {
	if (!Object.hasOwn(settings, 'schemaVersion') && !Object.hasOwn(settings, 'kind')) {
		if (positions.has('build')) report('build requires a schema version 1 app', positions.get('build').name);
		return;
	}
	const { schemaVersion, kind, name } = settings;
	const error = (key, message) => report(message, positions.get(key)?.initializer);
	if (schemaVersion !== 1) {
		error('schemaVersion', 'Unsupported silicts.json schemaVersion. Use version 1 or install compatible tools from https://github.com/Pallob-Gain/SilicTS/releases');
		return;
	}
	const allowed = packages.includes(kind) ? ['manifest'] :
		typeof kind === 'string' && Object.hasOwn(fields, kind) ? fields[kind] : undefined;
	if (!allowed) {
		error('kind', 'kind must be app, workspace, library, driver, board or core');
		return;
	}
	for (const [key, property] of positions) {
		if (!['$schema', 'schemaVersion', 'kind', 'name', ...allowed].includes(key))
			report('Unknown ' + kind + ' setting ' + key, property.name);
	}
	if (!nonempty(name)) error('name', 'A SilicTS project requires a name');
	if ('$schema' in settings && !nonempty(settings.$schema)) error('$schema', '$schema must be a non-empty string');
	const project = { schemaVersion, kind, name, root: directory };
	function paths(key) {
		const items = settings[key];
		if (!Array.isArray(items) || !items.length || items.some(item => !validPath(directory, item, key === 'members'))) {
			error(key, key === 'members' ? 'members must list relative silicts.json paths, with * only as a directory' :
				'entries must list relative paths inside this app');
			return [];
		}
		return [...new Set(items)];
	}
	if (kind === 'workspace') project.members = paths('members');
	else if (kind === 'app') {
		project.entries = paths('entries').map(item => path.join(directory, item));
		if (!Object.hasOwn(settings, 'target')) error('target', 'Set a board target or use desktop for a simulator project');
		if ('assets' in settings && !['embedded', 'external'].includes(settings.assets))
			error('assets', 'assets must be embedded or external');
		if ('dependencies' in settings && (!settings.dependencies || typeof settings.dependencies !== 'object' ||
			Array.isArray(settings.dependencies) || !Object.entries(settings.dependencies).every(([id, version]) => nonempty(id) &&
				(nonempty(version) || version && ['local', 'global', 'arduino'].includes(version.provider) && nonempty(version.version)))))
			error('dependencies', 'dependencies must map names to versions or native library specifications');
		if (positions.has('build')) project.build = buildOptions(settings.build, positions.get('build').initializer, report, settings.target, directory);
		project.assets = settings.assets ?? 'embedded';
		project.dependencies = settings.dependencies ?? {};
	} else if (!validPath(directory, settings.manifest)) error('manifest', 'manifest must be a relative path inside this project');
	else project.manifest = path.join(directory, settings.manifest);
	return project;
}

// Resolve only the selected app, after manifest validation. Discovery and
// editor checks don't choose an entry or walk the public resource tree.
export function appBuildInputs({ root, entries }, requested) {
	if (requested !== undefined) {
		const file = path.resolve(root, requested);
		entries = entries.filter(entry => entry === file);
	} else if (entries.length > 1) {
		entries = entries.filter(entry => entry === path.join(root, 'src/main.ts') || entry === path.join(root, 'src/main.tsx'));
	}
	if (entries.length !== 1) return;
	const directory = path.join(root, 'public');
	// Include dangling links in the compiler's normal publicResources checks.
	const publicDir = fs.lstatSync(directory, { throwIfNoEntry: false }) ? directory : undefined;
	return { entry: entries[0], publicDir };
}

// Return only manifest paths. Listing a workspace neither reads child source
// nor installs packages, picks a default app, or executes workspace code.
export function listWorkspaceMembers(project) {
	if (project.kind !== 'workspace' || project.diagnostics.length) throw new Error('Expected a valid SilicTS workspace');
	const found = new Set();
	for (const pattern of project.members) {
		let directories = [project.root];
		for (const part of pattern.split('/').slice(0, -1)) {
			const next = [];
			for (const directory of directories) {
				if (part === '*') {
					for (const child of fs.readdirSync(directory, { withFileTypes: true })) {
						if (child.isDirectory() && !generated.has(child.name.toLowerCase()))
							next.push(path.join(directory, child.name));
					}
				} else {
					const child = path.join(directory, part);
					if (fs.lstatSync(child, { throwIfNoEntry: false })?.isDirectory()) next.push(child);
				}
			}
			directories = next;
		}
		for (const directory of directories) {
			const file = path.join(directory, 'silicts.json');
			if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) found.add(file);
		}
	}
	return [...found].sort();
}
