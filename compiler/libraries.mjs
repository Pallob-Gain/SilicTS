// uVM installed native-library descriptors. Project license not yet selected.
// Only bounded JSON metadata is consumed; no application or package JS executes.
import fs from 'node:fs';
import path from 'node:path';

const primitiveTypes=['u8','i8','u16','i16','u32','i32','u64','i64','f32','f64'];

export function projectDirectory(fileName = process.cwd()) {
	let directory = fs.existsSync(fileName) && fs.statSync(fileName).isDirectory() ? path.resolve(fileName) : path.dirname(path.resolve(fileName));
	while (true) {
		if (fs.existsSync(path.join(directory, 'uvm.lock.json'))) return directory;
		const parent = path.dirname(directory);
		if (parent === directory) return process.cwd();
		directory = parent;
	}
}

function json(file) {
	const metadata = fs.statSync(file);
	if (!metadata.isFile() || metadata.size > 1024 * 1024) throw new Error(`Native metadata must be a regular file at most 1 MiB: ${file}`);
	return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function installedLibraries(directory) {
	const lockPath = path.join(directory, 'uvm.lock.json');
	if (!fs.existsSync(lockPath)) return [];
	const lock = json(lockPath);
	if (lock.format !== 'uvm-libraries-v1' || !Array.isArray(lock.libraries) || lock.libraries.length > 64) throw new Error('Invalid uVM native library lockfile');
	return lock.libraries.map(entry => {
		if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(entry.id) || typeof entry.manifest !== 'string') throw new Error('Invalid library lock entry');
		const expected = `.uvm/libraries/${entry.id}/binding.json`;
		if (entry.manifest !== expected) throw new Error('Native library manifest must use its generated project path');
		const file = path.join(directory, expected);
		if (!fs.existsSync(file)) throw new Error(`Native bindings for ${entry.id} are missing; repeat the SilicTS add or bind command to restore them`);
		const binding = json(file);
		if (binding.format !== 'uvm-native-binding-v1' || binding.id !== entry.id || !Array.isArray(binding.exports) || binding.exports.length > 64
			|| !/^@(uvm|silicts)-libs\/[a-z0-9][a-z0-9-]{0,63}$/.test(binding.module)) throw new Error('Invalid native binding manifest');
		const names = new Set();
		if(![1,2].includes(binding.abiVersion??1))throw new Error('Unsupported native library ABI');
		const types=['number','boolean','string','buffer',...(binding.abiVersion===2?primitiveTypes:[])];
		for (const symbol of binding.exports) {
			if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(symbol.name) || typeof symbol.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(symbol.id)
				|| names.has(symbol.id) || !Number.isInteger(symbol.version) || symbol.version < 1 || symbol.version > 65535
				|| !Array.isArray(symbol.parameters) || symbol.parameters.length > 32 || !['void',...types].includes(symbol.result?.type)
				|| symbol.parameters.some(p => !types.includes(p.type))) throw new Error('Invalid native binding signature');
			names.add(symbol.id);
		}
		return { ...binding, manifest: file, directory: path.dirname(file), project: directory };
	});
}

export function compilerLibraries(fileName) {
	const libraries = installedLibraries(projectDirectory(fileName));
	const modules = {}, natives = [];
	for (const library of libraries) {
		const source = path.join(library.directory, 'index.d.ts');
		const suffix = library.module.slice(library.module.indexOf('/'));
		modules[`@silicts-libs${suffix}`] = source;
		modules[`@uvm-libs${suffix}`] = source;
		for (const symbol of library.exports) natives.push({ source, export: symbol.name, id: symbol.id,
			version: symbol.version, parameters: symbol.parameters.map(parameter => parameter.type), result: symbol.result.type, effect: 'native-library' });
	}
	return { modules, natives };
}
