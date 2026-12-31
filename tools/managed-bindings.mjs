// Produce portable library metadata without publishing a partial native install.
// Project license not selected.
import fs from 'node:fs';
import path from 'node:path';
import { addArduino, bindLibrary } from './libraries.mjs';
import { declarations, wrappers } from './bindgen.mjs';
import { prepareArduinoSources } from './arduino-sources.mjs';
import { nativeInputs, snapshotNative } from './native-snapshot.mjs';
import { digest, exists, inside, jsonFile, slash, treeFiles, validId, validVersion } from '../compiler/library-store.mjs';

export const nameOf = value => validId(value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''));
const json = value => JSON.stringify(value, null, '\t') + '\n';
const relative = (base, file) => slash(path.relative(base, file)) || '.';
const write = (dir, name, text) => fs.writeFileSync(path.join(dir, name), text, { flag: 'wx' });

export function checkSpec(id, spec, installing = false) {
	validId(id);
	const common = ['provider', 'version'];
	const fields = {
		local: ['header', 'sources', 'className', 'language', 'includeDirectories', 'defines', 'targets', 'abiVersion', 'syncCallbacks', 'platformNeeds'],
		arduino: ['name', 'recipe'], global: [],
	};
	if (!spec || !Object.hasOwn(fields, spec.provider) ||
		Object.keys(spec).some(key => !common.includes(key) && !fields[spec.provider].includes(key)))
		throw new Error('Expected a native library specification for ' + id);
	if (!installing || spec.version !== undefined) validVersion(spec.version);
	if (spec.provider === 'arduino' && (typeof spec.name !== 'string' || nameOf(spec.name) !== id))
		throw new Error('Arduino library name does not match ' + id);
	if (spec.provider === 'local') {
		if (typeof spec.header !== 'string' || !spec.header) throw new Error('Missing native header for ' + id);
		for (const field of ['sources', 'targets', 'defines', 'includeDirectories', 'syncCallbacks', 'platformNeeds']) {
			if (spec[field] !== undefined && (!Array.isArray(spec[field]) || spec[field].some(item => typeof item !== 'string')))
				throw new Error('Invalid native library option ' + field);
		}
	}
}

function recipeFor(root, id, spec) {
	const file = spec.recipe ? inside(root, spec.recipe) : path.resolve(import.meta.dirname, '../native/recipes', id + '.json');
	if (!spec.recipe && !exists(file)) return {};
	const recipe = jsonFile(file);
	if (recipe.format !== 'uvm-library-recipe-v1' || recipe.name !== spec.name || spec.version && recipe.version !== spec.version)
		throw new Error('Choose a matching recipe for ' + spec.name + ' ' + (spec.version ?? ''));
	validVersion(recipe.version);
	return { recipe, file };
}

// Keep an Arduino adapter independent of the original app or SDK installation.
async function arduino(root, source, id, spec, { offline, locked, clang }) {
	const { recipe, file } = recipeFor(root, id, spec);
	const installed = await prepareArduinoSources(source, spec.name, spec.version, recipe, { offline, locked });
	let recipeFile;
	if (recipe) {
		const dir = path.join(source, 'recipe');
		fs.mkdirSync(dir);
		if (recipe.adapterHeader) snapshotNative(path.dirname(file), dir, { header: recipe.adapterHeader });
		write(dir, 'recipe.json', json(recipe));
		recipeFile = 'recipe/recipe.json';
	}
	const version = validVersion(installed.primary.version);
	const manifest = await addArduino(source, spec.name, { version, recipe: recipeFile, installed, clang, describeOnly: true });
	const inputs = treeFiles(source);
	const pin = ({ name, version, sha256 }) => ({ name, version, sha256 });
	return { manifest, inputs, version, archives: { primary: pin(installed.primary), dependencies: installed.dependencies.map(pin) } };
}

// A managed wrapper uses a relative include. Firmware-specific callback adapters
// are regenerated from the resolved header when the selected image is linked.
export async function generateBinding(root, id, spec, stage, { global = false, offline, locked, clang } = {}) {
	checkSpec(id, spec, true);
	const directory = global ? stage : path.join(stage, 'bindings', id);
	const source = global ? path.join(stage, 'source') : spec.provider === 'arduino' ? path.join(stage, 'libraries', id) : root;
	fs.mkdirSync(directory, { recursive: true });
	if (source !== root) fs.mkdirSync(source, { recursive: true });
	let manifest, inputs, version, archives;
	if (spec.provider === 'arduino') {
		({ manifest, inputs, version, archives } = await arduino(root, source, id, spec, { offline, locked, clang }));
	} else {
		const options = global ? snapshotNative(root, source, spec) : spec;
		inputs = nativeInputs(source, options);
		version = validVersion(spec.version);
		manifest = await bindLibrary(source, { ...options, name: id, clang, describeOnly: true });
	}
	const local = value => relative(source, path.resolve(source, value));
	const binding = { ...manifest, packageVersion: version, header: local(manifest.header),
		sources: manifest.sources.map(local), includeDirectories: manifest.includeDirectories.map(local),
		inputHashes: Object.fromEntries(inputs.map(file => [file, digest(fs.readFileSync(inside(source, file)))])) };
	for (const name of [binding.header, ...binding.sources])
		if (!Object.hasOwn(binding.inputHashes, name)) throw new Error('Untracked native library input: ' + name);
	const from = global ? directory : path.join(root, '.silicts/bindings', id);
	const to = global ? source : spec.provider === 'arduino' ? path.join(root, '.silicts/libraries', id) : root;
	const header = relative(from, path.join(to, binding.header));
	const files = { 'index.d.ts': declarations(binding), 'wrapper.cpp': wrappers({ ...binding, header }).source };
	binding.generatedHashes = {};
	for (const [name, text] of Object.entries(files)) {
		write(directory, name, text);
		binding.generatedHashes[name] = digest(text);
	}
	const contents = json(binding);
	if (Buffer.byteLength(contents) > 1024 * 1024) throw new Error('Native binding metadata exceeds 1 MiB');
	write(directory, 'binding.json', contents);
	return { spec: { ...spec, version }, integrity: digest(contents), ...(archives && { archives }) };
}
