// SilicTS private SDK bindings. Project license not selected.
import { randomUUID } from 'node:crypto';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';

// The VM requires an absolute DLL path. Resolve it at launch, after relocation.
// Never read a registry or select an executable from an application manifest.
export async function withBundledRegistry(engine, output, imports, callback) {
	const folder = join(engine, 'bin');
	const library = join(folder, 'silicts-native.dll');
	const text = await readFile(join(folder, 'sdk-host.tsv'), 'utf8');
	const [header, ...rows] = text.trimEnd().split('\n');
	const supported = new Set(rows.map(row => row.split('\t')[0]));
	if (header !== 'uvm-host-natives-v1' || rows.some(row => !row.startsWith('native.silicts-')) ||
		imports.some(name => !supported.has(name))) throw new Error('No bundled host library for the requested native imports');
	const registry = join(output, '.sdk-' + randomUUID() + '.tsv');
	await writeFile(registry, [header, 'library\t' + library, ...rows, ''].join('\n'), { flag: 'wx' });
	try { return await callback(registry); }
	finally { await unlink(registry); }
}
