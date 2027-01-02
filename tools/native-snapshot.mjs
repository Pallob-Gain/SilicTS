// SilicTS native source snapshots. Project license not selected.
import fs from 'node:fs';
import path from 'node:path';
import { firmwareCores } from '../hardware/cores.mjs';

// Share the same input list between the local source digest and global copies.
// Never copy an entire include folder (it may also contain private settings).
const nativeFile = /\.(?:h|hh|hpp|hxx|h\+\+|inc|inl|ipp|tpp|tcc|def|c|cc|cpp|cxx|c\+\+)$/i;

function rootDirectory(root) {
	if (!path.isAbsolute(root) || !fs.lstatSync(root).isDirectory())
		throw new Error('Expected a real, absolute native directory without links: ' + root);
	return path.resolve(root);
}

function portable(value) {
	if (typeof value !== 'string' || !value || /^[\\/]|[<>:"|?*\x00-\x1f]/.test(value))
		throw new Error('Expected a portable relative native path: ' + value);
	return value.replaceAll('\\', '/');
}

// Check each component before a subsequent ".." could hide a linked directory.
function input(root, value, { directory = false, optional = false } = {}) {
	const parts = [];
	for (const part of portable(value).split('/')) {
		if (!part || part === '.') continue;
		if (part === '..') {
			if (!parts.pop()) throw new Error('Native path escapes the project: ' + value);
			continue;
		}
		if (/^\.|[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))
			throw new Error('Invalid native path component: ' + part);
		parts.push(part);
		const info = fs.lstatSync(path.join(root, ...parts), { throwIfNoEntry: false });
		if (!info) {
			if (optional) return;
			throw new Error('Missing native ' + (directory ? 'include directory' : 'input') + ': ' + value);
		}
		if (info.isSymbolicLink() || info.isFile() && info.nlink !== 1)
			throw new Error('Native paths must not traverse links: ' + value);
	}
	const file = parts.join('/') || '.';
	const info = fs.lstatSync(path.join(root, file));
	if (directory ? !info.isDirectory() : !info.isFile() || !nativeFile.test(file))
		throw new Error('Expected a native ' + (directory ? 'directory' : 'header or implementation file') + ': ' + value);
	return file;
}

// Include literal project headers from all conditional branches, even those
// only used by a different target. Leave standard/toolchain headers external.
// No compiler or application code runs while checking the input list.
function* includes(file, text) {
	const tokens = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|R"([^\s()\\]{0,16})\([\s\S]*?\)\1"|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g;
	const source = text.replace(/\r\n?/g, '\n').replace(/\\\n/g, '')
		.replace(tokens, piece => piece[0] === '/' ? ' ' : piece.startsWith('R"') ? '@' : piece);
	for (const line of source.split('\n')) {
		const directive = /^\s*(?:#|%:)\s*(include_next|include|import)\b(.*)$/.exec(line);
		if (!directive) continue;
		const match = /^\s*(?:"([^"]+)"|<([^>]+)>)\s*$/.exec(directive[2]);
		if (!match || directive[1] === 'include_next')
			throw new Error('Unsupported include in ' + file + '. Use a literal #include "header.h" or #include <header.h>.');
		yield { name: portable(match[1] || match[2]), quoted: !!match[1] };
	}
}

// The ABI header is supplied by SilicTS at native build time. Some IDF
// libraries also quote platform headers. A real local file always wins here.
function platformHeader(name, targets) {
	return name === 'SilicTS.h' || name === 'uvm_native.h' || (firmwareCores.some(core => core.platform === 'esp-idf' && targets?.includes(core.id)) &&
		/^(?:esp_\w+|(?:freertos|driver)\/\w+)\.h$/.test(name));
}

function collect(root, options) {
	const header = input(root, options.header);
	const sources = (options.sources ?? []).map(file => input(root, file));
	const includeDirectories = (options.includeDirectories ?? []).map(dir => input(root, dir, { directory: true }));
	const search = [...new Set([path.posix.dirname(header), ...includeDirectories])];
	// Set iteration visits newly inserted files once, including cyclic includes.
	const files = new Set([header, ...sources]);
	for (const file of files) {
		for (const { name, quoted } of includes(file, fs.readFileSync(path.join(root, file), 'utf8'))) {
			const dirs = quoted ? [path.posix.dirname(file), ...search] : search;
			let resolved;
			for (const dir of dirs) {
				resolved = input(root, dir + '/' + name, { optional: true });
				if (resolved) break;
			}
			if (resolved) files.add(resolved);
			else if (quoted && !platformHeader(name, options.targets))
				throw new Error('Missing native header "' + name + '" included by ' + file + '. Add its directory with --include or use <...> for system headers.');
		}
	}
	return { files: [...files].sort(), settings: { ...options, header, sources, includeDirectories } };
}

export function nativeInputs(root, options) {
	return collect(rootDirectory(root), options).files;
}

export function snapshotNative(root, destination, options) {
	const { files, settings } = collect(rootDirectory(root), options);
	if (fs.readdirSync(rootDirectory(destination)).length)
		throw new Error('Native staging directory must be empty: ' + destination);
	for (const dir of settings.includeDirectories)
		fs.mkdirSync(path.join(destination, dir), { recursive: true });
	for (const file of files) {
		const target = path.join(destination, file);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.copyFileSync(path.join(root, file), target, fs.constants.COPYFILE_EXCL);
	}
	return settings;
}
