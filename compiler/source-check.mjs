// SilicTS project source checks. Project license not selected.
import path from 'node:path';
import ts from 'typescript';
import { filterBigIntDiagnostics } from './bigint-comparisons.mjs';
import { installMachineDeclarations } from './numeric-representation.mjs';
import { inSdkDirectory, selectSdk } from './sdk-selection.mjs';
import { installExceptionTypeProjection } from './exception-types.mjs';
import { scriptProgram, sourceErrors } from './script-numbers.mjs';
import { defaultExports } from './default-exports.mjs';
import { installListedArguments } from './listed-arguments.mjs';
import { createBuiltinRegistry, rejectTrustedOverrides } from './builtins.mjs';
import { BindingRegistry } from './bindings.mjs';
import { compilerLibraries, machineLibraryFiles } from './libraries.mjs';
import { loadBoard } from '../hardware/board-packages.mjs';
import { defaultFirmwareCore, resolveCore } from '../hardware/cores.mjs';
import { readNumericConfig } from './numeric-config.mjs';
import { validateSoundTypes, previewMachineTypes } from './sound.mjs';
/** Type-check only; no lowering, package generation, runtime execution or board access. */
export function checkProject(configFile, options = {}) {
	const isError = item => item.category === ts.DiagnosticCategory.Error;
	let results;
	const check = exactThreads => checkFiles(configFile, { ...options, exactThreads, onReport: (...items) => { results = items; } });
	let diagnostics = check(true);
	// A list can hold a thread with an i32 and one with an f64. Then both deliver an f64.
	if (results?.[1]?.exactThreads && diagnostics.some(isError)) {
		const first = results, others = check(false);
		if (others.some(isError)) results = first;
		else diagnostics = others;
	}
	if (results) options.onReport?.(...results);
	return diagnostics;
}

function checkFiles(configFile, { sdkOnly = false, virtualFiles = new Map(), numerics = 'machine', sdkDirectory,
	entryFile, target, pointer, softwareDouble, onReport, exactThreads, ...policy }) {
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
	const libraries = sdkOnly ? undefined : compilerLibraries(entryFile ?? file);
	if (libraries) virtualFiles = machineLibraryFiles(libraries.project, virtualFiles);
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
	installMachineDeclarations(host, sdk);
	installListedArguments(host);
	// A named entry is checked with its transitive imports and ambient
	// declarations only. Other project entries can select different targets.
	const roots = sdkOnly ? parsed.fileNames.filter(name => inSdkDirectory(sdk, name)) :
		entryFile ? [path.resolve(entryFile), ...parsed.fileNames.filter(name => ts.isDeclarationFileName(name))] : parsed.fileNames;
	// Projects that list only their entry still need the compiler-owned globals.
	const standard = [path.join(sdk, 'lib/silicts.d.ts'), path.join(sdk, 'primitives.d.ts')];
	const exported = defaultExports(ts.createProgram([...roots, ...standard], options, host), options, host);
	const program = scriptProgram(exported.program, options, exported.host);
	const raw = sourceErrors(program, exported.program, ts.getPreEmitDiagnostics(program));
	const ordinary = numerics === 'machine' ? filterBigIntDiagnostics(program, raw) : raw;
	if (ordinary.length && program.getSyntacticDiagnostics().length) return ordinary;
	const checker = program.getTypeChecker();
	const registry = new BindingRegistry(program, checker, catalog);
	const nativeSymbols = [...registry.natives.keys(), ...registry.resources.keys(),
	...registry.methods.keys(), ...registry.callbacks.keys(), ...registry.nativeMethods.keys()];
	const builtins = createBuiltinRegistry(program, { sdk, numerics, nativeSymbols, nativeTypes: registry.nativeTypes });
	const sound = { numerics, primitiveFile: path.join(sdk, 'primitives.d.ts'), trustedIntrinsics: builtins.intrinsics };
	const entry = entryFile ?? roots.find(name => !inSdkDirectory(sdk, name) && !program.getSourceFile(name)?.isDeclarationFile) ?? file;
	const report = machineReport(program, catalog, builtins, entry, {
		target, pointer, softwareDouble, exactThreads, projectRoot: path.dirname(file), ...policy });
	// Without a valid target or warning policy there is no machine report.
	// Running the second pass alone would add spurious numeric type errors.
	const diagnostics = ordinary.length || (report && !report.kinds) ? ordinary : validateSoundTypes(program, {
		...sound, nativeBindings: libraries?.natives, machineReport: report?.kinds ? report : undefined,
	});
	report?.release?.();
	onReport?.(program, report);
	return diagnostics.concat(report?.diagnostics ?? []);
}

export function machineDiagnostics(...args) {
	return machineReport(...args)?.diagnostics ?? [];
}
export function machineReport(program, catalog, builtins, entry, {
	projectRoot = path.dirname(ts.findConfigFile(path.dirname(entry), ts.sys.fileExists) ?? entry),
	target, pointer, softwareDouble, exactThreads, ...policy
} = {}) {
	if (catalog.numerics !== 'machine' || !builtins.type('int')) return;
	const settings = readNumericConfig(entry, projectRoot, policy);
	if (settings.diagnostics.length) return { diagnostics: settings.diagnostics };
	// A build has already resolved its board. Editor checks must do so for
	// each entry, including project-local boards and aliases.
	if (pointer == null || softwareDouble == null) {
		const board = target ?? settings.target;
		const project = settings.configFile ? path.dirname(settings.configFile) : projectRoot;
		try {
			const core = board == null ? defaultFirmwareCore : resolveCore(loadBoard(board, { project }).chip);
			pointer ??= core.numeric.pointerBits;
			softwareDouble ??= core.numeric.softwareDouble;
		} catch (error) {
			return { diagnostics: [{ code: 98027, category: ts.DiagnosticCategory.Error, source: 'SilicTS', messageText: error.message }] };
		}
	}
	const report = previewMachineTypes(program, {
		numerics: catalog.numerics, primitiveFile: path.join(catalog.root, 'primitives.d.ts'), builtins,
		pointer, exactThreads, softwareDouble,
		numericWarnings: settings.numericWarnings, warningsAsErrors: settings.warningsAsErrors,
	});
	// The second soundness pass must use the same width for pointer literals.
	report.pointer = pointer;
	return report;
}
export function formatSourceDiagnostic(diagnostic) {
	const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
	if (!diagnostic.file || diagnostic.start === undefined) return message;
	const { line, character } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
	return diagnostic.file.fileName + ':' + (line + 1) + ':' + (character + 1) + ': ' + message;
}
