// SilicTS atomic publication for both CLI entry points. Project license not selected.
import { mkdir, lstat, open, link, unlink, rename } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { dirname, join } from "node:path";
import { validateSourceMap } from "./aot-debug.mjs";

async function temporaryFile(directory, label, data) {
	const file = join(directory, `.${label}-${randomUUID()}.tmp`);
	const descriptor = await open(file, "wx");
	try {
		await descriptor.writeFile(data);
		await descriptor.sync();
	} catch (error) {
		await descriptor.close();
		await unlink(file).catch(() => {});
		throw error;
	}
	await descriptor.close();
	return file;
}

async function existingAsset(file, expected) {
	let metadata;
	try { metadata = await lstat(file); }
	catch (error) { if (error.code === "ENOENT") return false; throw error; }
	if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`Asset sidecar must be a regular file, not a link: ${file}`);
	const descriptor = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
	try {
		const current = await descriptor.stat();
		if (!current.isFile() || current.size !== expected.length) throw new Error(`Asset content collision or corruption: ${file}`);
		const actual = Buffer.alloc(expected.length);
		let offset = 0;
		while (offset < actual.length) {
			const { bytesRead } = await descriptor.read(actual, offset, actual.length - offset, offset);
			if (!bytesRead) throw new Error(`Asset sidecar changed while being read: ${file}`);
			offset += bytesRead;
		}
		const { bytesRead } = await descriptor.read(Buffer.alloc(1), 0, 1, offset);
		if (bytesRead || !actual.equals(expected)) throw new Error(`Asset content collision or corruption: ${file}`);
		return true;
	} finally { await descriptor.close(); }
}

export async function publishArtifact(output, artifact) {
	const directory = dirname(output);
	await mkdir(directory, { recursive: true });
	try {
		const previous = await lstat(output);
		if (!previous.isFile() || previous.isSymbolicLink()) throw new Error(`Package output must be a regular file, not a link: ${output}`);
	} catch (error) { if (error.code !== "ENOENT") throw error; }
	if (artifact.assets.length) {
		const assetDirectory = join(directory, "assets");
		try { await mkdir(assetDirectory); } catch (error) { if (error.code !== "EEXIST") throw error; }
		const metadata = await lstat(assetDirectory);
		if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error(`Asset output must be a directory, not a link: ${assetDirectory}`);
		for (const asset of artifact.assets) {
			if (!/^assets\/[0-9a-f]{64}\.(rgba8|rgb565|rgb565a8|bin|ttf)$/.test(asset.path) || !Buffer.isBuffer(asset.data) || asset.data.length > 4 * 1048576)
				throw new Error("Compiler returned an invalid external asset");
			const file = join(directory, asset.path);
			if (await existingAsset(file, asset.data)) continue;
			const temporary = await temporaryFile(assetDirectory, "uvm-asset", asset.data);
			try {
				// A hard link publishes a complete file atomically without replacing
				// an existing content-addressed asset used by another package.
				try { await link(temporary, file); }
				catch (error) {
					if (error.code !== "EEXIST") throw new Error(`Cannot publish asset atomically: ${error.message}`);
					if (!await existingAsset(file, asset.data)) throw new Error(`Asset disappeared during publication: ${file}`);
				}
			} finally { await unlink(temporary); }
		}
	}
	// All referenced files are durable before the package becomes visible.
	// Prior assets are never deleted: other packages may still reference them.
	if (artifact.sourceMap) {
		validateSourceMap(artifact.sourceMap, artifact.binary);
		const mapPath = `${output}.map.json`;
		try { const info = await lstat(mapPath); if (!info.isFile() || info.isSymbolicLink()) throw new Error('Source map output must be a regular file'); }
		catch (error) { if (error.code !== 'ENOENT') throw error; }
		const mapTemporary = await temporaryFile(directory, 'silicts-map', JSON.stringify(artifact.sourceMap) + '\n');
		try { await rename(mapTemporary, mapPath); }
		finally { await unlink(mapTemporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
	}
	const temporary = await temporaryFile(directory, "uvm-package", artifact.binary);
	try { await rename(temporary, output); }
	finally { await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; }); }
}
