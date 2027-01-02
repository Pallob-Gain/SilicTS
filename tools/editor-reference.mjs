// SilicTS SDK reference generated from release inputs during VSIX packaging. MIT.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { firmwareCores } from '../hardware/cores.mjs';
import { chipForBoard, descriptionCatalog } from '../hardware/board-packages.mjs';
import { driverManifests } from '../hardware/drivers.mjs';
import insights from './vscode-extension/insights.cjs';
import { SDK_MODULES } from '../sdk/catalog.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const sdk = path.join(root, 'sdk');
const read = name => readFileSync(path.join(root, name), 'utf8').replaceAll('\r\n', '\n');

const comment = (symbol, checker) => ts.displayPartsToString(symbol.getDocumentationComment(checker)).replaceAll('\r\n', '\n');
const format = ts.TypeFormatFlags.NoTruncation;

// Capture JSX props (including inherited props), option fields and namespace
// methods as structured data, so an editor needn't parse printed signatures.
function membersOf(checker, node, namespace) {
	const type = checker.getNonNullableType(checker.getTypeAtLocation(node));
	const members = [];
	for (const field of checker.getPropertiesOfType(type)) {
		const decl = field.valueDeclaration ?? field.declarations?.[0];
		if (!decl || field.name.startsWith('__')) continue;
		const value = checker.getTypeOfSymbolAtLocation(field, node);
		const signature = value.getCallSignatures()[0];
		if (namespace && !signature) continue;
		const optional = !!(field.flags & ts.SymbolFlags.Optional);
		const text = ts.isPropertySignature(decl) && decl.type ? decl.type.getText().replaceAll('\r\n', '\n') : checker.typeToString(value, undefined, format);
		members.push({
			name: field.name,
			signature: field.name + (optional ? '?: ' : ': ') + (optional ? text.replace(/ \| undefined$/, '') : text),
			doc: comment(field, checker) || (signature ? comment(signature, checker) : ''),
		});
	}
	return members;
}

// Follow re-exports through the checker. Identically named exports such as
// open() must keep their public name (openSpi, openI2c) in the reference.
function describe(checker, entry, classes) {
	const symbol = entry.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(entry) : entry;
	const name = entry.name;
	const signatures = [];
	let fields, methods;
	for (const node of symbol.declarations ?? []) {
		if (ts.isFunctionDeclaration(node)) {
			if (node.body && symbol.declarations.length > 1) continue;
			const sig = checker.getSignatureFromDeclaration(node);
			const arg = node.parameters[0];
			if (arg && ['props', 'options'].includes(arg.name.getText()) && !fields) {
				fields = membersOf(checker, arg, false);
			}
			signatures.push('function ' + name + checker.signatureToString(sig, node, ts.TypeFormatFlags.NoTruncation));
		} else if (ts.isVariableDeclaration(node)) {
			const type = checker.getTypeAtLocation(node);
			if (node.initializer && ts.isObjectLiteralExpression(node.initializer)) methods = membersOf(checker, node, true);
			signatures.push('const ' + name + ': ' + checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation));
		} else if (ts.isClassDeclaration(node)) {
			const declaration = classes.get(node.getSourceFile().fileName)?.get(node.name.text);
			if (!declaration) throw new Error('Missing SDK class ' + name);
			const members = declaration.members.filter(m => !(ts.getCombinedModifierFlags(m) &
				(ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) && !(m.name && ts.isPrivateIdentifier(m.name)));
			const visible = ts.factory.updateClassDeclaration(declaration, undefined, name === node.name.text ?
				declaration.name : ts.factory.createIdentifier(name), declaration.typeParameters, declaration.heritageClauses, members);
			signatures.push(ts.createPrinter().printNode(ts.EmitHint.Unspecified, visible, declaration.getSourceFile()));
		} else if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isModuleDeclaration(node)) {
			const text = node.getText().replace(/^(export |declare )+/, '');
			signatures.push(text.replace(/^(type|interface|namespace) [\w$]+/, '$1 ' + name));
		}
	}
	if (!signatures.length) throw new Error('Missing SDK signature for ' + name);
	const doc = [comment(symbol, checker)], examples = [];
	for (const tag of symbol.getJsDocTags(checker)) {
		const text = ts.displayPartsToString(tag.text).replaceAll('\r\n', '\n');
		if (tag.name === 'example') examples.push(text);
		else doc.push('@' + tag.name + ' ' + text);
	}
	return {
		name, doc: doc.filter(Boolean).join('\n'), signature: signatures.join('\n').replaceAll('\r\n', '\n'),
		...(examples.length && { examples }), ...(fields?.length && { fields }), ...(methods?.length && { methods }),
	};
}

