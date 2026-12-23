// SilicTS trusted standard-library identities. Project license not selected.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const sdkDirectory = fileURLToPath(new URL('../sdk/', import.meta.url));
export const standardLibraryFile = path.join(sdkDirectory, 'lib', 'silicts.d.ts');
const globalFiles = ['buffer.d.ts', 'primitives.d.ts', 'console.d.ts', 'timers.d.ts', 'core.d.ts', 'ui.d.ts', 'aliases.d.ts'];
const canonical = name => path.resolve(name).replaceAll('\\', '/').toLowerCase();

export function rejectTrustedOverrides(virtualFiles, sdk = sdkDirectory) {
	const roots = [canonical(sdkDirectory) + '/', canonical(sdk) + '/'];
	for (const name of virtualFiles.keys()) {
		const file = canonical(name);
		if (roots.some(root => file.startsWith(root)))
			throw new Error('Application virtual files cannot replace trusted SDK sources: ' + name);
	}
}

// Trust is attached to declarations in selected compiler-owned sources, never
// to a type's spelling or to the .d.ts suffix of an application dependency.
export function createBuiltinRegistry(program, { sdk = sdkDirectory, standardLibrary = path.join(sdk, 'lib/silicts.d.ts'), nativeSymbols = [], nativeTypes = [], numerics } = {}) {
	const checker = program.getTypeChecker();
	const resolve = symbol => symbol?.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
	const owned = new Set();
	const files = [standardLibrary, ...globalFiles.map(name => path.join(sdk, name))];
	for (const file of files) {
		const source = program.getSourceFile(file);
		if (!source) continue;
		// A custom CompilerHost must not manufacture a trusted source at this path.
		if (source.text !== fs.readFileSync(file, 'utf8'))
			throw new Error('Trusted declaration contents were replaced: ' + file);
		owned.add(source);
	}
	const standardSource = program.getSourceFile(standardLibrary);
	if (!standardSource || !owned.has(standardSource))
		throw new Error('The SilicTS standard library is missing from this compilation');
	const valid = symbol => {
		symbol = resolve(symbol);
		return !!symbol?.declarations?.length && symbol.declarations.every(node => owned.has(node.getSourceFile()));
	};
	const values = new Map(), types = new Map(), intrinsics = new Map();
	const requireOwned = symbol => {
		symbol = resolve(symbol);
		if (!symbol || valid(symbol)) return;
		const foreign = symbol.declarations?.find(node => !owned.has(node.getSourceFile()));
		if (!foreign) return;
		const source = foreign.getSourceFile(), pos = source.getLineAndCharacterOfPosition(foreign.getStart(source));
		throw new Error(source.fileName + ':' + (pos.line + 1) + ':' + (pos.character + 1) + ': Application declarations cannot augment trusted builtins; define a separate application type instead');
	};
	for (const source of owned) {
		for (const statement of source.statements) {
			if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) {
				const symbol = resolve(checker.getSymbolAtLocation(statement.name));
				if (valid(symbol)) types.set(statement.name.text, symbol);
			}
			const declarations = ts.isVariableStatement(statement) ? statement.declarationList.declarations :
				ts.isFunctionDeclaration(statement) && statement.name ? [statement] : [];
			for (const declaration of declarations) if (ts.isIdentifier(declaration.name)) {
				const symbol = resolve(checker.getSymbolAtLocation(declaration.name));
				if (valid(symbol)) values.set(declaration.name.text, symbol);
			}
		}
		const visit = node => {
			if (node.name) {
				const symbol = resolve(checker.getSymbolAtLocation(node.name));
				requireOwned(symbol);
				if (valid(symbol)) intrinsics.set(symbol, { kind: 'declaration' });
			}
			ts.forEachChild(node, visit);
		};
		visit(source);
	}
	const mark = (symbol, kind) => { if (symbol) intrinsics.set(symbol, { kind }); };
	const member = (name, property) => {
		const symbol = values.get(name);
		const result = symbol && checker.getTypeOfSymbolAtLocation(symbol, symbol.valueDeclaration ?? symbol.declarations[0]).getProperty(property);
		return valid(result) ? result : undefined;
	};
	// Native carriers require genuine compiler-owned representation identities.
	for (const name of ['ArrayBuffer', 'DataView', 'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'Buffer', 'PackedArray', 'Date', 'RegExp', 'Map', 'Set', 'ArrayIterator', 'MapIterator', 'SetIterator', 'StringIterator', 'Generator', 'AsyncGenerator', 'AggregateError']) {
		const symbol = types.get(name);
		if (symbol) intrinsics.set(symbol, { kind: 'native-type', representation: name });
	}
	for (const [name, representation] of [['ReadonlyMap', 'Map'], ['ReadonlySet', 'Set']]) {
		const symbol = types.get(name);
		if (symbol) intrinsics.set(symbol, { kind: 'native-type', representation });
	}
	mark(types.get('Promise'), 'promise');
	mark(types.get('PromiseLike'), 'promise');
	mark(values.get('Number'), 'number-conversion');
	if (numerics === 'machine') mark(values.get('f64'), 'number-conversion');
	mark(values.get('Array'), 'array-constructor');
	mark(member('Promise', 'resolve'), 'promise-resolve');
	mark(member('Object', 'create'), 'object-create');
	mark(member('Object', 'assign'), 'object-assign');
	mark(member('Object', 'setPrototypeOf'), 'prototype-mutation');
	for (const symbol of nativeSymbols) {
		const resolved = resolve(symbol);
		if (resolved) intrinsics.set(resolved, { kind: 'declaration' });
	}
	// BindingRegistry verifies that these identities belong to the selected
	// descriptors. Recheck the actual source text for custom CompilerHost callers;
	// spelling a matching handle name never establishes a native representation.
	const checkedNativeSources = new Set();
	for (const [symbol, kind] of nativeTypes) {
		const resolved = resolve(symbol);
		if (!resolved?.declarations?.length || typeof kind !== 'string' || !kind)
			throw new Error('A native type requires a verified declaration identity and representation');
		const source = resolved.declarations[0].getSourceFile();
		if (resolved.declarations.some(node => node.getSourceFile() !== source))
			throw new Error('Application declarations cannot augment trusted native types: ' + resolved.name);
		if (!checkedNativeSources.has(source)) {
			if (source.text !== fs.readFileSync(source.fileName, 'utf8'))
				throw new Error('Trusted native type contents were replaced: ' + source.fileName);
			checkedNativeSources.add(source);
		}
		intrinsics.set(resolved, { kind: 'native-type', representation: 'sdk:' + kind });
	}
	// Only canonical SDK exports can request native decoding or recursive JsonValue.
	for (const [relative, name, kind] of [
		['json/index.ts', 'decode', 'json-decode'],
		['json/types.ts', 'JsonValue', 'json-value'],
		['json/base64.ts', 'Base64', 'json-base64'],
	]) {
		const file = path.join(sdk, relative), source = program.getSourceFile(file);
		if (!source) continue;
		if (source.text !== fs.readFileSync(file, 'utf8')) throw new Error('Trusted SDK source contents were replaced: ' + file);
		const module = checker.getSymbolAtLocation(source);
		const symbol = resolve(module && checker.getExportsOfModule(module).find(value => value.name === name));
		if (!symbol?.declarations?.length || symbol.declarations.some(node => node.getSourceFile() !== source))
			throw new Error('Application declarations cannot replace JSON contracts');
		if (kind === 'json-base64') intrinsics.set(symbol, { kind: 'native-type', representation: 'Buffer', jsonBase64: true });
		else mark(symbol, kind);
	}
	// Only these verified classes implement the worker result transfer. A local
	// Thread or a method with the same name must keep its declared contract.
	const threadFile = path.join(sdk, 'thread/index.ts'), thread = program.getSourceFile(threadFile);
	if (thread) {
		if (thread.text !== fs.readFileSync(threadFile, 'utf8')) throw new Error('Trusted SDK source contents were replaced: ' + threadFile);
		for (const [owner, name, kind] of [['Thread', 'spawn', 'thread-spawn'], ['ThreadResult', 'join', 'thread-join']]) {
			const cls = thread.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === owner);
			const method = cls?.members.find(node => ts.isMethodDeclaration(node) && node.name.text === name);
			const symbol = method && checker.getSymbolAtLocation(method.name);
			if (!symbol || symbol.declarations?.length !== 1 || symbol.valueDeclaration !== method)
				throw new Error('Application declarations cannot augment trusted thread contracts');
			intrinsics.set(symbol, { kind, declaration: method });
		}
	}
	// SSR request snapshots preserve successful value types. Attach the compile-time
	// data restriction to verified declaration identities, including public wrappers.
	for (const [relative, name, memberName, argument] of [
		['ssr/native.d.ts', 'snapshot', undefined, 0],
		['ssr/index.ts', 'render', undefined, 1],
		['ssr/index.ts', 'renderFragment', undefined, 1],
		['http/index.ts', 'Response', 'render', 1],
		['http/index.ts', 'Request', 'json', 0],
	]) {
		const file = path.join(sdk, relative), source = program.getSourceFile(file);
		if (!source) continue;
		if (source.text !== fs.readFileSync(file, 'utf8')) throw new Error('Trusted SDK source contents were replaced: ' + file);
		const module = checker.getSymbolAtLocation(source);
		let symbol = resolve(module && checker.getExportsOfModule(module).find(value => value.name === name));
		if (memberName && symbol) symbol = checker.getDeclaredTypeOfSymbol(symbol).getProperty(memberName);
		if (!symbol) continue;
		if (!symbol.declarations?.length || symbol.declarations.some(node => node.getSourceFile() !== source)) throw new Error('Application declarations cannot augment trusted HTTP or SSR contracts');
		intrinsics.set(symbol, memberName === 'json'
			? { kind: 'http-json', declaration: symbol.valueDeclaration }
			: { kind: 'snapshot-props', argument });
	}
	return {
		standardSource, intrinsics,
		isStandardSource: source => source === standardSource,
		isOwnedSource: source => owned.has(source),
		isPrimitiveSymbol: symbol => !!symbol?.declarations?.length && symbol.declarations.every(node => node.getSourceFile() === program.getSourceFile(path.join(sdk, 'primitives.d.ts'))),
		isGlobal: (node, name) => {
			if (!ts.isIdentifier(node) || node.text !== name) return false;
			const symbol = resolve(checker.getSymbolAtLocation(node));
			if (name === 'undefined') return !!symbol && !symbol.declarations?.length;
			return !!symbol && symbol === values.get(name);
		},
		// Another checker of the same sources can merge its own symbol.
		isType: (type, name) => {
			const symbol = types.has(name) && resolve(type?.getSymbol());
			return !!symbol && (symbol === types.get(name) || symbol.declarations?.[0] === types.get(name).declarations[0]);
		},
		value: name => values.get(name),
		type: name => types.get(name),
	};
}
