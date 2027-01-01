// SilicTS community registry entry generator. MIT, see LICENSE.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import catalog from './vscode-extension/catalog.cjs';
import { validateContents } from './registry-validation.mjs';

const limit = 8 * 1024 * 1024;
const manifestName = 'silicts.package.json';

// Inspect committed, ordinary Git blobs. No checkout, package installation,
// content filters, or author-supplied scripts. stdout is a single JSON object.
function prepare(directory, revision = 'HEAD') {
	if (revision !== 'HEAD' && !/^[0-9a-f]{40}$/.test(revision))
		throw new Error('Use HEAD or a full lowercase commit SHA.');
	const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args],
		{ cwd: resolve(directory), maxBuffer: limit, windowsHide: true });
	const commit = git('rev-parse', '--verify', revision + '^{commit}').toString().trim();
	function blob(source, remaining) {
		const meta = git('ls-tree', '-l', commit, '--', source).toString();
		const match = /^100(?:644|755) blob ([a-f0-9]{40}) +(\d+)\t/.exec(meta);
		if (!match) throw new Error('Expected a committed regular file at ' + source);
		if (Number(match[2]) > remaining) throw new Error('Exceeded size limit at ' + source);
		return git('cat-file', 'blob', match[1]);
	}
	const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(blob(manifestName, 65536)));
	const { schemaVersion, files, ...metadata } = manifest;
	if (schemaVersion !== 1 || !files || typeof files !== 'object' || Array.isArray(files) || 'commit' in metadata)
		throw new Error('Invalid ' + manifestName + '. See registry/templates for examples.');

	// Validate all names and source paths before passing them to Git.
	const entry = { ...metadata, commit, files: Object.entries(files).map(([path, source]) =>
		({ path, source, bytes: 1, sha256: '0'.repeat(64) })) };
	const candidate = { schemaVersion, packages: [...catalog.search(), entry] };
	catalog.validate(candidate);
	let remaining = limit;
	const contents = new Map();
	for (const file of entry.files) {
		const bytes = blob(file.source, remaining);
		remaining -= bytes.length;
		file.bytes = bytes.length;
		file.sha256 = createHash('sha256').update(bytes).digest('hex');
		contents.set(file.path, bytes);
	}
	catalog.validate(candidate);
	validateContents(entry, contents);
	return entry;
}

try {
	if (process.argv.length < 3 || process.argv.length > 4)
		throw new Error('Use node tools/prepare-registry.mjs <package-repository> [commit].');
	console.log(JSON.stringify(prepare(...process.argv.slice(2)), null, '\t'));
} catch (error) {
	console.error('Cannot prepare registry entry. ' + error.message);
	process.exitCode = 1;
}