function modules() {
	const files = readdirSync(sdk).filter(file => file.endsWith('.d.ts'));
	const sources = [...files, 'hardware/definitions.d.ts', 'widgets/index.d.ts', 'lib/silicts.d.ts'].map(file => path.join(sdk, file));
	const program = ts.createProgram([...sources, ...new Set(Object.values(SDK_MODULES))], {
		module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
		target: ts.ScriptTarget.ES2022, strict: true, exactOptionalPropertyTypes: true, noLib: true, types: [],
		paths: Object.fromEntries(Object.entries(SDK_MODULES).map(([name, file]) => [name, [file]])),
		declaration: true, emitDeclarationOnly: true, stripInternal: true,
	});
	const checker = program.getTypeChecker();
	// Use TypeScript's own declaration emitter to omit method bodies and
	// infer return types. Keep JSDoc on methods and hide private members.
	const classes = new Map();
	program.emit(undefined, (file, text, _bom, _error, sources) => {
		const doc = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
		classes.set(sources[0].fileName, new Map(doc.statements.filter(ts.isClassDeclaration).map(d => [d.name.text, d])));
	});
	const symbols = new Map(checker.getAmbientModules().map(s => [JSON.parse(s.name), s]));
	for (const [name, file] of Object.entries(SDK_MODULES)) {
		if (!symbols.has(name)) symbols.set(name, checker.getSymbolAtLocation(program.getSourceFile(file)));
	}
	const entries = {};
	for (const [name, symbol] of [...symbols].sort(([a], [b]) => a.localeCompare(b, 'en'))) {
		if (!name.startsWith('@silicts/')) continue;
		if (!symbol) throw new Error('Missing SDK module ' + name);
		entries[name] = checker.getExportsOfModule(symbol).filter(s => !s.name.startsWith('__'))
			.map(s => describe(checker, s, classes)).sort((a, b) => a.name.localeCompare(b.name, 'en'));
	}
	return entries;
}

export function editorReference() {
	const boards = {}, chips = {};
	// Ignore board and driver overrides in the packager's working directory.
	const hardware = path.join(root, 'hardware');
	for (const [id, profile] of Object.entries(descriptionCatalog('boards', hardware))) {
		const { chip, name, pins, reservedPins, defaultDisplay: display, defaultTouch, defaultAudio, drives } = profile;
		const { cpuFrequenciesMHz, spiPorts, i2cPorts, uartPorts, i2sPorts, peripherals, pins: gpio } = chipForBoard(profile);
		chips[chip] = {
			name: firmwareCores.find(core => core.id === chip)?.name, cpuFrequenciesMHz,
			spiPorts, i2cPorts, uartPorts, i2sPorts, peripherals,
			capabilities: Object.fromEntries(gpio.map(p => [p.number, p.capabilities])),
		};
		boards[id] = { chip, name, pins, reservedPins, exposedPins: profile.exposedPins, display: display && {
			driver: display.driver, width: display.width, height: display.height, rotation: display.rotation,
		}, touch: defaultTouch?.driver, audio: defaultAudio?.driver, drives: Object.keys(drives ?? {}) };
	}
	const numeric = read('docs/numeric-types.md').split('## Choosing a type\n')[1]?.split('\n## ')[0];
	if (!numeric) throw new Error('Missing numeric type guide.');
	return {
		version: JSON.parse(read('package.json')).version, boards, chips, modules: modules(),
		displayDrivers: driverManifests('display', { project: hardware }).map(({ id, transport, geometry }) => ({ id, transport, geometry })),
		numeric: numeric.trim().replace('[bounded BigInt](bigint-guide.md)', 'bounded BigInt'),
		examples: ['hello/src/main.ts', 'touch-counter/src/main.ts', 'touch-counter/src/app.tsx']
			.map(file => ({ file, code: read('templates/' + file).trim() })),
	};
}

// Export the same SDK snapshot for static documentation and local tooling.
// Running the module directly never regenerates the extension or the SDK.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const dir = path.join(root, 'out', 'sdk-reference');
	const ref = editorReference();
	mkdirSync(dir, { recursive: true });
	writeFileSync(path.join(dir, 'sdk-reference.json'), JSON.stringify(ref, null, '\t') + '\n');
	const pages = [];
	for (const item of insights.choices(ref)) {
		if (item.description?.startsWith('@silicts/')) continue;
		const file = item.label.replace(/^@silicts\//, '').replace(/[^a-z0-9._-]/gi, '-') + '.md';
		const body = item.text();
		const heading = '## ' + item.label + '\n';
		writeFileSync(path.join(dir, file), body.startsWith(heading)
			? body.slice(1) + '\n' : '# ' + item.label + '\n\n' + body + '\n');
		pages.push('- [' + item.label + '](' + file + ')');
	}
	writeFileSync(path.join(dir, 'README.md'), '# SilicTS SDK ' + ref.version + '\n\n' + pages.join('\n') + '\n');
	console.log('Wrote the SDK reference to ' + dir);
}
