// SilicTS offline local preview setup. Project license not selected.
// Inventory checks detect damage. Only install a local build trusted by the user.
'use strict';

const { createHash } = require('node:crypto');
const { createReadStream, createWriteStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');

const manifest = 'engine/preview.json';
const required = [
	'bin/silicts.exe', 'engine/node.exe', 'engine/tools/managed.mjs', 'engine/compiler/index.mjs',
	'engine/bin/uvm-runtime.exe', 'engine/bin/uvm-simulator.exe', 'engine/bin/gtk-4-1.dll',
	'engine/package.json', 'engine/templates/touch-counter/src/main.ts',
	'engine/templates/touch-counter/src/app.tsx', 'engine/templates/hello/src/main.ts', 'notices/README.txt',
];

async function directory(folder, create = false) {
	if (create) await fs.mkdir(folder, { recursive: true });
	if (!(await fs.lstat(folder)).isDirectory() || path.relative(folder, await fs.realpath(folder)))
		throw new Error('Expected a local directory without links at ' + folder);
}

async function fileSize(file) {
	const stat = await fs.lstat(file);
	if (!stat.isFile() || stat.nlink !== 1) throw new Error('Expected a regular file without links at ' + file);
	return stat.size;
}

async function readPreview(source, programs) {
	if (!path.isAbsolute(source) || !path.isAbsolute(programs)) throw new Error('Select absolute preview and Programs paths.');
	await directory(source);
	await directory(path.join(source, 'engine'));
	const file = path.join(source, manifest);
	if (await fileSize(file) > 8 * 1024 * 1024) throw new Error('Oversized preview inventory.');
	const metadata = await fs.readFile(file);
	const { host, protocolVersion, packageVersion, aotAbiVersion, files, digest, version } = JSON.parse(metadata);
	if (host !== 'win32-x64' || protocolVersion !== 1 || typeof version !== 'string'
		|| !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version)
		|| ![packageVersion, aotAbiVersion].every(n => Number.isSafeInteger(n) && n > 0)
		|| !Array.isArray(files) || createHash('sha256').update(JSON.stringify(files)).digest('hex') !== digest)
		throw new Error('Incompatible or damaged SilicTS Windows x64 preview.');

	const names = new Set([manifest]);
	let bytes = metadata.length;
	for (const entry of files) {
		const name = entry.path;
		if (typeof name !== 'string' || !/^(bin|engine|notices)\//.test(name) || names.has(name.toLowerCase())
			|| name.split('/').some(part => !/^[a-z0-9._+@-]+$/i.test(part) || part.endsWith('.')
				|| /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part))
			|| !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256))
			throw new Error('Invalid preview inventory entry.');
		names.add(name.toLowerCase());
		bytes += entry.bytes;
	}
	if (!Number.isSafeInteger(bytes) || required.some(name => !files.some(entry => entry.path === name && entry.bytes)))
		throw new Error('Incomplete SilicTS preview.');
	const destination = path.join(programs, 'SilicTS', 'previews', digest.slice(0, 16));
	return { details: { version, digest, bytes, destination }, metadata, files };
}

async function inspectPreview(source, programs) {
	return (await readPreview(source, programs)).details;
}

async function copyVerified(source, target, entry) {
	if (await fileSize(source) !== entry.bytes) throw new Error('Wrong preview size for ' + entry.path);
	const hash = createHash('sha256');
	let bytes = 0;
	await pipeline(createReadStream(source), async function* (input) {
		for await (const chunk of input) {
			bytes += chunk.length;
			if (bytes > entry.bytes) throw new Error('Preview file grew during installation.');
			hash.update(chunk);
			yield chunk;
		}
	}, createWriteStream(target, { flags: 'wx' }));
	if (bytes !== entry.bytes || hash.digest('hex') !== entry.sha256)
		throw new Error('Damaged preview file ' + entry.path);
}

async function installPreview(source, programs, digest) {
	const { details, metadata, files } = await readPreview(source, programs);
	if (details.digest !== digest) throw new Error('The selected preview changed. Review it again.');
	const { destination } = details;
	const parent = path.dirname(destination);
	await directory(programs, true);
	await directory(path.dirname(parent), true);
	await directory(parent, true);
	const existing = await fs.lstat(destination).catch(error => {
		if (error.code !== 'ENOENT') throw error;
	});
	if (existing) throw new Error('An installation already exists at ' + destination);
	const stage = await fs.mkdtemp(path.join(parent, '.install-'));
	try {
		const directories = new Set();
		for (const item of files) {
			let folder = source;
			for (const part of item.path.split('/').slice(0, -1)) {
				folder = path.join(folder, part);
				if (!directories.has(folder)) {
					await directory(folder);
					await fs.mkdir(path.join(stage, path.relative(source, folder)));
					directories.add(folder);
				}
			}
			await copyVerified(path.join(source, item.path), path.join(stage, item.path), item);
		}
		await fs.writeFile(path.join(stage, manifest), metadata, { flag: 'wx' });
		await fs.rename(stage, destination);
	} catch (error) {
		await fs.rm(stage, { recursive: true, force: true, maxRetries: 3 });
		throw error;
	}
	return path.join(destination, 'bin', 'silicts.exe');
}

module.exports = { inspectPreview, installPreview };
