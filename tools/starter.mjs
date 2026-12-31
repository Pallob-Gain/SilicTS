// SilicTS Touch Counter starter and offline editor setup.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { exists, jsonFile, libraryPaths } from '../compiler/library-store.mjs';
import { fileURLToPath } from 'node:url';
import { selectSdk } from '../compiler/sdk-selection.mjs';

const moduleRoot = fileURLToPath(new URL('../', import.meta.url));
const json = value => JSON.stringify(value, null, '\t') + '\n';
const portable = file => file.replaceAll(path.sep, '/');

async function directory(folder) {
	await fs.mkdir(folder, { recursive: true });
	if (!(await fs.lstat(folder)).isDirectory())
		throw new Error('Expected a directory, not a link: ' + folder);
}

// The shared files belong to the user after creation. Refuse links, and use
// exclusive creation even if two commands prepare the same project at once.
async function createConfig(file, value) {
	try {
		await fs.writeFile(file, json(value), { flag: 'wx' });
	} catch (error) {
		if (error.code !== 'EEXIST' || !(await fs.lstat(file)).isFile()) throw error;
	}
}

// Replace only generated files under .silicts. A rename never writes through
// a hard link. Avoid touching unchanged files watched by the language service.
async function refresh(file, content) {
	try {
		if (!(await fs.lstat(file)).isFile()) throw new Error('Expected a regular file: ' + file);
		if (await fs.readFile(file, 'utf8') === content) return;
	} catch (error) {
		if (error.code !== 'ENOENT') throw error;
	}
	const temp = file + '.' + randomUUID();
	await fs.writeFile(temp, content, { flag: 'wx' });
	try {
		await fs.rename(temp, file);
	} finally {
		await fs.rm(temp, { force: true });
	}
}

/** The same project-relative settings travel with a starter or a copied example. */
export function projectTsconfig(entries = []) {
	return {
		extends: './.silicts/tsconfig.json',
		compilerOptions: {
			strict: true, noImplicitOverride: true, noImplicitReturns: true, exactOptionalPropertyTypes: true,
			noEmit: true, allowJs: true, checkJs: true, target: 'ES2022', module: 'ESNext',
			moduleResolution: 'Bundler', moduleDetection: 'force', jsx: 'preserve', types: [], noLib: true,
		},
		include: ['src', 'config*.ts', ...entries.filter(file => !file.startsWith('src/'))],
	};
}

export async function prepareEditor(directoryPath, {
	engineRoot = moduleRoot, entries = [], tasks = true, checkout = false,
} = {}) {
	const root = path.resolve(directoryPath);
	const local = path.join(root, '.silicts');
	const vscode = path.join(root, '.vscode');
	const schema = await fs.readFile(path.join(engineRoot, 'docs/spec/silicts.schema.json'), 'utf8');
	const sdk = selectSdk('machine', path.join(engineRoot, 'sdk'));
	const widgets = path.join(sdk.root, 'widgets/index.d.ts');
	const modules = { ...sdk.sourceModules, '@silicts/widgets': widgets, '@uvm/widgets': widgets };
	const manifest = path.join(root, 'silicts.json');
	if (exists(manifest)) {
		for (const [id, spec] of Object.entries(jsonFile(manifest).dependencies ?? {})) {
			if (!spec || typeof spec !== 'object') continue;
			const { directory } = libraryPaths(root, id, spec.provider, spec.version);
			const file = path.join(directory, 'index.d.ts');
			modules['@silicts-libs/' + id] = modules['@uvm-libs/' + id] = file;
		}
	}
	const paths = Object.fromEntries(Object.entries(modules).map(([name, file]) => [name, [portable(file)]]));
	// Load the same ambient declarations as the compiler, without Node or DOM globals.
	const files = (await fs.readdir(sdk.root)).filter(file => file.endsWith('.d.ts')).sort();
	files.push('lib/silicts.d.ts', 'hardware/definitions.d.ts');
	await directory(root);
	await directory(local);
	if (tasks) await directory(vscode);
	await refresh(path.join(local, 'tsconfig.json'), json({
		compilerOptions: {
			paths,
			// The plugin is installed once in the source checkout, never in a standalone app.
			...(checkout && { plugins: [{ name: '@silicts/typescript-plugin' }] }),
		},
		files: files.map(file => portable(path.join(sdk.root, file))),
	}));
	await refresh(path.join(local, 'silicts.schema.json'), schema);
	const relativeEntries = entries.map(file => portable(path.relative(root, path.resolve(root, file))));
	await createConfig(path.join(root, 'tsconfig.json'), projectTsconfig(relativeEntries));
	if (!tasks) return;
	await createConfig(path.join(vscode, 'tasks.json'), {
		version: '2.0.0',
		tasks: ['check', 'sim'].map(command => ({
			label: 'SilicTS: ' + command, type: 'process', command: 'silicts', args: [command],
			options: { cwd: '${workspaceFolder}' }, problemMatcher: [],
			...(command === 'check' && { group: { kind: 'build', isDefault: true } }),
		})),
	});
}

