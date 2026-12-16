// SilicTS project source checks. Project license not selected.
import path from 'node:path';
import ts from 'typescript';
import { installMachineDeclarations } from './numeric-representation.mjs';
import { inSdkDirectory, selectSdk } from './sdk-selection.mjs';
import { installExceptionTypeProjection } from './exception-types.mjs';
import { createBuiltinRegistry, rejectTrustedOverrides } from './builtins.mjs';
import { BindingRegistry } from './bindings.mjs';
import { installedLibraries, machineLibraryFiles, projectDirectory } from './libraries.mjs';
import { hostWordBits } from './native-signatures.mjs';
import { readNumericConfig } from './numeric-config.mjs';
import { validateSoundTypes, previewMachineTypes } from './sound.mjs';
/** Type-check only; no lowering, package generation, runtime execution or board access. */
export function checkProject(configFile, { sdkOnly = false, virtualFiles = new Map(), numerics, sdkDirectory,
	entryFile, target, pointer, softwareDouble, ...policy } = {}) {
	const catalog = selectSdk(numerics, sdkDirectory), sdk = catalog.root;
	rejectTrustedOverrides(virtualFiles, sdk);
	const file = path.resolve(configFile);
	const config = ts.readConfigFile(file, ts.sys.readFile);
	if (config.error) return [config.error];
	const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, path.dirname(file), { allowJs: true, checkJs: true }, file);
	if (parsed.errors.length) return parsed.errors;
	const options = { ...parsed.options, strict: true, noImplicitOverride: true,
		noImplicitReturns: true, exactOptionalPropertyTypes: true, noEmit: true,
		noLib: true, lib: undefined, skipLibCheck: false, skipDefaultLibCheck: false, types: [],
		noCheck: false, allowJs: true, checkJs: true };
	for (const option of ts.optionDeclarations) if (option.strictFlag) options[option.name] = true;
	if (catalog.generated) {
		const base = options.baseUrl ?? options.pathsBasePath ?? path.dirname(file);
		options.paths = Object.fromEntries(Object.entries(options.paths ?? {}).map(([key, paths]) =>
			[key, paths.map(entry => catalog.source(path.resolve(base, entry)))]));
		parsed.fileNames = parsed.fileNames.map(catalog.source);
	}
	if (catalog.generated && !sdkOnly) {
		const project = installedLibraries(projectDirectory(entryFile ?? file));
		virtualFiles = machineLibraryFiles(project, virtualFiles);
	}
	const host = ts.createCompilerHost(options);
	const originalRead = host.readFile.bind(host), originalExists = host.fileExists.bind(host);
	host.readFile = name => virtualFiles.get(path.resolve(name)) ?? originalRead(name);
	host.fileExists = name => virtualFiles.has(path.resolve(name)) || originalExists(name);
	// createCompilerHost.getSourceFile uses its captured reader; explicitly honor overlays.
	host.getSourceFile = (name, version) => {
		const source = host.readFile(name);
		if (source === undefined) return undefined;
		return ts.createSourceFile(name, source, version, true);
	};
	installExceptionTypeProjection(host);
	if (numerics === 'machine') installMachineDeclarations(host, sdk);
	const roots = sdkOnly ? parsed.fileNames.filter(name => inSdkDirectory(sdk, name)) : parsed.fileNames;
	// A project may list only its entry in files. In the generated SDK
	// the primitive declarations are compiler inputs even with no imports.
	const standard = [path.join(sdk, 'lib/silicts.d.ts')];
	if (catalog.generated) standard.push(path.join(sdk, 'primitives.d.ts'));
	const program = ts.createProgram([...roots, ...standard], options, host);
	const ordinary = ts.getPreEmitDiagnostics(program);
	if (ordinary.length && (!catalog.generated || program.getSyntacticDiagnostics().length)) return ordinary;
	const checker = program.getTypeChecker();
	const registry = new BindingRegistry(program, checker, catalog);
	const nativeSymbols = [...registry.natives.keys(), ...registry.resources.keys(),
	...registry.methods.keys(), ...registry.callbacks.keys(), ...registry.nativeMethods.keys()];
	const builtins = createBuiltinRegistry(program, { sdk, numerics, nativeSymbols, nativeTypes: registry.nativeTypes });
	const sound = { numerics, primitiveFile: path.join(sdk, 'primitives.d.ts'), trustedIntrinsics: builtins.intrinsics };
	// Only the generated N1 declarations have the compiler-owned int alias.
	// Keep all existing errors until lowering and verification also use the
	// new representation. In particular, this preview cannot authorize code.
	const diagnostics = ordinary.length ? ordinary : validateSoundTypes(program, sound);
	if (!catalog.generated || !builtins.type('int') || sdkOnly) return diagnostics;
	const entry = entryFile ?? roots.find(name => !inSdkDirectory(sdk, name) && !program.getSourceFile(name)?.isDeclarationFile);
	if (!entry) return diagnostics;
	return diagnostics.concat(machineDiagnostics(program, catalog, builtins, entry, {
		target, pointer, softwareDouble, projectRoot: path.dirname(file), ...policy }));
}

// Both development entry points use the same configuration and target.
// Public applications retain the current source and package rules.
export function machineDiagnostics(...args) {
	return machineReport(...args)?.diagnostics ?? [];
}
export function machineReport(program, catalog, builtins, entry, {
	projectRoot = path.dirname(entry), target, pointer, softwareDouble, ...policy
} = {}) {
	if (!catalog.generated || catalog.numerics !== 'machine' || !builtins.type('int')) return;
	const settings = readNumericConfig(entry, projectRoot, policy);
	if (settings.diagnostics.length) return { diagnostics: settings.diagnostics };
	const desktop = (target ?? settings.target) === 'desktop';
	return previewMachineTypes(program, {
		numerics: catalog.numerics, primitiveFile: path.join(catalog.root, 'primitives.d.ts'), builtins,
		pointer: pointer ?? (desktop ? hostWordBits() : 32), softwareDouble: softwareDouble ?? !desktop,
		numericWarnings: settings.numericWarnings, warningsAsErrors: settings.warningsAsErrors,
	});
}
export function formatSourceDiagnostic(diagnostic) {
	const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
	if (!diagnostic.file || diagnostic.start === undefined) return message;
	const { line, character } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
	return diagnostic.file.fileName + ':' + (line + 1) + ':' + (character + 1) + ': ' + message;
}
