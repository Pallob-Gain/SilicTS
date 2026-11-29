// SilicTS raw web-resource packaging. Project license not selected.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { crc32 } from './bytecode.mjs';

const mime = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.webp': 'image/webp' };

export function publicResources(directory, mode) {
	if (directory === undefined) return [];
	const root = path.resolve(directory), resources = [];
	let total = 0;
	function visit(folder, segments) {
		const metadata = fs.lstatSync(folder);
		if (metadata.isSymbolicLink() || !metadata.isDirectory()) throw new Error('Public resource directories must be ordinary directories without links');
		for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
			if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(entry.name)) throw new Error(`Unsupported public resource filename: ${entry.name}`);
			const file = path.join(folder, entry.name), relative = [...segments, entry.name];
			const stat = fs.lstatSync(file);
			if (stat.isSymbolicLink()) throw new Error(`Public resources cannot contain links: ${file}`);
			if (stat.isDirectory()) { visit(file, relative); continue; }
			if (!stat.isFile() || stat.size > 4 * 1048576) throw new Error(`Public resource must be a regular file of at most 4 MiB: ${file}`);
			if (resources.length >= 128) throw new Error('At most 128 public resources are supported');
			const route = '/' + relative.join('/');
			if (route.length > 256) throw new Error('Public resource route exceeds 256 bytes');
			const data = fs.readFileSync(file);
			total += data.length;
			if (total > (mode === 'external' ? 64 : 4) * 1048576) throw new Error('Public resource total exceeds storage-mode limit');
			const hash = createHash('sha256').update(data).digest('hex');
			resources.push({ route, mime: mime[path.extname(file).toLowerCase()] ?? 'application/octet-stream', data, crc32: crc32(data), ...(mode === 'external' ? { path: `assets/${hash}.bin` } : {}) });
		}
	}
	visit(root, []);
	return resources;
}
