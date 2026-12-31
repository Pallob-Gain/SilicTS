// SilicTS SDK reference generated from release inputs during VSIX packaging. MIT.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { BOARD_PROFILES } from '../hardware/catalog.mjs';
import { SDK_MODULES } from '../sdk/catalog.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const sdk = path.join(root, 'sdk');
const read = name => readFileSync(path.join(root, name), 'utf8').replaceAll('\r\n', '\n');

// Follow re-exports through the checker. Identically named exports such as
// open() must keep their public name (openSpi, openI2c) in the reference.
function describe(checker, entry, classes) {
	const symbol = entry.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(entry) : entry;
	const name = entry.name;
	const signatures = [];
	for (const node of symbol.declarations ?? []) {
		if (ts.isFunctionDeclaration(node)) {
			if (node.body && symbol.declarations.length > 1) continue;
			const sig = checker.getSignatureFromDeclaration(node);
			signatures.push('function ' + name + checker.signatureToString(sig, node, ts.TypeFormatFlags.NoTruncation));
		} else if (ts.isVariableDeclaration(node)) {
			const type = checker.getTypeAtLocation(node);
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
	const doc = ts.displayPartsToString(symbol.getDocumentationComment(checker));
	const tags = symbol.getJsDocTags(checker).map(tag => '@' + tag.name + ' ' + ts.displayPartsToString(tag.text));
	return { name, doc: [doc, ...tags].filter(Boolean).join('\n').replaceAll('\r\n', '\n'), signature: signatures.join('\n').replaceAll('\r\n', '\n') };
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
	const boards = {};
	for (const [id, profile] of Object.entries(BOARD_PROFILES)) {
		const { chip, name, pins, reservedPins, defaultDisplay: display, defaultTouch, defaultAudio, drives } = profile;
		boards[id] = { chip, name, pins, reservedPins, display: display && {
			driver: display.driver, width: display.width, height: display.height, rotation: display.rotation,
		}, touch: defaultTouch?.driver, audio: defaultAudio?.driver, drives: Object.keys(drives ?? {}) };
	}
	const numeric = read('docs/numeric-types.md').split('## Choosing a type\n')[1]?.split('\n## ')[0];
	if (!numeric) throw new Error('Missing numeric type guide.');
	return {
		version: JSON.parse(read('package.json')).version, boards, modules: modules(),
		numeric: numeric.trim().replace('[bounded BigInt](bigint-guide.md)', 'bounded BigInt'),
		examples: ['hello/src/main.ts', 'touch-counter/src/main.ts', 'touch-counter/src/app.tsx']
			.map(file => ({ file, code: read('templates/' + file).trim() })),
	};
}
