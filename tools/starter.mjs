// SilicTS project starters and offline editor setup.
import { chipForBoard } from '../hardware/board-packages.mjs';
import { resolveCore } from '../hardware/cores.mjs';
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

/** Pin choices are computed once from the same board and chip definitions used by the compiler. */
export function starterPins(board) {
	const chip = chipForBoard(board);
	const uart = board.firmware?.consoleUart;
	const outputs = [], analog = [];
	const adcPins = chip.peripherals?.adcPins ?? [];
	const busy = new Set([uart?.tx, uart?.rx]), inputOnly = new Set();
	for (const [key, pin] of Object.entries(board.pins)) {
		if (/^(?:BATTERY_ADC|BAT_ADC_PIN|BAT_MEASURE|BUTTON|BUTTON_BUILTIN|BUILTIN_BUTTON|KEY_BUILTIN|SW\d+|VBAT|VBUS_SENSE|VBAT_SENSE)$/.test(key)) inputOnly.add(pin);
		if (/^(?:DISPLAY|TOUCH|AUDIO|SD)_/.test(key) || /^(?:PIN_DAC_MUTE|IMUSD)$/.test(key) ||
			/^(?:RGB_LED|RGB_BUILTIN|RGB_DATA|RGB_LED_PIN|PIN_RGB_LED|PIN_NEOPIXEL|NEOPIXEL_PIN|NEOPIXEL_DATA|PIXEL_BUILTIN)$/.test(key))
			busy.add(pin);
	}
	const transport = starterConsole(board);
	for (const { number, capabilities } of chip.pins) {
		if (!board.exposedPins.includes(number) || Object.hasOwn(board.reservedPins, number) || busy.has(number)) continue;
		if (capabilities.includes('output') && !inputOnly.has(number)) outputs.push(number);
		if (transport !== 'none' && capabilities.includes('adc') && adcPins.includes(number)) analog.push(number);
	}
	const led = ['STATUS_LED', 'LED_BUILTIN', 'BUILTIN_LED'].find(key => outputs.includes(board.pins[key]));
	return { outputs, analog, ...(led && { led: board.pins[led], ledAlias: led }) };
}

function starterConsole(board) {
	if (board.chip === 'desktop') return undefined;
	return resolveCore(board.chip).console.default ?? (board.firmware?.consoleUart ? 'uart' : 'none');
}

function pinSource(main, template, board, pin) {
	if (!board) throw new Error('Choose a supported board for the ' + template + ' starter.');
	const choices = starterPins(board);
	const blink = template === 'blink';
	const pins = blink ? choices.outputs : choices.analog;
	if (!pins.length) throw new Error(board.id + (blink ? ' has no available output pin.' : ' needs an available ADC input and console for Analog Read.'));
	const token = blink ? 'target.pins.STATUS_LED' : 'target.pins.GPIO1';
	if (!main.includes(token)) throw new Error('Invalid template pin for ' + template);
	if (pin === undefined && blink && choices.ledAlias)
		return main.replace(token, 'target.pins.' + choices.ledAlias);
	if (!/^(?:0|[1-9][0-9]?)$/.test(String(pin)) || !pins.includes(Number(pin))) {
		const purpose = blink ? 'an LED output' : 'an ADC input';
		throw new Error('Select ' + purpose + ' for ' + board.id + ' with --pin <GPIO>. Available GPIOs: ' + pins.join(', '));
	}
	if (board.pins['GPIO' + pin] === Number(pin)) return main.replace(token, 'target.pins.GPIO' + pin);
	return main.replace(/^import \{ target \} from '@silicts\/target';\r?\n/m, '').replace(token, String(pin));
}

export async function createStarter(directoryPath, {
	target = 'desktop', name = path.basename(path.resolve(directoryPath)),
	engineRoot = moduleRoot, template, pin,
} = {}) {
	const { BOARD_PROFILES } = await import('../hardware/catalog.mjs');
	const board = BOARD_PROFILES[target];
	template ??= board && (!board.defaultDisplay || !board.defaultTouch) ? 'hello' : 'touch-counter';
	const usesPin = template === 'blink' || template === 'analog-read';
	if (!usesPin && template !== 'touch-counter' && template !== 'hello')
		throw new Error('Unknown template. Use touch-counter, hello, blink or analog-read.');
	if (!usesPin && pin !== undefined) throw new Error('--pin requires the blink or analog-read template.');
	if (typeof name !== 'string' || !name.trim()) throw new Error('A SilicTS project requires a name.');
	if (typeof target !== 'string' || !target.trim()) throw new Error('Set a board target or use desktop.');
	const root = path.resolve(directoryPath);
	const source = path.join(engineRoot, 'templates', template, 'src');
	const license = await fs.readFile(path.join(engineRoot, 'LICENSE'));
	const code = await fs.readFile(path.join(source, 'main.ts'), 'utf8');
	const main = usesPin ? pinSource(code, template, board, pin) : code;
	const app = template === 'touch-counter' && await fs.readFile(path.join(source, 'app.tsx'));
	await directory(root);
	if ((await fs.readdir(root)).length) throw new Error('Choose a new or empty directory. Found files in ' + root);
	// Keep new applications self-documenting without pinning the cache size,
	// which follows the selected performance profile unless explicitly set.
	const schema = JSON.parse(await fs.readFile(path.join(engineRoot, 'docs/spec/silicts.schema.json'), 'utf8'));
	const build = Object.fromEntries(Object.entries(schema.$defs.build.properties)
		.filter(([, field]) => Object.hasOwn(field, 'default'))
		.map(([key, field]) => [key, field.default]));
	if (board && board.chip !== 'desktop') build.console = starterConsole(board);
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
