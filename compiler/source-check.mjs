// SilicTS project source checks. Project license not selected.
import path from 'node:path';
import ts from 'typescript';
import { fileURLToPath } from 'node:url';
import { installExceptionTypeProjection } from './exception-types.mjs';
import { createBuiltinRegistry, rejectTrustedOverrides } from './builtins.mjs';
import { BindingRegistry } from './bindings.mjs';
import { validateSoundTypes } from './sound.mjs';
import { NATIVE_BINDINGS, RESOURCE_BINDINGS, STATIC_METHOD_BINDINGS, STATIC_CALLBACK_BINDINGS } from '../sdk/catalog.mjs';
const sdk = fileURLToPath(new URL('../sdk/', import.meta.url));
/** Type-check only; no lowering, package generation, runtime execution or board access. */
export function checkProject(configFile, { sdkOnly = false, virtualFiles = new Map() } = {}) {
	rejectTrustedOverrides(virtualFiles);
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
	const roots = sdkOnly ? parsed.fileNames.filter(name => path.relative(sdk, name).split(path.sep)[0] !== '..') : parsed.fileNames;
	const program = ts.createProgram([...roots, path.join(sdk, 'lib/silicts.d.ts')], options, host);
	const ordinary = ts.getPreEmitDiagnostics(program);
	if (ordinary.length) return ordinary;
	const checker = program.getTypeChecker();
	const registry = new BindingRegistry(program, checker, {
	natives: NATIVE_BINDINGS, resources: RESOURCE_BINDINGS,
	methods: STATIC_METHOD_BINDINGS, callbacks: STATIC_CALLBACK_BINDINGS,
	});
	const nativeSymbols = [...registry.natives.keys(), ...registry.resources.keys(),
	...registry.methods.keys(), ...registry.callbacks.keys(), ...registry.nativeMethods.keys()];
	const builtins = createBuiltinRegistry(program, { nativeSymbols, nativeTypes: registry.nativeTypes });
	return validateSoundTypes(program, {
	primitiveFile: path.join(sdk, 'primitives.d.ts'), trustedIntrinsics: builtins.intrinsics,
	});
}
export function formatSourceDiagnostic(diagnostic) {
	const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
	if (!diagnostic.file || diagnostic.start === undefined) return message;
	const { line, character } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
	return diagnostic.file.fileName + ':' + (line + 1) + ':' + (character + 1) + ': ' + message;
}