export async function createStarter(directoryPath, {
	target = 'desktop', name = path.basename(path.resolve(directoryPath)),
	engineRoot = moduleRoot, template,
} = {}) {
	if (template === undefined) {
		const { BOARD_PROFILES } = await import('../hardware/catalog.mjs');
		const board = BOARD_PROFILES[target];
		template = board && (!board.defaultDisplay || !board.defaultTouch) ? 'hello' : 'touch-counter';
	}
	if (template !== 'touch-counter' && template !== 'hello')
		throw new Error('Unknown template. Use touch-counter or hello.');
	if (typeof name !== 'string' || !name.trim()) throw new Error('A SilicTS project requires a name.');
	if (typeof target !== 'string' || !target.trim()) throw new Error('Set a board target or use desktop.');
	const root = path.resolve(directoryPath);
	const source = path.join(engineRoot, 'templates', template, 'src');
	const license = await fs.readFile(path.join(engineRoot, 'LICENSE'));
	const main = await fs.readFile(path.join(source, 'main.ts'));
	const app = template === 'touch-counter' && await fs.readFile(path.join(source, 'app.tsx'));
	await directory(root);
	if ((await fs.readdir(root)).length) throw new Error('Choose a new or empty directory. Found files in ' + root);
	// Keep new applications self-documenting without pinning the cache size,
	// which follows the selected performance profile unless explicitly set.
	const schema = JSON.parse(await fs.readFile(path.join(engineRoot, 'docs/spec/silicts.schema.json'), 'utf8'));
	const build = Object.fromEntries(Object.entries(schema.$defs.build.properties)
		.filter(([, field]) => Object.hasOwn(field, 'default'))
		.map(([key, field]) => [key, field.default]));
	const manifest = path.join(root, 'silicts.json');
	await fs.mkdir(path.join(root, 'src'));
	await fs.mkdir(path.join(root, 'assets'));
	await fs.writeFile(path.join(root, 'assets/.gitkeep'), '', { flag: 'wx' });
	// Attribute the template without assigning a license to the user's application.
	await fs.writeFile(path.join(root, 'LICENSE-SilicTS.txt'), license, { flag: 'wx' });
	await fs.writeFile(path.join(root, 'src/main.ts'), main, { flag: 'wx' });
	if (app) await fs.writeFile(path.join(root, 'src/app.tsx'), app, { flag: 'wx' });
	await fs.writeFile(path.join(root, '.gitignore'), '/.silicts/\n/out/\n*.simulator.json\n', { flag: 'wx' });
	await fs.writeFile(manifest, json({
		$schema: './.silicts/silicts.schema.json', schemaVersion: 1, kind: 'app', name,
		entries: ['src/main.ts'], target, assets: 'embedded', warningsAsErrors: false, build, dependencies: {},
	}), { flag: 'wx' });
	await prepareEditor(root, { engineRoot });
	return manifest;
}
