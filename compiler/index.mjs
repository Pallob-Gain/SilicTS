import { scriptProgram, sourceErrors } from './script-numbers.mjs';
import { defaultExports } from './default-exports.mjs';
import { installListedArguments } from './listed-arguments.mjs';
import { constantKeys } from './constant-keys.mjs';
import { installExceptionTypeProjection, projectedCatchBinding, isProjectedCatchStatement } from './exception-types.mjs';
import { GeneratorLanguage } from './generators.mjs';
// uVM prototype compiler. A project license has not yet been selected.

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { filterBigIntDiagnostics } from './bigint-comparisons.mjs';
import { OP, encodePackage } from './bytecode.mjs';
import { callOp, writes } from './opcodes.mjs';
import { REP } from './types.mjs';
import { machineFieldKind } from './records.mjs';
import { callWithCallback } from './private-callbacks.mjs';
import { callbackTargets, delayArguments, refuseTargets, shareCaptures } from './callback-targets.mjs';
import { compileAgain } from './direct-calls.mjs';
import { captureValues } from './captures.mjs';
import { dropIdleHandlers } from './idle-handlers.mjs';
import { inlineCalls } from './method-inlining.mjs';
import { registerRecords } from './register-records.mjs';
import { reads, rename } from './operands.mjs';
import { allocateRegisters, MAX_VIRTUAL_REGISTERS } from './registers.mjs';
import { followTable, pruneLoweredProgram } from './reachability.mjs';
import { directProperties } from './direct-properties.mjs';
import { helperKey } from './module-owners.mjs';
import { Crowding, cleanupKey } from './crowded-records.mjs';
import { inlineGuardedReference } from './guarded-references.mjs';
import { inlineLiteralLength } from './literal-length.mjs';
import { bindTemporary, inlineTemporary } from './temporary-records.mjs';
import { PrimitiveLanguage, isPrimitiveConstant } from './primitives.mjs';
import { constantText, moduleConstants, moduleTables, moduleReference, readsModuleLiteral, inertModuleValues } from './module-literals.mjs';
import { SourceGraph, canonicalSdkModule } from './modules.mjs';
import { AsyncLanguage } from './async.mjs';
import { BufferLanguage } from './buffers.mjs';
import { LibraryLanguage, VALUE, unwrapValue } from './library.mjs';
import { lowerChain, optionalIndex, PresentSteps } from './optional-chains.mjs';
import { optionalRead } from './optional-types.mjs';
import { findMissingReads } from './missing-reads.mjs';
import { ClassLanguage } from './classes.mjs';
import { CollectionLanguage } from './collections.mjs';
import { ControlFlowLanguage } from './control-flow.mjs';
import { holds, isFloat } from './numeric-rules.mjs';
import { EnumLanguage } from './enums.mjs';
import { StaticConstants } from './static-constants.mjs';
import { TypedConstants } from './typed-constants.mjs';
import { SourceMapCollector } from './source-map.mjs';
import { ComponentTemplates, StateGroup } from './components.mjs';
import { nativeWidget, attachCanvasReferences } from './widgets.mjs';
import { capturedWidgetEvent } from './ui-events.mjs';
import { isStaticScalarExpression, evaluateStaticScalar } from './static-values.mjs';
import { isHtmlSource, lowerHtmlSource } from './ssr.mjs';
import { publicResources } from './resources.mjs';
import { BindingRegistry } from './bindings.mjs';
import { CallbackContracts } from './callback-contracts.mjs';
import { Captures } from './captured-variables.mjs';
import { ImageAssets, assetMode } from './assets.mjs';
import { FontAssets, fontSourceBrand } from './fonts.mjs';
import { compilerLibraries, machineLibraryFiles } from './libraries.mjs';
import { resolveCore } from '../hardware/cores.mjs';
import { DYNAMIC_STYLE, STYLE_CHOICES, encodeStyle, resolveColor, styleBindingCode, styleCode, styleSelectsBold } from './widget-records.mjs';
import { resolveTarget, validateHardwareConfig, createBoardPolicy } from '../hardware/catalog.mjs';
import { selectSdk } from './sdk-selection.mjs';
import { StaticOptions } from './static-options.mjs';
import { installMachineDeclarations, numericRepresentation } from './numeric-representation.mjs';
import { analyzeTypeFlow } from './typeflow.mjs';
import { promiseWarnings } from './promise-warnings.mjs';
import { referenceCycleWarnings } from './reference-cycles.mjs';
import { createBuiltinRegistry, rejectTrustedOverrides } from './builtins.mjs';
import { machineReport } from './source-check.mjs';
import { NumericAdapters } from './numeric-adapters.mjs';
import { NumericEmission } from './numeric-emission.mjs';
import { openKey } from './length-keys.mjs';
import { fixedStorage } from './numeric-bytecode.mjs';
import { MACHINE_PACKAGE_VERSION } from './numeric-bytecode.mjs';
import { validateSoundTypes } from './sound.mjs';
import { awaitedOperand } from './sound-types.mjs';
import { checksItself, markField, markVariable } from './present-values.mjs';

// Control never continues after these operations.
const ENDS = new Set([OP.RETURN, OP.THROW, OP.JUMP, OP.PANIC]);
const widgetKinds = { View: 0, Text: 1, Button: 2, Image: 3, Progress: 4, Slider: 5 };
const styleKeys = new Set(['flex', 'flexDirection', 'alignItems', 'justifyContent',
	'backgroundColor', 'color', 'fontSize', 'padding', 'gap', 'width', 'height',
	'borderRadius', 'borderWidth', 'borderColor', 'fontWeight', 'fontFamily', 'textAlign']);
const richStyleKeys = new Set(['borderRadius', 'borderWidth', 'borderColor', 'fontWeight', 'textAlign']);

export function compileFile(fileName, options = {}) {
	return compileSource(fs.readFileSync(fileName, 'utf8'), { ...options, fileName });
}

export function compileSource(source, options = {}) {
	if (assetMode(options.assets) === 'external') throw new Error('External assets require compileSourceArtifact or compileFileArtifact so the sidecars are retained');
	return compileSourceArtifact(source, options).binary;
}

export function compileFileArtifact(fileName, options = {}) {
	return compileSourceArtifact(fs.readFileSync(fileName, 'utf8'), { ...options, fileName });
}

function throwSourceDiagnostics(diagnostics, exactThreads) {
	const error = new Error(diagnostics.map(diagnostic => {
		const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
		if (!diagnostic.file || diagnostic.start === undefined) return message;
		const { line, character } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
		return diagnostic.file.fileName + ':' + (line + 1) + ':' + (character + 1) + ': ' + message;
	}).join('\n'));
	throw Object.assign(error, { isSource: true, exactThreads, diagnostics });
}

export function compileSourceArtifact(source, options) {
	// record[Mode.Heat] is compiled like record.heat. If that has an error, the
	// program and its message stay as they are written.
	const keys = { hasNames: false };
	try { return compileAttempts(source, options, keys); }
	catch (error) {
		if (!keys.hasNames) throw error;
		return compileAttempts(source, options);
	}
}

function compileAttempts(source, options, constantNames) {
	// A record in registers and captures passed as leading arguments need more
	// registers. When a function no longer fits its frame, compile again
	// without some of them.
	let crowding = new Crowding(), closedCalls = new Set(), followClasses = true;
	// A list can hold a thread with an i32 and one with an f64. Then both deliver an f64.
	let mixedThreads;
	const first = { copyCleanups: true, dropHandlers: true, expandCalls: options?.expandCalls ?? true, fieldRegisters: options?.fieldRegisters ?? true };
	for (let { copyCleanups, dropHandlers, expandCalls, fieldRegisters } = first;;) {
		const { size } = closedCalls;
		try { return compileProgram(source, { ...options, constantNames, copyCleanups, dropHandlers, expandCalls, fieldRegisters, followClasses, exactThreads: !mixedThreads }, crowding.refused, closedCalls); }
		catch (error) {
			if (mixedThreads && error.isSource) throw mixedThreads;
			if (error.exactThreads) { mixedThreads = error; continue; }
			// Each of these attempts closes at least one more call, so they end.
			if (error.closedCalls && closedCalls.size > size) continue;
			if (error.copiedCleanups && copyCleanups) copyCleanups = false;
			else if (error.fieldRegisters && fieldRegisters) fieldRegisters = false;
			else if (error.droppedHandlers && dropHandlers) dropHandlers = false;
			else if (error.expandedCalls && expandCalls) expandCalls = false;
			else if (!crowding.retry(error)) {
				if (!error.followedClasses) throw crowding.error ?? error;
				// A call for each class of a receiver needs more code than one
				// general call. Start again without these classes.
				followClasses = false;
				({ copyCleanups, dropHandlers, expandCalls, fieldRegisters } = first);
				crowding = new Crowding();
				closedCalls = new Set();
			}
		}
	}
}

function compileProgram(source, { fileName = 'app.tsx', files = {}, target, assets = 'embedded', publicDir, prune = true, packageVersion = MACHINE_PACKAGE_VERSION, numerics = 'machine', sdkDirectory: directory,
	libraryRoot, projectRoot, numericWarnings, warningsAsErrors, copyCleanups, dropHandlers = true, expandCalls = true, exactThreads = true, callbackHints = true, fieldRegisters = true, followClasses = true, keepCopies = false, constantNames } = {}, closedHelpers, closedCalls = new Set()) {
	if (packageVersion !== MACHINE_PACKAGE_VERSION)
		throw new Error(`Package version must be ${MACHINE_PACKAGE_VERSION}. Rebuild from source with the current compiler.`);
	assets = assetMode(assets);
	fileName = path.resolve(fileName);
	const libraries = compilerLibraries(fileName, libraryRoot);
	const catalog = selectSdk(numerics, directory), sdkDirectory = catalog.root;
	if (catalog.generated) {
		for (const binding of libraries.natives) binding.source = catalog.source(binding.source);
	}
	// Resolve widget types lazily. Their Canvas import must not pull in the
	// Canvas implementation for programs without a GUI.
	const widgets = path.join(sdkDirectory, 'widgets/index.d.ts');
	const sourceModules = { ...catalog.sourceModules, ...libraries.modules };
	let virtualFiles = new Map(Object.entries(files).map(([name, text]) => [path.resolve(path.dirname(fileName), name), text]));
	virtualFiles.set(fileName, source);
	rejectTrustedOverrides(virtualFiles, sdkDirectory);
	const nativeProjections = new Map();
	virtualFiles = machineLibraryFiles(libraries.project, virtualFiles, nativeProjections);
	const options = { strict: true, noImplicitOverride: true, noImplicitReturns: true, exactOptionalPropertyTypes: true,
		noEmit: true, allowJs: true, checkJs: true, maxNodeModuleJsDepth: 32, target: ts.ScriptTarget.ES2022,
		module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
		moduleDetection: ts.ModuleDetectionKind.Force,
		jsx: ts.JsxEmit.Preserve, types: [], noLib: true, skipLibCheck: false,
		paths: Object.fromEntries(Object.entries({ ...sourceModules, '@silicts/widgets': widgets, '@uvm/widgets': widgets }).map(([name, file]) => [name, [file]])) };
	// Number rules read the parents of the nodes of a script.
	const host = ts.createCompilerHost(options, true);
	const originalGetSourceFile = host.getSourceFile.bind(host);
	const originalReadFile = host.readFile.bind(host);
	const originalFileExists = host.fileExists.bind(host);
	const originalDirectoryExists = host.directoryExists?.bind(host);
	const virtualDirectories = new Set();
	for (const name of virtualFiles.keys()) {
		let directory = path.dirname(name);
		while (!virtualDirectories.has(directory)) { virtualDirectories.add(directory); const parent = path.dirname(directory); if (parent === directory) break; directory = parent; }
	}
	const readSource = name => virtualFiles.get(path.resolve(name)) ?? originalReadFile(name);
	const lowered = new Map();
	host.readFile = name => {
		const text = readSource(name);
		if (text === undefined || !/\.[jt]sx$/i.test(name) || !isHtmlSource(text)) return text;
		if (!lowered.has(name)) lowered.set(name, lowerHtmlSource(text, name, readSource));
		return lowered.get(name);
	};
	host.fileExists = name => virtualFiles.has(path.resolve(name)) || originalFileExists(name);
	host.directoryExists = name => virtualDirectories.has(path.resolve(name)) || !!originalDirectoryExists?.(name);
	host.getSourceFile = (name, languageVersion, onError, shouldCreateNewSourceFile) =>
		virtualFiles.has(path.resolve(name)) || /\.[jt]sx$/i.test(name)
			? ts.createSourceFile(name, host.readFile(name) ?? '', languageVersion, true,
				name.toLowerCase().endsWith('.tsx') ? ts.ScriptKind.TSX : /\.jsx$/i.test(name) ? ts.ScriptKind.JSX : /\.(m?js)$/i.test(name) ? ts.ScriptKind.JS : ts.ScriptKind.TS)
			: originalGetSourceFile(name, languageVersion, onError, shouldCreateNewSourceFile);
	installExceptionTypeProjection(host);
	installMachineDeclarations(host, sdkDirectory);
	installListedArguments(host);
	// The machine SDK imports implementation files from native declaration
	// modules. Root the globals and resolve each dependency through its import.
	const sdkFiles = ts.sys.readDirectory(sdkDirectory, ['.d.ts']).filter(file =>
		path.dirname(path.resolve(file)) === sdkDirectory ||
		['lib/silicts.d.ts', 'hardware/definitions.d.ts'].includes(path.relative(sdkDirectory, file).replaceAll('\\', '/')));
	let exported = defaultExports(ts.createProgram([fileName, ...sdkFiles], options, host), options, host);
	const named = constantNames && constantKeys(exported.program, options, exported.host);
	if (named) {
		constantNames.hasNames = true;
		exported = named;
	}
	const program = scriptProgram(exported.program, options, exported.host);
	const diagnostics = filterBigIntDiagnostics(program, sourceErrors(program, exported.program, ts.getPreEmitDiagnostics(program)));
	// Include machine diagnostics alongside TypeScript semantic errors.
	if (diagnostics.length && program.getSyntacticDiagnostics().length)
		throwSourceDiagnostics(diagnostics);
	const sourceFile = program.getSourceFile(fileName);
	const legacy = !isHtmlSource(source) && fileName.toLowerCase().endsWith('.tsx') && sourceFile.statements.some(statement =>
		ts.isFunctionDeclaration(statement) && statement.name?.text === 'App' && statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword));
	if (legacy) throw new Error(`${fileName}: an entry that exports App is a component module; compile its main.ts bootstrap, which calls render(App, { display }). Direct App.tsx packages (UVM1) are no longer produced`);
	const compiler = new BootstrapCompiler(sourceFile, program.getTypeChecker(), program, target, assets, {
		...catalog, sourceModules, nativeProjections, natives: [...catalog.natives, ...libraries.natives],
	});
	// Runtime representations are proved from source and exact binding identities.
	// Stage P reachability facts alone never authorize removing a native guard.
	const nativeSymbols = [...compiler.sdk.natives.keys(), ...compiler.sdk.resources.keys(),
		...compiler.sdk.methods.keys(), ...compiler.sdk.callbacks.keys(), ...compiler.sdk.nativeMethods.keys()];
	compiler.builtins = createBuiltinRegistry(program, { sdk: sdkDirectory, numerics, nativeSymbols, nativeTypes: compiler.sdk.nativeTypes });
	const { pointerBits: pointer, softwareDouble } = compiler.core.numeric;
	const report = machineReport(program, catalog, compiler.builtins, fileName, {
		projectRoot, pointer, softwareDouble, exactThreads,
		...(numericWarnings !== undefined ? { numericWarnings } : {}),
		...(warningsAsErrors !== undefined ? { warningsAsErrors } : {}),
	});
	const numeric = report?.diagnostics ?? [];
	if (!report?.kinds) {
		if (numeric.length) throwSourceDiagnostics([...diagnostics, ...numeric]);
		throw new Error('UVM40 requires the SilicTS numeric declarations');
	}
	const soundDiagnostics = diagnostics.length ? diagnostics : validateSoundTypes(program, {
		numerics, nativeBindings: libraries.natives, machineReport: report, guards: compiler.presentSteps.guards, facts: compiler.sourceFacts,
		primitiveFile: path.join(sdkDirectory, 'primitives.d.ts'), trustedIntrinsics: compiler.builtins.intrinsics,
	});
	report.release?.();
	for (const diagnostic of numeric)
		if (diagnostic.category === ts.DiagnosticCategory.Error) soundDiagnostics.push(diagnostic);
	if (soundDiagnostics.length) throwSourceDiagnostics(soundDiagnostics, !diagnostics.length && exactThreads && report.exactThreads);
	compiler.machine = new NumericEmission(report, pointer);
	if (report.adapters.size) compiler.numericAdapters = new NumericAdapters(compiler, report.adapters);
	compiler.sourceMap = new SourceMapCollector(lowered.keys());
	compiler.prune = prune !== false;
	compiler.packageVersion = packageVersion;
	compiler.closedHelpers = closedHelpers;
	compiler.closedCalls = closedCalls;
	compiler.copyCleanups = copyCleanups;
	compiler.followClasses = followClasses;
	compiler.dropHandlers = dropHandlers;
	compiler.expandCalls = expandCalls;
	// The ownership audit needs the copies that the compiler normally removes.
	compiler.keepCopies = keepCopies;
	compiler.callbackHints = callbackHints;
	compiler.fieldRegisters = fieldRegisters;
	compiler.resources = publicResources(publicDir, assets);
	const binary = compiler.compile();
	const warnings = [...referenceCycleWarnings(compiler, sdkDirectory), ...promiseWarnings(compiler, sdkDirectory)];
	for (const d of numeric) {
		const pos = d.file.getLineAndCharacterOfPosition(d.start);
		warnings.push({ code: d.code, file: d.file.fileName, line: pos.line + 1, column: pos.character + 1,
			message: ts.flattenDiagnosticMessageText(d.messageText, '\n') });
	}
	return { binary, warnings, assets: assets === 'external' ? [...(compiler.assets ?? []), ...compiler.resources, ...(compiler.fonts?.faces ?? [])] : [], sourceMap:compiler.sourceMap.finish(compiler,binary), typeFlow: compiler.typeFlow };
}

class Compiler {
	constants = [];
	constantIds = new Map();
	states = [];
	stateIds = new Map();
	stateSymbols = new Map();
	/** What the source check found out about the program. */
	sourceFacts = {};
	functions = [];
	widgets = [];
	bindings = [];
	events = [];
	handlers = [];
	imageRefs = [];
	propertyBindings = [];
	nativeWidgets = [];
	progress = [];
	dataCallbacks = [];
	callables = [];
	nativeImports = [];
	hardwareRequirements = new Set();
	apiSymbols = new Map();
	presentSteps = new PresentSteps();
	constructor(sourceFile, checker, program, { root: sdkDirectory, numerics }) {
		this.sourceFile = sourceFile; this.checker = this.presentSteps.overlay(checker); this.program = program;
		this.numerics = numerics;
		this.builtins = createBuiltinRegistry(program, { sdk: sdkDirectory, numerics });
		this.primitiveLanguage = new PrimitiveLanguage(this);
		this.controlFlowLanguage = new ControlFlowLanguage(this);
		const consoleSource = program.getSourceFile(path.join(sdkDirectory, 'console.d.ts'));
		const consoleDeclaration = consoleSource?.statements.filter(ts.isVariableStatement)
			.flatMap(statement => [...statement.declarationList.declarations])
			.find(declaration => ts.isIdentifier(declaration.name) && declaration.name.text === 'console');
		if (consoleDeclaration) {
			this.consoleSymbol = checker.getSymbolAtLocation(consoleDeclaration.name);
			this.consoleLogSymbol = checker.getTypeOfSymbolAtLocation(this.consoleSymbol, consoleDeclaration).getProperty('log');
			this.consoleErrorSymbol = checker.getTypeOfSymbolAtLocation(this.consoleSymbol, consoleDeclaration).getProperty('error');
		}
		const builtins = this.builtins.standardSource;
		const errorDeclaration = builtins?.statements.filter(ts.isVariableStatement)
			.flatMap(statement => [...statement.declarationList.declarations])
			.find(declaration => ts.isIdentifier(declaration.name) && declaration.name.text === 'Error');
		const errorInterface = builtins?.statements.find(statement => ts.isInterfaceDeclaration(statement) && statement.name.text === 'Error');
		this.errorConstructorSymbol = errorDeclaration && checker.getSymbolAtLocation(errorDeclaration.name);
		this.errorTypeSymbol = errorInterface && checker.getSymbolAtLocation(errorInterface.name);
		const hardwareSource = program.getSourceFile(path.join(sdkDirectory, 'hardware', 'types.ts'));
		const bufferInterface = hardwareSource?.statements.find(statement => ts.isInterfaceDeclaration(statement) && statement.name.text === 'SerialBuffer');
		this.serialBufferTypeSymbol = bufferInterface && checker.getSymbolAtLocation(bufferInterface.name);
	}
	fail(node, message) {
		const sourceFile = node.getSourceFile();
		const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
		throw Object.assign(new Error(`${sourceFile.fileName}:${line + 1}:${character + 1}: ${message}`), {
			diagnostics: [{ file: sourceFile, start: node.getStart(sourceFile), length: node.getWidth(sourceFile),
				code: 98030, category: ts.DiagnosticCategory.Error, messageText: message }],
		});
	}
	/** A limit is reached. The copies of `finally` blocks or the expanded calls can be the reason. */
	full(node, message) {
		try { this.fail(node, message); }
		catch (error) { throw Object.assign(error, { copiedCleanups: this.copiedCleanups, expandedCalls: this.expandedCalls, followedClasses: !!this.followedClasses?.size }); }
	}
	api(node) { return this.apiSymbols.get(this.checker.getSymbolAtLocation(node)); }
	checkBindingCount(node) {
		if (this.bindings.length + this.propertyBindings.length > 4096) this.fail(node, 'At most 4096 text and property bindings are supported');
	}
	constantPropertyBinding(node, widget, property, value) {
		const fn = new FunctionCompiler(this, `value_${widget}`, true);
		fn.emit(OP.RETURN, fn.loadConstant(value, node)); fn.finish(false);
		this.propertyBindings.push({ widget, property, fn: fn.id });
		this.checkBindingCount(node);
	}
	propertyBinding(node, widget, property, type = property === 0 ? 'boolean' : 'number') {
		const fn = new FunctionCompiler(this, `${property === 0 ? 'visible' : 'value'}_${widget}`, true);
		let result;
		if (type === 'chart') {
			let peak = 0;
			const array = (value, depth) => {
				value = unwrap(value);
				// Chart series (1..8) and Canvas command lists (1..64) share this
				// lowering; exact per-kind shapes are enforced by the widget
				// definition's dataCheck and runtime value validation.
				if (!ts.isArrayLiteralExpression(value) || value.elements.length < 1 || value.elements.length > (depth === 0 ? 64 : 256))
					this.fail(value, 'Chart data requires 1..64 literal arrays of 1..256 pure numeric expressions');
				const register = fn.callValues(OP.VALUE_OP, VALUE.ARRAY, [], value);
				for (const element of value.elements) {
					if (ts.isSpreadElement(element) || ts.isOmittedExpression(element)) this.fail(element, 'Chart data does not support spreads or holes');
					if (depth === 1) fn.assertType(element, 'number');
					// Registers used to build and push one element are dead once it
					// is appended; recycling them keeps large bounded command lists
					// inside the 256-register frame limit. The frame still reserves
					// the high-water mark so every emitted index stays in range.
					const checkpoint = fn.registers;
					const child = depth === 0 ? array(element, 1) : fn.expression(element);
					fn.callValues(OP.VALUE_OP, VALUE.PUSH, [register, child], element);
					peak = Math.max(peak, fn.registers);
					fn.registers = checkpoint;
				}
				return register;
			};
			result = array(node, 0);
			fn.registers = Math.max(fn.registers, peak);
		} else { fn.assertType(node, type); result = fn.expression(node); }
		fn.emit(OP.RETURN, result); fn.finish(false);
		this.propertyBindings.push({ widget, property, fn: fn.id });
		this.checkBindingCount(node);
	}
	widgetEvent(value, id, name, type) {
		const arity = type ? 1 : 0;
		if (!ts.isArrowFunction(value) || value.parameters.length !== arity || value.typeParameters?.length ||
			value.modifiers?.some(modifier => modifier.kind !== ts.SyntaxKind.AsyncKeyword || !this.asyncLanguage))
			this.fail(value, `${name} requires an arrow function with ${arity} parameter(s); async callbacks require a main.ts/tsx entry`);
		if (capturedWidgetEvent(this, value, id, arity)) return;
		const fn = new FunctionCompiler(this, `${arity ? 'change' : 'click'}_${id}`, false);
		fn.async = value.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword) ?? false;
		if (fn.async) this.asyncLanguage.use(fn, value);
		if (arity) {
			const parameter = value.parameters[0];
			if (!ts.isIdentifier(parameter.name) || parameter.dotDotDotToken || parameter.questionToken || parameter.initializer || parameter.modifiers?.length)
				this.fail(parameter, `${name} requires one simple ${type} parameter`);
			fn.assertType(parameter, type);
			const register = fn.register(parameter);
			this.callables.push({ fn: fn.id, arity });
			if (this.asyncLanguage.captured.has(this.checker.getSymbolAtLocation(parameter.name))) {
				const cell = fn.register(parameter); fn.emit(OP.CELL, cell, register);
				fn.bind(parameter.name, { register: cell, cell: true, mutable: true });
			} else fn.bind(parameter.name, { register, mutable: true });
		}
		if (ts.isBlock(value.body)) fn.block(value.body); else fn.expression(value.body);
		fn.finish(); this.events.push({ widget: id, fn: fn.id });
	}
	isErrorConstructor(node) {
		node = unwrap(node);
		return ts.isIdentifier(node) && this.errorConstructorSymbol && this.checker.getSymbolAtLocation(node) === this.errorConstructorSymbol;
	}
	isErrorType(type) { return this.errorTypeSymbol && type.getSymbol() === this.errorTypeSymbol; }
	// Error is a structural exception protocol: its type alone does not prove
	// the built-in Error representation. Keep the direct opcodes only for an
	// actual constructor result (or an immutable local alias of that result).
	isNativeErrorExpression(node, seen = new Set()) {
		node = unwrap(node);
		if (ts.isNewExpression(node)) return this.isErrorConstructor(node.expression);
		if (!ts.isIdentifier(node) || seen.size >= 16) return false;
		const symbol = this.checker.getSymbolAtLocation(node);
		if (!symbol || seen.has(symbol)) return false;
		const declaration = symbol.valueDeclaration;
		if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer ||
			!ts.isVariableDeclarationList(declaration.parent) || !(declaration.parent.flags & ts.NodeFlags.Const)) return false;
		return this.isNativeErrorExpression(declaration.initializer, new Set([...seen, symbol]));
	}
	isSerialBufferType(type) { return this.serialBufferTypeSymbol && type.getSymbol() === this.serialBufferTypeSymbol; }
	consoleKind(node) {
		const expression = unwrap(node.expression);
		if (!ts.isPropertyAccessExpression(expression) || !this.consoleSymbol ||
			this.checker.getSymbolAtLocation(unwrap(expression.expression)) !== this.consoleSymbol) return;
		const symbol = this.checker.getSymbolAtLocation(expression.name);
		return symbol === this.consoleLogSymbol ? 'log' : symbol === this.consoleErrorSymbol ? 'error' : undefined;
	}
	assertRuntimeValue(node) {
		const type = this.checker.getTypeAtLocation(node);
		const flags = ts.TypeFlags.BigIntLike | ts.TypeFlags.ESSymbolLike | ts.TypeFlags.StringLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.Null | ts.TypeFlags.Unknown;
		if (!(type.isUnion() ? type.types : [type]).every(item => numericRepresentation(item).like || (item.flags & flags) || this.isErrorType(item) || this.isSerialBufferType(item)))
			this.fail(node, 'Expected a scalar, null, Error or SerialBuffer');
	}
	checkStringLiteral(value, node) {
		if (!value.isWellFormed()) this.fail(node, 'Strings cannot contain unpaired UTF-16 surrogates');
		if (Buffer.byteLength(value, 'utf8') > 65536) this.fail(node, 'String exceeds 65536 UTF-8 bytes');
	}
	constant(value, node = this.sourceFile) {
		const languageConstant = value && typeof value === 'object' && (typeof value.bigint === 'string' || value.regexp !== undefined || value.jsonSchema !== undefined || value.recordLayout !== undefined || value.symbol !== undefined);
		if (value !== null && !languageConstant && !isPrimitiveConstant(value) && !['undefined', 'number', 'boolean', 'string'].includes(typeof value)) this.fail(node, 'Package constants and state initializers must be scalar values');
		if (typeof value === 'number' && !Number.isFinite(value)) this.fail(node, 'Numeric literals must be finite');
		if (typeof value === 'string') this.checkStringLiteral(value, node);
		const key = `${typeof value}:${Object.is(value, -0) ? '-0' : JSON.stringify(value)}`;
		if (this.constantIds.has(key)) return this.constantIds.get(key);
		if (this.constants.length >= 65535) this.fail(node, 'Too many constants');
		const id = this.constants.length;
		this.constants.push(value); this.constantIds.set(key, id); return id;
	}
	literal(node) {
		node = unwrap(node);
		const prop = this.components?.prop(node);
		if (prop?.kind === 'scalar') return prop.value;
		if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
		if (ts.isNumericLiteral(node)) return Number(node.text);
		if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
		if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
		if (node.kind === ts.SyntaxKind.NullKeyword) return null;
		if (ts.isPrefixUnaryExpression(node) && [ts.SyntaxKind.MinusToken, ts.SyntaxKind.PlusToken].includes(node.operator) && ts.isNumericLiteral(node.operand))
			return Number(node.operand.text) * (node.operator === ts.SyntaxKind.MinusToken ? -1 : 1);
		const constant = ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) ? this.statics?.text(node) ?? this.machine?.typed?.truth(node) : undefined;
		if (constant !== undefined) return constant;
		this.fail(node, 'Expected a static scalar literal');
	}
	stateDeclaration(statement) {
		if (statement.declarationList.flags !== ts.NodeFlags.Const) this.fail(statement, 'Component state must use const');
		for (const declaration of statement.declarationList.declarations) {
			const init = declaration.initializer && unwrap(declaration.initializer);
			const api = init && ts.isCallExpression(init) ? this.api(init.expression) : undefined;
			if (!ts.isIdentifier(declaration.name) || !init || !ts.isCallExpression(init) ||
				!api || !['state', 'stateTuple', 'stateObject'].includes(api.name) || !['@uvm/core', '@uvm/ui'].includes(api.module) ||
				init.arguments.length !== (api.name === 'stateTuple' && init.arguments.length === 2 ? 2 : 1) ||
				(init.typeArguments?.length ?? 0) > 1 || (api.name !== 'state' && init.typeArguments?.length))
				this.fail(declaration, 'Component declarations must be const name = state(scalarLiteral), stateTuple([...]), stateTuple(length, scalarLiteral) or stateObject({...})');
			const name = declaration.name.text;
			if (api.name !== 'state') {
				this.stateSymbols.set(this.checker.getSymbolAtLocation(declaration.name), this.stateGroup(name, init, api.name));
				continue;
			}
			if (this.states.length >= 1024) this.fail(declaration, 'At most 1024 states are supported');
			this.stateIds.set(name, this.states.length);
			this.stateSymbols.set(this.checker.getSymbolAtLocation(declaration.name), this.states.length);
			this.states.push({ name: this.constant(name), initial: this.constant(this.primitiveLanguage.stateValue(init), init) });
		}
	}
	/** Fixed-size groups lower to ordinary scalar states; the group itself is compile-time only. */
	stateGroup(name, call, kind) {
		const argument = unwrap(call.arguments[0]);
		const filled = kind === 'stateTuple' && call.arguments.length === 1 ? this.filledArray(argument) : undefined;
		if (kind === 'stateTuple' && (call.arguments.length === 2 || filled)) {
			// stateTuple(length, initial) or stateTuple(new Array(length).fill(initial)): length is a
			// compile-time constant, such as a module const.
			const [lengthNode, initial] = filled ?? [argument, call.arguments[1]];
			const length = this.staticValue(lengthNode);
			if (!Number.isInteger(length) || length < 1 || length > 64)
				this.fail(lengthNode, 'stateTuple(length, initial) requires a constant integer length from 1 to 64');
			return new StateGroup('array', Array.from({ length }, (_, index) => this.groupState(`${name}[${index}]`, initial)), null, name);
		}
		if (kind === 'stateTuple') {
			if (!ts.isArrayLiteralExpression(argument) || argument.elements.length < 1 || argument.elements.length > 64 ||
				argument.elements.some(element => ts.isSpreadElement(element)))
				this.fail(call, 'stateTuple requires an array literal of 1 to 64 scalar literals, or stateTuple(length, initial) or stateTuple(new Array(length).fill(initial)) for equal elements');
			return new StateGroup('array', argument.elements.map((element, index) => this.groupState(`${name}[${index}]`, element)), null, name);
		}
		if (!ts.isObjectLiteralExpression(argument) || argument.properties.length < 1 || argument.properties.length > 64)
			this.fail(call, 'stateObject requires an object literal of 1 to 64 scalar literal fields');
		const fields = new Map();
		for (const property of argument.properties) {
			if (!ts.isPropertyAssignment(property) || (!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name)))
				this.fail(property, 'stateObject supports literal property assignments only');
			const key = property.name.text;
			if (fields.has(key)) this.fail(property, `Duplicate state field ${key}`);
			fields.set(key, this.groupState(`${name}.${key}`, property.initializer));
		}
		return new StateGroup('object', null, fields, name);
	}
	/** `tuple.length` of an array state group: a build-time constant. */
	groupLength(node, context = this.componentContext, states = this.stateSymbols) {
		if (!ts.isPropertyAccessExpression(node) || node.questionDotToken || node.name.text !== 'length') return;
		const group = this.components?.group(node.expression, context, states);
		if (group?.kind === 'array') return group.members.length;
	}
	/** `[length, initial]` of `new Array(length).fill(initial)` or `Array(length).fill(initial)`. */
	filledArray(node) {
		if (!ts.isCallExpression(node) || node.arguments.length !== 1 || !ts.isPropertyAccessExpression(node.expression) ||
			node.expression.questionDotToken || node.expression.name.text !== 'fill') return;
		const array = unwrap(node.expression.expression);
		if (!(ts.isNewExpression(array) || ts.isCallExpression(array)) || array.arguments?.length !== 1 ||
			!this.asyncLanguage?.global(array.expression, 'Array')) return;
		return [array.arguments[0], node.arguments[0]];
	}
	groupState(name, node) {
		// A group keeps the same static literal restriction as before,
		// but its slots have the scalar state's checked machine width.
		const value = this.literal(node);
		const initial = typeof value === 'number' ? this.machine?.stateLiteral(node) ?? value : value;
		if (this.states.length >= 1024) this.fail(node, 'At most 1024 states are supported');
		const id = this.states.length;
		this.states.push({ name: this.constant(name), initial: this.constant(initial, node) });
		return id;
	}
	widget(node, parent) {
		node = unwrap(node);
		if (!ts.isJsxElement(node) && !ts.isJsxSelfClosingElement(node)) this.fail(node, 'Expected a static View, Text, Button, Image, Progress or Slider element');
		const opening = ts.isJsxElement(node) ? node.openingElement : node;
		const api = this.api(opening.tagName);
		if (nativeWidget(this, node, parent, api, (text, attribute) => decodeEntities(text, attribute, this))) return;
		if ((!api || api.module !== '@uvm/ui' || !Object.hasOwn(widgetKinds, api.name)) && this.components?.expand(node, parent)) return;
		if (!ts.isIdentifier(opening.tagName) || !api || api.module !== '@uvm/ui' || !Object.hasOwn(widgetKinds, api.name) || opening.typeArguments?.length)
			this.fail(opening, 'Only imported View, Text, Button, Image, Progress and Slider widgets are supported');
		const kind = widgetKinds[api.name];
		if (this.widgets.length >= 4096) this.fail(node, 'At most 4096 widgets are supported');
		const id = this.widgets.length;
		const widget = { kind, parent, text: this.constant('') };
		this.setStyle(widget, {});
		this.widgets.push(widget);
		let imageSource, imageFit = 'contain', leafStyle = {}, progressVariant = 'bar';
		const seen = new Set();
		for (const attribute of opening.attributes.properties) {
			if (!ts.isJsxAttribute(attribute) || !ts.isIdentifier(attribute.name)) this.fail(attribute, 'Spread and namespaced JSX attributes are unsupported');
			const name = attribute.name.text;
			if (seen.has(name)) this.fail(attribute, `Duplicate ${name} attribute`);
			seen.add(name);
			if ((kind === 2 || kind === 5) && name === 'enabled' && !attribute.initializer) {
				this.constantPropertyBinding(attribute, id, 2, true); continue;
			}
			if (kind === 3 && name === 'fit' && attribute.initializer && ts.isStringLiteral(attribute.initializer)) {
				imageFit = attribute.initializer.text; continue;
			}
			if (kind === 4 && name === 'variant' && attribute.initializer && ts.isStringLiteral(attribute.initializer)) {
				progressVariant = attribute.initializer.text; continue;
			}
			if (!attribute.initializer || !ts.isJsxExpression(attribute.initializer) || !attribute.initializer.expression)
				this.fail(attribute, 'Widget attributes require an expression in braces');
			const binding = ['value', 'enabled', 'visible'].includes(name);
			const value = unwrapValue(attribute.initializer.expression, binding);
			if (name === 'style') {
				const style = this.style(value, kind, id);
				if (kind >= 3) leafStyle = style;
				else this.setStyle(widget, style, value);
			} else if (kind === 3 && name === 'source') {
				const source = this.staticValue(value);
				if (!source?.[assetBrand]) this.fail(value, 'Image source must be a static PNG import or const alias');
				imageSource = source[assetBrand];
			} else if (kind === 3 && name === 'fit') imageFit = this.staticValue(value);
			else if (kind === 4 && name === 'variant') progressVariant = this.staticValue(value);
			else if ((kind === 4 || kind === 5) && name === 'value') this.propertyBinding(value, id, 1);
			else if ((kind === 2 || kind === 5) && name === 'enabled') {
				this.propertyBinding(value, id, 2, 'boolean');
			}
			else if (kind === 0 && name === 'visible') {
				if (parent === 65535) this.fail(attribute, 'The root View cannot have a visible property');
				this.propertyBinding(value, id, 0);
			}
			else if ((name === 'onClick' && kind === 2) || (name === 'onChange' && kind === 5)) {
				this.widgetEvent(value, id, name, kind === 5 ? 'number' : undefined);
			} else this.fail(attribute, `Unsupported ${opening.tagName.text} property ${name}`);
		}
		const children = ts.isJsxElement(node) ? node.children : [];
		if (kind === 3) {
			if (!imageSource) this.fail(node, 'Image requires a static source');
			if (!['contain', 'cover', 'stretch'].includes(imageFit)) this.fail(node, 'Image fit must be contain, cover or stretch');
			if (children.some(child => !(ts.isJsxText(child) && !jsxText(child.text)) && !(ts.isJsxExpression(child) && !child.expression)))
				this.fail(node, 'Image cannot contain children');
			let asset;
			try { asset = this.imageAssets.add(imageSource.file); }
			catch (error) { this.fail(imageSource.node, `Cannot compile PNG asset: ${error.message}`); }
			const natural = this.imageAssets.assets[asset];
			// Panel-format (RGB565/RGB565A8) asset kinds are UVM36.
			let { width, height } = leafStyle;
			if (width === undefined && height === undefined) { width = natural.width; height = natural.height; }
			else if (width === undefined) width = Math.max(1, Math.round(height * natural.width / natural.height));
			else if (height === undefined) height = Math.max(1, Math.round(width * natural.height / natural.width));
			if (width > 1024 || height > 1024) this.fail(node, 'Inferred Image dimensions exceed 1024 pixels; specify both width and height');
			this.setStyle(widget, { ...leafStyle, width, height }, node);
			this.imageRefs.push({ widget: id, asset, fit: ['contain', 'cover', 'stretch'].indexOf(imageFit) });
		} else if (kind === 4 || kind === 5) {
			if (!seen.has('value')) this.fail(node, `${api.name} requires a numeric value`);
			if (!['bar', 'ring'].includes(progressVariant)) this.fail(node, 'Progress variant must be bar or ring');
			if (children.some(child => !(ts.isJsxText(child) && !jsxText(child.text)) && !(ts.isJsxExpression(child) && !child.expression)))
				this.fail(node, `${api.name} cannot contain children`);
			this.setStyle(widget, { width: progressVariant === 'bar' ? 160 : 96,
				height: kind === 5 ? 24 : progressVariant === 'bar' ? 12 : 96, ...leafStyle }, node);
			this.progress.push({ widget: id, variant: progressVariant === 'bar' ? 0 : 1 });
		} else if (kind === 0) {
			for (const child of children) {
				if (ts.isJsxText(child) && !jsxText(child.text)) continue;
				if (ts.isJsxExpression(child) && !child.expression) continue;
				if (ts.isJsxExpression(child) && this.components?.mapChildren(child.expression, id)) continue;
				this.widget(child, id);
			}
		} else {
			const parts = [];
			for (const child of children) {
				if (ts.isJsxText(child)) { const text = decodeEntities(jsxText(child.text), child, this); if (text) parts.push(text); }
				else if (ts.isJsxExpression(child) && !child.dotDotDotToken) { if (child.expression) parts.push(child.expression); }
				else this.fail(child, 'Text and Button children must be scalar expressions or text');
			}
			if (parts.every(part => typeof part === 'string')) widget.text = this.constant(parts.join(''), node);
			else {
				const fn = new FunctionCompiler(this, `text_${id}`, true);
				let text = fn.loadConstant('', node);
				for (const part of parts) {
					const value = typeof part === 'string' ? fn.loadConstant(part, node) : fn.expression(part);
					const rendered = fn.register(node); fn.emit(OP.TEXT, rendered, value);
					const combined = fn.register(node); fn.emit(OP.ADD, combined, text, rendered); text = combined;
				}
				fn.emit(OP.RETURN, text); fn.finish(false); this.bindings.push({ widget: id, fn: fn.id });
				this.checkBindingCount(node);
			}
		}
	}
	style(node, kind, widget) {
		if (!ts.isObjectLiteralExpression(node)) this.fail(node, 'Style must be an object literal');
		const style = Object.create(null);
		const keys = new Set(), dynamic = [];
		Object.defineProperty(style, DYNAMIC_STYLE, { value: dynamic });
		for (const property of node.properties) {
			if (!ts.isPropertyAssignment(property) || (!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name)))
				this.fail(property, 'Style supports literal properties only');
			const key = property.name.text;
			if (kind === 3 && !['width', 'height', 'backgroundColor'].includes(key)) this.fail(property, 'Image styles support only width, height and backgroundColor');
			if ((kind === 4 || kind === 5) && !['width', 'height', 'color', 'backgroundColor'].includes(key)) this.fail(property, `${kind === 5 ? 'Slider' : 'Progress'} styles support only width, height, color and backgroundColor`);
			if (!styleKeys.has(key)) this.fail(property, `Unsupported style property ${key}`);
			if (richStyleKeys.has(key)) {
				if (['borderRadius', 'borderWidth', 'borderColor'].includes(key) && ![0, 2].includes(kind))
					this.fail(property, `${key} is supported only on View and Button`);
				if (key === 'fontWeight' && ![0, 1, 2].includes(kind)) this.fail(property, 'fontWeight is supported only on View, Text and Button');
				if (key === 'textAlign' && ![1, 2].includes(kind)) this.fail(property, 'textAlign is supported only on Text and Button');
			}
			if (kind !== 0 && ['gap', 'flexDirection', 'alignItems', 'justifyContent'].includes(key))
				this.fail(property, `${key} is only supported on View containers`);
			if (keys.has(key)) this.fail(property, `Duplicate style property ${key}`);
			keys.add(key);
			// Values that are not static become typed reactive bindings (UVM37
			// property codes 17..32); static values stay in the compiled record.
			const known = key === 'fontFamily' || widget === undefined || !this.staticValue ? undefined : this.probeStatic(property.initializer);
			if (key !== 'fontFamily' && widget !== undefined && this.staticValue && !known) {
				this.styleBinding(property.initializer, widget, key, kind);
				dynamic.push(key);
				continue;
			}
			const value = known ? known.value : this.staticValue ? this.staticValue(property.initializer) : this.literal(property.initializer);
			if (key === 'fontFamily') {
				if (!this.fontAssets || widget === undefined) this.fail(property, 'Font assets require a main.ts bootstrap entry');
				try { this.fontAssets.refs.push({ widget, family: this.fontAssets.family(value) }); }
				catch (error) { this.fail(property, `Cannot compile font: ${error.message}`); }
				continue;
			}
			if (kind >= 3 && ['width', 'height'].includes(key) && (!Number.isInteger(value) || value < 1 || value > 1024))
				this.fail(property, `${['Image', 'Progress', 'Slider'][kind - 3]} dimensions must be integer logical pixels from 1 to 1024`);
			if (['borderRadius', 'borderWidth'].includes(key) && (!Number.isInteger(value) || value < 0 || value > (key === 'borderRadius' ? 128 : 16)))
				this.fail(property, `${key} must be an integer from 0 to ${key === 'borderRadius' ? 128 : 16}`);
			if (key === 'fontWeight' && !['normal', 'bold'].includes(value)) this.fail(property, 'fontWeight supports normal or bold');
			if (this.fontAssets && key === 'fontSize' && (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 256))
				this.fail(property, 'fontSize must be finite logical pixels from 0 to 256');
			if (key === 'textAlign' && !['left', 'center', 'right'].includes(value)) this.fail(property, 'textAlign supports left, center or right');
			const isColor = ['color', 'backgroundColor', 'borderColor'].includes(key);
			if (!isColor && typeof value === 'number' && (!Number.isFinite(value) || value < 0 || value > 4096))
				this.fail(property, 'Style dimensions must be finite and nonnegative, up to 4096');
			if (isColor && typeof value !== 'number' && (typeof value !== 'string' || [...value].length > 64))
				this.fail(property, 'Colors must be strings of at most 64 characters or 0xRRGGBBAA numbers');
			// Packages carry resolved RGBA colors and numeric dimensions.
			if (isColor) {
				try { resolveColor(value); } catch (error) { this.fail(property, error.message); }
			} else if (!['flexDirection', 'alignItems', 'justifyContent', 'fontWeight', 'textAlign'].includes(key) && typeof value !== 'number')
				this.fail(property, `Style ${key} must be a number`);
			else if (key === 'flexDirection' && !['row', 'column'].includes(value)) this.fail(property, 'flexDirection supports row or column');
			else if (key === 'alignItems' && !['flex-start', 'center', 'flex-end', 'stretch'].includes(value)) this.fail(property, 'alignItems supports flex-start, center, flex-end or stretch');
			else if (key === 'justifyContent' && !['flex-start', 'center', 'flex-end'].includes(value)) this.fail(property, 'justifyContent supports flex-start, center or flex-end');
			style[key] = value;
		}
		return style;
	}
	probeStatic(node) {
		try { return { value: this.staticValue(node, true) }; } catch { return undefined; }
	}
	/**
	 * Compile a reactive style property: the binding returns a typed number
	 * (dimension, 0xRRGGBBAA color or choice index) that the runtime validates
	 * and writes into the widget's binary style record.
	 */
	styleBinding(node, widget, key, kind) {
		const fn = new FunctionCompiler(this, `style_${key}_${widget}`, true);
		fn.emit(OP.RETURN, this.styleValue(fn, node, key, kind)); fn.finish(false);
		this.propertyBindings.push({ widget, property: styleBindingCode(key), fn: fn.id });
		this.checkBindingCount(node);
	}
	styleValue(fn, node, key, kind) {
		node = unwrap(node);
		if (ts.isConditionalExpression(node)) {
			const condition = fn.condition(node.condition), result = fn.register(node);
			const branch = fn.emit(OP.JUMP_FALSE, condition);
			fn.emit(OP.MOVE, result, this.styleValue(fn, node.whenTrue, key, kind));
			const end = fn.emit(OP.JUMP); fn.patch(branch);
			fn.emit(OP.MOVE, result, this.styleValue(fn, node.whenFalse, key, kind)); fn.patch(end);
			return result;
		}
		// Literal leaves (including const string references) resolve at compile time.
		let known = this.probeStatic(node);
		if (!known && (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node))) {
			const type = this.checker.getTypeAtLocation(node);
			if (type.isStringLiteral()) known = { value: type.value };
		}
		if (known) {
			let message;
			if (kind >= 3 && ['width', 'height'].includes(key) && (!Number.isInteger(known.value) || known.value < 1 || known.value > 1024))
				message = `${['Image', 'Progress', 'Slider'][kind - 3]} dimensions must be integer logical pixels from 1 to 1024`;
			else try { return fn.loadConstant(styleCode(key, known.value), node); } catch (error) { message = error.message; }
			// The condition around Size.Huge can still prevent such a value.
			if (typeof known.value !== 'number' || !this.readsMember(node)) this.fail(node, message);
		}
		const choices = STYLE_CHOICES[key];
		if (!choices) {
			// Dimensions are numbers; colors are 0xRRGGBBAA numbers (string colors must be literals).
			if (['color', 'backgroundColor', 'borderColor'].includes(key) && !this.isNumberTyped(node))
				this.fail(node, `Reactive ${key} must be a color string literal or a 0xRRGGBBAA number`);
			fn.assertType(node, 'number');
			return fn.expression(node);
		}
		// A string expression selects a choice by strict comparison; anything
		// else yields an invalid index the runtime rejects as a binding error.
		fn.assertType(node, 'string');
		const value = fn.expression(node), result = fn.register(node), ends = [];
		for (const [index, choice] of choices.entries()) {
			const equal = fn.register(node);
			fn.emit(OP.EQ, equal, value, fn.loadConstant(choice, node));
			const next = fn.emit(OP.JUMP_FALSE, equal);
			fn.emit(OP.MOVE, result, fn.loadConstant(index, node));
			ends.push(fn.emit(OP.JUMP)); fn.patch(next);
		}
		fn.emit(OP.MOVE, result, fn.loadConstant(255, node));
		for (const end of ends) fn.patch(end);
		return result;
	}
	isNumberTyped(node) {
		const type = this.checker.getTypeAtLocation(node);
		return (type.isUnion() ? type.types : [type]).every(item => numericRepresentation(item).like);
	}
	// Widgets carry a binary UVM37 style record; no JSON style form exists.
	setStyle(widget, style, node) {
		try { widget.styleRecord = encodeStyle(style); } catch (error) { this.fail(node, error.message); }
	}
}

const assetBrand = Symbol('uVM compiler image source');

class BootstrapCompiler extends Compiler {
	callableFunctions = new Map();
	callableQueue = [];
	callbackCallers = new Set();
	handles = new Map();
	staticValues = new Map();
	readingConstants = new Set();
	staticCallbacks = [];
	callbackGroups = new WeakMap();
	startupLocals = new Set();
	readOnlyRecords = new Map();
	openConfigurations = new Set();
	renderedComponent = null;
	renderedTouch = false;
	constructor(sourceFile, checker, program, target = 'desktop', assets = 'embedded', catalog = selectSdk()) {
		super(sourceFile, checker, program, catalog);
		this.imageAssets = new ImageAssets(assets);
		this.assets = this.imageAssets.assets;
		this.fontAssets = new FontAssets(assets);
		this.target = target;
		try {
			this.profile = resolveTarget(target);
			this.core = resolveCore(this.profile.chip);
		} catch (error) { this.fail(sourceFile, error.message); }
		// Preconvert panel images only for a core with the matching native format.
		this.imageAssets.panel = this.core.features.panelFormat === 'rgb565';
		this.sourceModules = catalog.sourceModules;
		this.sdkSource = file => program.getSourceFile(catalog.source(file));
		this.components = new ComponentTemplates(this, (value, node) => decodeEntities(value, node, this));
		this.sdk = new BindingRegistry(program, checker, catalog, this.profile.chip);
		this.sdkRoot = catalog.root;
		this.callbackContracts = new CallbackContracts(this, catalog.contracts);
	}
	planCalls() {
		this.asyncLanguage = new AsyncLanguage(this);
		this.bufferLanguage = new BufferLanguage(this);
		this.libraryLanguage = new LibraryLanguage(this);
		this.enumLanguage = new EnumLanguage(this);
		this.collectionLanguage = new CollectionLanguage(this);
		this.classes = new ClassLanguage(this);
		this.generatorLanguage = new GeneratorLanguage(this);
		const constants = moduleConstants(this), { values } = constants;
		this.moduleLiterals = values;
		this.classes.prepare?.();
		{
			for (const symbol of this.asyncLanguage.copiedCaptures ?? []) this.asyncLanguage.captured.delete(symbol);
			for (const symbol of this.asyncLanguage.captured) {
				const declaration = symbol.declarations?.find(ts.isEnumDeclaration);
				if (declaration && !this.enumLanguage.hasObject(declaration)) this.asyncLanguage.captured.delete(symbol);
			}
			const { objects, reads } = moduleTables(this, constants), { copiedCaptures } = this.asyncLanguage;
			this.moduleObjects = objects;
			this.modulePropertyReads = new Map([...reads, ...this.statics.reads]);
			for (const symbol of values.keys()) for (const captures of [this.asyncLanguage.captured, copiedCaptures]) captures?.delete(symbol);
			for (const symbol of objects) this.asyncLanguage.captured.delete(symbol);
		}
		this.captures = new Captures(this);
		this.captures.solve();
	}
	compile() {
		this.presentSteps.missing = findMissingReads(this.program, this.program.getTypeChecker(), call => !!this.consoleKind(call));
		this.graph = new SourceGraph(this.checker, (node, message) => this.fail(node, message), {
			sourceModules: new Set(Object.keys(this.sourceModules)),
			nativeSources: this.sdk.nativeSources,
		});
		this.graph.visit(this.sourceFile, true);
		this.graph.finalize();
		this.resourceOptions = new StaticOptions(this, this.sdkRoot);
		// Whole-program type flow: reachability, class sets and dead class/member
		// pruning (disabled by --no-prune; the analysis results stay available).
		this.enumLanguage = new EnumLanguage(this);
		this.machine.typed = new TypedConstants(this);
		this.statics = new StaticConstants(this);
		this.statics.solve();
		this.typeFlow = analyzeTypeFlow({ checker: this.checker, graph: this.graph, inertValues: inertModuleValues(this), constantReads: this.statics.reads,
			isConstant: node => this.statics.isConstant(node), truth: node => this.machine.typed.truth(node),
			projectedMethod: expression => this.sdk.nativeMethods.get(this.checker.getSymbolAtLocation(expression.name)) }, { prune: this.prune !== false });
		this.unusedClassMembers = this.typeFlow.unusedMembers;
		const unusedClasses = this.unusedClasses = this.typeFlow.unusedClasses;
		this.unusedModuleValues = this.typeFlow.unusedValues;
		this.apiSymbols = this.graph.apiSymbols;
		// A constant function without room for its variables needs an object.
		// Only the plans that depend on the direct calls start again.
		for (;;) {
			const { size } = this.closedCalls;
			try { this.planCalls(); break; }
			catch (error) { if (!error.closedCalls || this.closedCalls.size === size) throw error; }
		}
		const startup = new FunctionCompiler(this, 'startup', false);
		this.asyncLanguage.startup = startup;
		startup.async = true;
		for (const source of this.graph.files) this.asyncLanguage.prepareScope(startup, source.statements.filter(statement => !unusedClasses.has(statement)));
		this.asyncLanguage.prepareNamedValues(startup);
		this.numericAdapters?.prepare(startup);
		this.startup = startup.id;
		for (const source of this.graph.files) for (const statement of source.statements) {
			if (ts.isImportDeclaration(statement) || ts.isFunctionDeclaration(statement) || ts.isExportDeclaration(statement) ||
				ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) continue;
			if (ts.isClassDeclaration(statement)) { if (!unusedClasses.has(statement)) this.classes.declaration(startup, statement); continue; }
			if (ts.isExportAssignment(statement)) { this.libraryLanguage.exportAssignment?.(startup,statement); continue; }
			if (ts.isVariableStatement(statement)) this.declaration(statement, startup);
			else if (ts.isExpressionStatement(statement) && this.isApiCall(statement.expression, '@uvm/ui', 'render'))
				this.render(statement.expression);
			else if (ts.isExpressionStatement(statement) && this.registerStaticCallback(statement.expression)) continue;
			else startup.statement(statement);
		}
		startup.finish();
		// Callbacks run after startup, so all static handles and shared states are
		// available regardless of their position relative to the registration.
		for (const { binding, handle, callback } of this.staticCallbacks) {
			const { index } = this.sdk.resource(handle, binding.handleKind);
			const fn = new FunctionCompiler(this, `${binding.functionName}_${index}`, false);
			fn.async = callback.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword) ?? false;
			if (fn.async) this.asyncLanguage.use(fn, callback);
			for (let position = 0; position < callback.parameters.length; position++) {
				const parameter = callback.parameters[position], register = fn.register(parameter);
				const initializer = binding.parameters[position];
				if (initializer.native) {
					const value = fn.callValues(OP.NATIVE_CALL, this.nativeImport(initializer.native, parameter), [], parameter);
					fn.emit(OP.MOVE, register, value);
				} else fn.emit(OP[initializer.opcode], register);
				if (this.asyncLanguage.captured.has(this.checker.getSymbolAtLocation(parameter.name))) {
					this.asyncLanguage.use(fn, parameter);
					const cell = fn.register(parameter); fn.emit(OP.CELL, cell, register);
					fn.bind(parameter.name, { register: cell, cell: true, mutable: true });
				} else fn.bind(parameter.name, { register, mutable: true });
			}
			if (binding.table) this[binding.table].push({ [binding.indexField]: index, fn: fn.id });
			if (ts.isBlock(callback.body)) fn.block(callback.body);
			else fn.expression(callback.body);
			fn.finish(); this.sdk.record(handle)[binding.callbackField] = fn.id;
		}
		if (Boolean(this.sdk.records.display) !== (this.widgets.length > 0))
			this.fail(this.sourceFile, 'A created display must be used by render(Component, { display })');
		if (this.sdk.records.touch && !this.renderedTouch)
			this.fail(this.sourceFile, 'A created touch controller must be used by createDisplay({ ..., touch })');
		for (let next = 0; next < this.callableQueue.length; next++) {
			const { declaration, fn, captures = new Map(), compile } = this.callableQueue[next];
			if(!fn.generator)this.primitiveLanguage.functionReturn(fn, declaration);
			if (compile) { compile(fn); continue; }
			if (this.components.declarations.has(declaration)) this.fail(declaration, 'Rendered components cannot be called as runtime functions');
			for (const [symbol, local] of captures) fn.scopes[0].set(symbol, {
				register: fn.register(declaration), cell: !this.asyncLanguage.copiedCaptures?.has(symbol), mutable: local.mutable,
			});
			if (fn.moduleInputs)
				fn.viewRegisters = new Map(fn.moduleInputs.map(slot => [slot, fn.register(declaration)]));
			const capturedThisCell = fn.captureThis ? fn.register(declaration) : undefined;
			if (fn.receivesThis) fn.thisRegister = fn.register(declaration);
			const parameters = [];
			for (const parameter of declaration.parameters) {
				if (parameter.name?.text === 'this') continue;
				this.assertValueType(this.checker.getTypeAtLocation(parameter.name),parameter.name,true);
				if (fn.privateCallback?.parameter === parameter) {
					const { target, count } = fn.privateCallback;
					const prefix = Array.from({ length: count }, () => fn.register(parameter));
					fn.bind(parameter.name, { mutable: false, directArrow: { callee: target, prefix } });
					continue;
				}
				const register = fn.register(parameter);
				parameters.push({ parameter, register });
			}
			if (fn.recordSignature) {
				fn.recordSlots = new Map();
				fn.promotedAliases = new Set(fn.recordSignature.aliases);
				const argumentsByIndex = [];
				for (const [index, fields] of fn.recordSignature.params) {
					const slots = new Map();
					for (const field of fields) {
						const register = field.index === index ? parameters[index].register : fn.register(parameters[index].parameter);
						argumentsByIndex[field.index] = register;
						slots.set(field.key, register);
						for (const site of field.sites) fn.recordSlots.set(site, register);
					}
					for (const [arg, position] of fn.recordSignature.forwarded)
						if (position === index) fn.recordSlots.set(arg, slots);
				}
				for (const [site, { computed, operands }] of fn.recordSignature.members)
					if (!computed.projected) (fn.scalarMethods ??= new Map()).set(site, { ...computed, slots: operands.map(f => argumentsByIndex[f.index]) });
			}
			if (fn.parameterDispatch) {
				fn.receiverTags = new Map(fn.parameterDispatch.map(({ selector }) => [selector, fn.register(selector)]));
			}
			this.machine?.parameterChecks(fn, parameters);
			// A consecutive in-place UNBOX prefix is independently checked
			// and folded into the fast entry's native argument loads. Keep
			// the original instructions for strict execution and accounting.
			if (this.machine && !fn.recordSignature) for (const { parameter, register } of parameters) {
				if (this.machine.loopInput(this, declaration, parameter, captures.size > 0))
					fn.emit(OP.UNBOX, register, register, REP.NUMBER, parameter);
			}
			const bound = this.machine?.bindInputs(fn, declaration);
			if(capturedThisCell!==undefined){fn.thisRegister=fn.register(declaration);fn.emit(OP.CELL_GET,fn.thisRegister,capturedThisCell);}
			if(fn.classContext){const environment=fn.localSymbol(fn.classContext.token);if(environment){fn.classEnvironment=fn.register(declaration);fn.emit(OP.CELL_GET,fn.classEnvironment,environment.register);}}
			for (const [index, { parameter, register }] of parameters.entries()) {
				if (fn.recordSignature?.params.has(index) || bound?.has(parameter)) continue;
				let value = parameter.initializer && !this.machine?.directDefault(this, parameter)
					? this.libraryLanguage.defaultValue(fn,register,parameter.initializer,parameter) : register;
				// Indirect array callbacks enter with opaque parameters. Narrow
				// required numeric inputs once, before binding or capturing them.
				if (this.machine?.report.callbacks.has(declaration) && !parameter.questionToken && !parameter.initializer) {
					const type = this.machine.report.bindings.get(parameter);
					if (type && this.checker.isTypeAssignableTo(this.checker.getTypeAtLocation(parameter), this.checker.getNumberType())) {
						const kind = this.machine.kind(type);
						value = fn.register(parameter);
						this.machine.check(fn, value, register, kind ? REP.U8 + kind - 1 : REP.NUMBER, parameter);
					}
				}
				this.libraryLanguage.bindPattern(fn,parameter.name,value,false,parameter);
				if (!fn.fixedRegisters && this.localClassTags?.has(parameter)) {
					const local = fn.local(parameter.name);
					if (local && !local.cell)
						local.classTag = this.classes.classTag(fn, parameter.name, local.register, parameter);
				}
				const cache = (this.machineFields ?? this.typedHeap)?.caches.get(parameter);
				if (cache && !fn.fixedRegisters) this.libraryLanguage.cacheFields(fn, register, cache);
			}
			const type = this.checker.getReturnTypeOfSignature(this.checker.getSignatureFromDeclaration(declaration));
			this.assertValueType(type, declaration, true);
			if (fn.generator) fn.emit(OP.GENERATOR_START);
			const views = (this.machineFields ?? this.typedHeap)?.moduleViewPlans?.get(declaration);
			if (views) for (const slot of views.cache) {
				const local = fn.localSymbol(slot.symbol);
				if (local && !local.cell && !local.mutable)
					(fn.viewRegisters ??= new Map()).set(slot, fn.viewArgument(slot, declaration));
			}
			if (ts.isBlock(declaration.body)) fn.block(declaration.body);
			else {
				if (fn.primitiveNumberReturn && this.primitiveLanguage.kind(declaration.body)) this.fail(declaration.body, 'Use Number(value) explicitly when returning an ordinary number');
				fn.returnValue(fn.expression(declaration.body, fn.primitiveReturnKind));
			}
			fn.finish();
		}
		this.validateCallEffects();
		// A wire-version floor says nothing about startup suspension. Keep
		// synchronous failures and cleanup synchronous even if a later event
		// handler uses a promise. Nested awaits have their own function.
		startup.async = startup.instructions.some(([op]) => op === OP.AWAIT);
		for(const fn of this.functions) for(const pc of fn.implicitReturns??[]) fn.instructions[pc][2]=this.constant(undefined);
		try {
			this.application = validateHardwareConfig({ target: this.profile, ...this.sdk.records, audio: this.resourceOptions.audio(), hardwareRequirements: [...this.hardwareRequirements] });
			this.application.boardPolicy = createBoardPolicy(this.profile, this.application);
			// Package a bold face only when a static style or a style binding can select it.
			const bold = this.widgets.some(widget => widget.styleRecord && styleSelectsBold(widget.styleRecord))
				|| this.propertyBindings.some(binding => binding.property === styleBindingCode('fontWeight'));
			this.fonts = this.fontAssets.finish(this.widgets, { bold });
		} catch (error) { this.fail(this.sourceFile, error.message); }
		if (this.dropHandlers) dropIdleHandlers(this);
		pruneLoweredProgram(this);
		// An access helper can lose its last call here.
		if (directProperties(this)) pruneLoweredProgram(this);
		callbackTargets(this);
		captureValues(this);
		let hasFields = false;
		try {
			// An expanded function can lose its last call.
			if (this.expandCalls && inlineCalls(this)) { this.expandedCalls = true; pruneLoweredProgram(this); }
			// So can one that only a new record named.
			hasFields = this.fieldRegisters && registerRecords(this);
			if (hasFields) pruneLoweredProgram(this);
			delayArguments(this);
			shareCaptures(this);
			allocateRegisters(this);
		} catch (error) {
			if (error.operand && refuseTargets(this, error.operand.id)) throw compileAgain(this, 'An unlikely callback has other types');
			// Without the records, the function can show another type.
			if (error.operand && hasFields) throw Object.assign(error, { fieldRegisters: true });
			// The proof found a width that the source rules did not. The only
			// store of the right type can lie in a handler that is gone. An
			// expanded call has no signature that could help the proof.
			if (error.operand && (this.droppedHandlers || this.expandedCalls))
				throw Object.assign(error, { droppedHandlers: this.droppedHandlers, expandedCalls: this.expandedCalls });
			// Name the expression instead of the instruction.
			const at = error.operand && this.sourceMap?.nearest(error.operand.id, error.operand.pc);
			if (!at) throw error;
			const isKey = [...this.machine?.report.openOperations ?? []].map(node => this.sourceMap.location(node)).some(own => own?.file === at.file && own.line === at.line && own.column === at.column);
			throw new Error(`${at.path}:${at.line}:${at.column}: ${isKey ? openKey : 'The numeric type of an operand is not known here. Declare the type of the variable, record or callback that supplies it, or convert the value first'}`, { cause: error });
		}
		return encodePackage(this);
	}
	component(declaration) { this.components.render(declaration); }
	isNativeHandleType(type, kind) {
		const found = this.sdk.nativeTypes.get(type.getSymbol());
		return found !== undefined && (kind === undefined || found === kind);
	}
	isGpioType(type) { return this.isNativeHandleType(type, 'gpio'); }
	makeFunction(name) { return new FunctionCompiler(this, name, false); }
	assertValueType(type, node, allowVoid = false) {
		// The Awaited<T> of a generic function is a value like the T itself.
		const awaited = awaitedOperand(type, symbol => this.builtins.intrinsics.has(symbol));
		if (awaited && awaited.flags & ts.TypeFlags.TypeParameter) return this.assertValueType(awaited, node, allowVoid);
		// Generic native descriptors may preserve a conditional alias where the
		// nongeneric signature exposed its identical runtime-value constraint.
		if (type.flags & (ts.TypeFlags.Conditional | ts.TypeFlags.Substitution)) {
			const constraint = this.checker.getBaseConstraintOfType(type);
			if (constraint && constraint !== type) return this.assertValueType(constraint, node, allowVoid);
		}
		const flags = ts.TypeFlags.BigIntLike | ts.TypeFlags.ESSymbolLike | ts.TypeFlags.StringLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.Unknown | ts.TypeFlags.Never;
		if (!(type.isUnion() ? type.types : [type]).every(item => numericRepresentation(item).like || (item.flags & flags) || this.primitiveLanguage.typeKind(item) || (allowVoid && (item.flags & ts.TypeFlags.Void)) ||
			this.isErrorType(item) || this.isSerialBufferType(item) || this.bufferLanguage?.isType(item) || this.isNativeHandleType(item) || this.asyncLanguage?.isPromise(item) || this.asyncLanguage?.isDate(item) || this.asyncLanguage?.isCallable(item) || this.libraryLanguage?.type(item) || this.classes?.type?.(item)))
			this.fail(node, 'Unsupported runtime value type: ' + this.checker.typeToString(type) + '. Use a concrete scalar, Error, buffer, SDK handle, class or supported record');
	}
	assertRuntimeValue(node) { this.assertValueType(this.checker.getTypeAtLocation(node), node); }
	bindingSymbol(node) {
		if (!ts.isIdentifier(node) && !ts.isPropertyAccessExpression(node)) return;
		const declaration = this.graph.functionDeclaration(node);
		return declaration?.name ? this.checker.getSymbolAtLocation(declaration.name) : this.resolveSymbol(node);
	}
	/** Calls a known function. With `hasObject`, only without the object, which the function also has. */
	userCall(fn, node, hasObject = false) {
		const { directCalls } = this.asyncLanguage, target = unwrap(node.expression);
		const declaration = this.graph.functionDeclaration(target) ?? directCalls.arrow(target);
		const isOnlyCalled = !!declaration && directCalls.has(declaration), isDirect = directCalls.calls.has(node);
		if (!declaration || !this.graph.functions.has(declaration) && !isOnlyCalled && !isDirect) return;
		this.resourceOptions.bind(node);
		for (const argument of node.arguments) this.assertRuntimeValue(ts.isSpreadElement(argument)?argument.expression:argument);
		this.libraryLanguage.checkArguments(node);
		const projection = (this.machineFields ?? this.typedHeap)?.fieldCalls.get(node);
		if (projection?.decl === declaration) return this.libraryLanguage.inlineFieldCall(fn, node, projection);
		if (this.methodForwarders?.has(node)) {
			const result = this.classes.forwardMethod(fn, node, declaration);
			if (result !== undefined) return result;
		}
		const callee = this.asyncLanguage.function(fn, declaration, node);
		fn.calls.add(callee.id);
		fn.callSites.push({ function: callee.id, node });
		const heap = this.machineFields ?? this.typedHeap;
		const receivers = heap?.moduleReceivers.get(declaration);
		// Pass whatever a closure would capture at this point. An async callee
		// can outlive the call, and its frame then owns the same handles.
		const cells = isOnlyCalled && !callee.captureThis && !callee.recordSignature;
		const closed = cells || !!receivers && !!callee.captureSymbols?.every(symbol => receivers.has(symbol));
		// Another use of the function needs its object. This call does not.
		const passed = !closed && isDirect && !callee.captureThis && !callee.recordSignature && !callee.receivesThis && callee.captureSymbols?.length
			? this.asyncLanguage.findPrefix(fn, callee, declaration, node.expression) : undefined;
		if (hasObject && callee.captureSymbols?.length && !closed && !passed) return;
		if (!callee.receivesThis && callee.captureSymbols?.length && (closed || passed)) {
			// The queued body already reserves the leading argument slots.
			// Pass handles, never their contents: argument evaluation and
			// another job during suspension may update the same lexical cell.
			const prefix = passed ?? (cells ? this.asyncLanguage.capturePrefix(fn, callee, declaration, node.expression)
				: callee.captureSymbols.map(symbol => fn.localSymbol(symbol).register));
			if (callee.moduleInputs) for (const slot of callee.moduleInputs) prefix.push(fn.viewArgument(slot, node));
			if (closed) callee.captureCount = 0;
			if (cells || passed) (fn.directHelpers ??= new Set()).add(helperKey(declaration));
			const args = callee.recordSignature
				? this.libraryLanguage.recordArguments(fn, node, callee.recordSignature)
				: this.libraryLanguage.arguments(fn, node.arguments, declaration, node);
			for (const dispatch of callee.parameterDispatch ?? []) args.push(this.classes.argumentSelector(fn, dispatch, node));
			return fn.callValues(callOp(callee), callee.id, [...prefix, ...args], node);
		}
		if (callee.captureCount || node.arguments.some(ts.isSpreadElement)) {
			const closure = this.asyncLanguage.closure(fn, declaration, node.expression);
			// The body does not test a default that every caller supplies.
			return declaration.parameters.some(p => this.machine?.directDefault(this, p))
				? fn.callValues(OP.INVOKE, closure, this.libraryLanguage.arguments(fn, node.arguments, declaration, node), node)
				: this.libraryLanguage.invoke(fn, closure, node.arguments, node);
		}
		if (callee.privateCallback) return callWithCallback(fn, callee, node);
		const immediate = inlineTemporary(fn, callee, declaration, node);
		if (immediate !== undefined) return immediate;
		const length = inlineLiteralLength(fn, callee, declaration, node);
		if (length !== undefined) return length;
		const args = callee.recordSignature
			? this.libraryLanguage.recordArguments(fn, node, callee.recordSignature)
			: this.libraryLanguage.arguments(fn,node.arguments,declaration,node);
		for (const dispatch of callee.parameterDispatch ?? [])
			args.push(this.classes.argumentSelector(fn, dispatch, node));
		if(callee.receivesThis) args.unshift(this.libraryLanguage.undefined(fn,node));
		return fn.inlineAwaitedScalar(callee, declaration, args, node) ??
			fn.inlineArithmetic(callee, declaration, args, node) ??
			this.libraryLanguage.inlineJsonScalar(fn, callee, declaration, args, node) ??
			inlineGuardedReference(fn, callee, declaration, args, node) ??
			fn.callValues(callOp(callee), callee.id, args, node);
	}
	validateCallEffects() {
		const impure = new Set(this.functions.filter(fn => fn.effectful || this.handlers.some(handler => handler.function === fn.id)).map(fn => fn.id));
		let changed = true;
		while (changed) {
			changed = false;
			for (const fn of this.functions) if (!impure.has(fn.id) && [...fn.calls].some(id => impure.has(id))) {
				impure.add(fn.id); changed = true;
			}
		}
		for (const fn of this.functions) if (fn.pure && impure.has(fn.id)) {
			const site = fn.callSites.find(site => impure.has(site.function));
			this.fail(site?.node ?? this.sourceFile, 'Reactive bindings cannot call helpers that modify state, use hardware/logging, or handle/throw exceptions');
		}
	}
	isApiCall(node, module, name) {
		node = unwrap(node);
		const api = ts.isCallExpression(node) ? this.api(node.expression) : undefined;
		return api?.module === module && api.name === name;
	}
	/**
	 * TypeScript resolves a constructor parameter property's name to the class
	 * property, but references in the constructor resolve to the parameter.
	 * Binding a declaration name uses this to bind the parameter itself.
	 */
	parameterSymbol(node) {
		const parameter = node.parent;
		if (!ts.isIdentifier(node) || !parameter || !ts.isParameter(parameter) || parameter.name !== node || !ts.isParameterPropertyDeclaration(parameter, parameter.parent)) return;
		return this.checker.getSymbolsOfParameterPropertyDeclaration(parameter, node.text)[0];
	}
	resolveSymbol(node) {
		const parameter = this.parameterSymbol(node);
		if (parameter) return parameter;
		const symbol = ts.isIdentifier(node) && ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
			? this.checker.getShorthandAssignmentValueSymbol(node.parent) : this.checker.getSymbolAtLocation(node);
		return this.graph.resolve(symbol);
	}
	isStaticHandle(node) {
		node = unwrap(node);
		return ts.isIdentifier(node) && this.handles.has(this.resolveSymbol(node));
	}
	resourceCall(node) {
		if (this.resourceOptions?.live.has(node)) return;
		if (!ts.isCallExpression(node) || node.questionDotToken) return;
		const expression = unwrap(node.expression);
		if (expression.questionDotToken || (!ts.isIdentifier(expression) && !ts.isPropertyAccessExpression(expression))) return;
		return this.sdk.resources.get(this.bindingSymbol(expression));
	}
	declaration(statement, startup) {
		if (statement.modifiers?.some(modifier => modifier.kind !== ts.SyntaxKind.ExportKeyword)) this.fail(statement, 'Unsupported declaration modifier');
		if (!(statement.declarationList.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let))) this.fail(statement, 'Use let or const for startup variables');
		const declarations = statement.declarationList.declarations;
		for (const declaration of declarations) {
			if (this.graph.namespaces.has(declaration) || this.unusedModuleValues.has(declaration) || this.asyncLanguage.directCalls.arrows.has(this.resolveSymbol(declaration.name))) continue;
			if (!ts.isIdentifier(declaration.name) || !declaration.initializer) { startup.variable(declaration,!!(statement.declarationList.flags & ts.NodeFlags.Const)); continue; }
			this.libraryLanguage.checkAssertion(declaration.initializer);
			if (this.moduleLiterals) {
				const binding = this.resolveSymbol(declaration.name);
				const literal = this.moduleLiterals.get(binding);
				if (literal === null || typeof literal === 'string' || typeof literal === 'boolean') this.staticValues.set(binding, literal);
				if (this.moduleLiterals.has(binding) || this.moduleObjects.has(binding)) continue;
			}
			const init = unwrap(declaration.initializer), resource = this.resourceCall(init);
			if (resource) {
				if (!(statement.declarationList.flags & ts.NodeFlags.Const)) this.fail(declaration, 'Resource handles must be declared with const');
				this.openResource(resource, declaration, init);
			} else if (this.isApiCall(init, '@uvm/core', 'state') || this.isApiCall(init, '@uvm/ui', 'state') ||
					this.isApiCall(init, '@uvm/ui', 'stateTuple') || this.isApiCall(init, '@uvm/ui', 'stateObject')) {
				if (declarations.length !== 1) this.fail(statement, 'Declare each startup state in its own const statement');
				this.stateDeclaration(statement);
			} else if ((statement.declarationList.flags & ts.NodeFlags.Const) &&
				this.staticBinding(declaration, init) && this.staticShape(declaration.initializer) &&
				(!this.libraryLanguage.object(this.checker.getTypeAtLocation(init)) || this.staticConfiguration(declaration))) {
				const value = this.staticValue(init), symbol = this.resolveSymbol(declaration.name);
				if (this.sdk.isHandle(value)) this.handles.set(symbol, value);
				else this.staticValues.set(symbol, value);
				// Capture analysis runs before resources are resolved. Keep any cell
				// it already allocated initialized for ordinary function closures.
				// Font assets/families are compile-time style configuration. A
				// component reference must not materialize them in a runtime cell.
				if (startup.localSymbol(symbol)?.cell && !value?.[fontSourceBrand] && !value?.normal?.[fontSourceBrand]) startup.variable(declaration, true);
			} else {
				this.startupLocals.add(this.resolveSymbol(declaration.name));
				startup.variable(declaration, !!(statement.declarationList.flags & ts.NodeFlags.Const));
			}
		}
	}
	/**
	 * A native integer constant with a literal initializer, such as `const SIZE: usize = 6`, folds
	 * like an untyped const when the literal is exact as a Number: a read loads the Number and
	 * converts it to the declared type, so it needs no startup register. 64-bit values beyond
	 * 2^53 and floating types keep their runtime variable.
	 */
	exactNativeConstant(declaration) {
		const kind = this.primitiveLanguage.kind(declaration.name), init = declaration.initializer && unwrap(declaration.initializer);
		if (!kind || kind > 8 || !init || !(ts.isNumericLiteral(init) || ts.isPrefixUnaryExpression(init) && init.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(init.operand))) return false;
		const constant = this.primitiveLanguage.constantValue(init, kind), width = [8, 8, 16, 16, 32, 32, 64, 64][kind - 1];
		const value = kind % 2 === 0 ? BigInt.asIntN(width, BigInt(constant.bits)) : BigInt(constant.bits);
		return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER);
	}
	// Layout arithmetic may depend on board queries which the numeric pass
	// cannot fold until resources have been resolved. Reuse the style
	// evaluator only when every evaluated step is also exact in the VM.
	staticWord(node) {
		const { kinds, conversions } = this.machine.report, { pointer } = this.machine;
		const reject = () => { throw new Error('Not an exact static word'); };
		const read = expression => {
			const operand = unwrapValue(expression, true);
			let value;
			if (isStaticScalarExpression(operand)) {
				value = evaluateStaticScalar(operand, read, reject);
			} else if (this.machine.constant(operand)) {
				value = Number(this.machine.constant(operand).value);
				if (value !== this.staticValue(operand, true)) return reject();
			} else if (ts.isNumericLiteral(operand) || this.configurationMethod(operand)) {
				value = this.staticValue(operand, true);
			} else if (ts.isIdentifier(operand)) {
				const symbol = this.resolveSymbol(operand);
				if (!this.staticValues.has(symbol) || this.startupLocals.has(symbol)) return reject();
				value = this.staticValues.get(symbol);
			}
			if (typeof value === 'boolean') return value;
			if (!kinds.get(operand) || !Number.isInteger(value) || value < -2147483648 || value > 2147483647) return reject();
			for (const type of [kinds.get(operand), conversions.get(operand)?.to, conversions.get(expression)?.to]) {
				if (type !== undefined && (isFloat(type) || !holds(type, { value }, pointer))) return reject();
			}
			return value;
		};
		try { return read(node); } catch { return undefined; }
	}
	staticBinding(declaration, init) {
		const kinds = this.machine?.report.kinds;
		// SDK configuration queries read immutable, validated metadata.
		// Retain startup evaluation for narrowing (which can throw) and
		// for ordinary calls, even if they happen to have the same name.
		if (kinds && this.configurationMethod(init) && kinds.get(init) === kinds.get(declaration.name)) return true;
		if (kinds?.get(declaration.name) === 'i32' && isStaticScalarExpression(init) && Number.isInteger(this.staticWord(init))) return true;
		return !kinds?.has(declaration.name) &&
			(!this.primitiveLanguage.kind(declaration.name) || this.exactNativeConstant(declaration)) &&
			!this.primitiveLanguage.kind(init);
	}
	staticConfiguration(declaration, seen = new Set()) {
		if(seen.has(declaration))return true;
		// const area = size.w * size.h asks for size again.
		if(this.openConfigurations.has(declaration))return false;
		this.openConfigurations.add(declaration);
		try { return this.isConfiguration(declaration, seen); }
		finally { this.openConfigurations.delete(declaration); }
	}
	isConfiguration(declaration, seen) {
		// A pattern reads its source at startup.
		if(!ts.isIdentifier(declaration.name)||!declaration.initializer||!this.staticShape(declaration.initializer))return false;
		const next=new Set(seen);next.add(declaration);
		const symbol=this.checker.getSymbolAtLocation(declaration.name);let safe=true;
		const visit=node=>{
			if(!safe||ts.isImportDeclaration(node)||ts.isExportDeclaration(node))return;
			if(ts.isIdentifier(node)&&node!==declaration.name&&this.resolveSymbol(node)===symbol) {
				let allowed=false;
				for(let parent=node.parent;parent&&!ts.isSourceFile(parent);parent=parent.parent) {
					if(ts.isCallExpression(parent)&&this.resourceCall(parent)){allowed=true;break;}
					// Native option descriptors also consume inert named configuration.
					// Nested runtime calls and any other use still prevent static folding.
					if(ts.isCallExpression(parent)&&parent.arguments.length===1&&unwrap(parent.arguments[0])===node&&
						this.sdk.natives.get(this.bindingSymbol(unwrap(parent.expression)))?.options){allowed=true;break;}
					if(ts.isJsxAttribute(parent)&&parent.name.text==='style'){allowed=true;break;}
					if(ts.isVariableDeclaration(parent)&&parent!==declaration){allowed=this.staticConfiguration(parent,next);break;}
					if(ts.isStatement(parent))break;
				}
				if(!allowed)safe=false;
			}
			ts.forEachChild(node,visit);
		};
		for(const source of this.graph.files)visit(source);
		return safe;
	}
	/** A record that the program reads at startup, but only field by field, keeps the values of its literal. */
	isReadOnly(declaration) {
		if (this.readOnlyRecords.has(declaration)) return this.readOnlyRecords.get(declaration);
		const symbol = this.resolveSymbol(declaration.name), object = node => this.libraryLanguage.object(this.checker.getTypeAtLocation(node));
		const scalars = pattern => ts.isObjectBindingPattern(pattern) && pattern.elements.every(item => !item.dotDotDotToken &&
			(ts.isIdentifier(item.name) ? !object(item.name) : scalars(item.name)));
		const reads = node => {
			while (ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node) node = node.parent;
			const { parent } = node;
			if (object(node)) return ts.isVariableDeclaration(parent) && parent.initializer === node && scalars(parent.name) || inResource(node);
			return !ts.isCallExpression(parent) || parent.expression !== node ? !this.writesTo(node) : false;
		};
		const inResource = node => {
			for (let { parent } = node; parent && !ts.isStatement(parent) && !ts.isFunctionLike(parent); parent = parent.parent)
				if (ts.isCallExpression(parent) && this.resourceCall(parent)) return true;
			return false;
		};
		const visit = node => !ts.isTypeNode(node) && !ts.isImportDeclaration(node) && !ts.isExportDeclaration(node) &&
			(ts.isIdentifier(node) && node !== declaration.name && this.resolveSymbol(node) === symbol && !reads(node) ||
			!!ts.forEachChild(node, visit));
		const result = !!(declaration.parent.flags & ts.NodeFlags.Const) && ts.isIdentifier(declaration.name) &&
			this.staticShape(declaration.initializer) && !this.graph.files.some(visit);
		this.readOnlyRecords.set(declaration, result);
		return result;
	}
	writesTo(node) {
		let { parent } = node;
		while (ts.isParenthesizedExpression(parent)) [node, parent] = [parent, parent.parent];
		return ts.isDeleteExpression(parent) || ts.isAssignmentTarget(node) || ts.isPostfixUnaryExpression(parent) ||
			ts.isPrefixUnaryExpression(parent) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator);
	}
	staticReceiver(expression, binding) {
		const handle = ts.isIdentifier(expression.expression) ? this.handles.get(this.resolveSymbol(expression.expression)) : undefined;
		const resource = this.sdk.resource(handle, binding.handleKind);
		if (!resource) this.fail(expression, `${binding.member} requires a statically declared ${binding.handleKind} resource handle`);
		return { handle, resource };
	}
	matchesBindingType(type, allowed) {
		const flags = { string: ts.TypeFlags.StringLike, boolean: ts.TypeFlags.BooleanLike, null: ts.TypeFlags.Null };
		const alternatives = Array.isArray(allowed) ? allowed : [allowed];
		return (type.isUnion() ? type.types : [type]).every(item => alternatives.some(kind =>
			(flags[kind] && (item.flags & flags[kind])) || (kind === 'number' && (numericRepresentation(item).like || this.primitiveLanguage.typeKind(item))) ||
			(this.primitiveLanguage.nameKind(kind) && (numericRepresentation(item).like || this.primitiveLanguage.typeKind(item) === this.primitiveLanguage.nameKind(kind))) ||
			(kind === 'SerialBuffer' && this.isSerialBufferType(item)) || (kind === 'buffer' && this.bufferLanguage.isBinary(item))));
	}
	registerStaticCallback(node) {
		node = unwrap(node);
		if (!ts.isCallExpression(node)) return false;
		const expression = unwrap(node.expression);
		if (!ts.isPropertyAccessExpression(expression)) return false;
		const binding = this.sdk.callbacks.get(this.checker.getSymbolAtLocation(expression.name));
		if (!binding) return false;
		const { handle } = this.staticReceiver(expression, binding), kind = binding.member;
		const configurationCount = binding.configurationArguments ?? 0;
		if (node.questionDotToken || expression.questionDotToken || node.typeArguments?.length || node.arguments.length !== 1 + configurationCount)
			this.fail(node, `${kind} requires one arrow callback${configurationCount ? ` and ${configurationCount} static configuration argument(s)` : ''} without optional or generic calls`);
		const callback = unwrap(node.arguments[0]);
		if (!ts.isArrowFunction(callback) || callback.typeParameters?.length || callback.modifiers?.some(modifier => modifier.kind !== ts.SyntaxKind.AsyncKeyword))
			this.fail(callback, `${kind} requires an arrow function`);
		if (binding.allowAsync === false && callback.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword))
			this.fail(callback, `${kind} requires a synchronous callback`);
		if (callback.parameters.length < (binding.minimumParameters ?? binding.parameters.length) || callback.parameters.length > binding.parameters.length)
			this.fail(callback, `${kind} requires ${binding.parameters.length} simple callback parameter(s)`);
		for (let index = 0; index < callback.parameters.length; index++) {
			const parameter = callback.parameters[index], expected = binding.parameters[index].type;
			if (!ts.isIdentifier(parameter.name) || parameter.dotDotDotToken || parameter.questionToken || parameter.initializer || parameter.modifiers?.length ||
				!this.matchesBindingType(this.checker.getTypeAtLocation(parameter), expected))
				this.fail(parameter, `${kind} requires a simple ${expected} parameter without defaults, rest, destructuring, optional or widened types`);
		}
		const groups = this.callbackGroups.get(handle) ?? new Set();
		if (groups.has(binding.exclusiveGroup)) this.fail(node, binding.duplicateMessage);
		if (binding.configure) {
			const configuration = node.arguments.slice(1).map(argument => this.staticValue(argument));
			const record = this.sdk.record(handle);
			try { Object.assign(record, binding.configure(record, configuration)); }
			catch (error) { this.fail(node, error.message); }
		}
		groups.add(binding.exclusiveGroup); this.callbackGroups.set(handle, groups);
		this.staticCallbacks.push({ binding, handle, callback });
		return true;
	}
	staticShape(node, seen = new Set()) {
		node = unwrapValue(node, true);
		// Let startup evaluate assertions that might panic, even for unused constants.
		if (ts.isNonNullExpression(node)) return false;
		if(this.enumLanguage?.constantValue(node))return true;
		if (isStaticScalarExpression(node)) {
			if (readsModuleLiteral(this, node) && this.staticWord(node) === undefined && !(this.readsMember(node) && this.machineValue(node) !== undefined)) return false;
			// Folding is optional for ordinary program expressions. Non-finite
			// numbers must retain runtime arithmetic, since package constants
			// cannot encode them. Probing must not open resources or cache values.
			try {
				const value = this.staticValue(node, true);
				return value === null || ['undefined', 'string', 'boolean'].includes(typeof value) ||
					(typeof value === 'number' && Number.isFinite(value));
			} catch { return false; }
		}
		if (this.configurationMethod(node)) return node.arguments.length === 0 && this.staticShape(unwrap(node.expression).expression, seen);
		const resource = this.resourceCall(node);
		if (resource) return node.arguments.length === 0 ? resource.optionalOptions === true :
			node.arguments.length === 1 && this.staticShape(node.arguments[0], seen);
		if (ts.isIdentifier(node)) {
			const api = this.api(node), symbol = this.resolveSymbol(node);
			if (this.graph.assetImports.has(this.checker.getSymbolAtLocation(node)) || this.graph.fontImports.has(this.checker.getSymbolAtLocation(node))) return true;
			if ((api?.module === '@uvm/target' && api.name === 'target') || this.handles.has(symbol) || this.staticValues.has(symbol)) return true;
			const declaration = this.graph.constants.get(symbol);
			if (!declaration || seen.has(symbol)) return false;
			const next = new Set(seen); next.add(symbol); return this.staticShape(declaration.initializer, next);
		}
		if (ts.isPropertyAccessExpression(node)) return !node.questionDotToken && this.staticShape(node.expression, seen);
		if (ts.isObjectLiteralExpression(node)) return node.properties.every(property =>
			ts.isPropertyAssignment(property) ? this.staticShape(property.initializer, seen) : ts.isShorthandPropertyAssignment(property));
		return ts.isNumericLiteral(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ||
			[ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(node.kind);
	}
	/**
	 * Whether a layout number reads an enum member or a static member, also through a constant
	 * or a prop. It has the value that the program calculates, so 325 / 2 is 162. Layouts of
	 * literals, other constants and sizes keep the fractions that they always had.
	 */
	readsMember(node, seen = new Set()) {
		if (ts.isTypeNode(node)) return false;
		if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
			if (this.enumLanguage?.isStored(node) || this.statics?.member(node)) return true;
			const prop = this.components?.prop(node);
			if (prop) return !!prop.readsMember;
			const symbol = moduleReference(this, node), declaration = this.graph.constants.get(symbol);
			if (declaration && ts.isVariableDeclaration(declaration)) {
				if (seen.has(symbol)) return false;
				seen.add(symbol);
				return !!declaration.initializer && this.readsMember(declaration.initializer, seen);
			}
		}
		return !!ts.forEachChild(node, child => this.readsMember(child, seen));
	}
	/** A number or comparison with the types of the program and the conversion of its place. */
	machineValue(node) {
		// A name leads to its declaration there. Only sizes, props and fields remain.
		const typed = new TypedConstants(this, operand => {
			if (ts.isIdentifier(operand) || isStaticScalarExpression(operand)) return;
			try { return this.configurationRead(operand, true); } catch { return; }
		});
		const isNumber = this.machine.report.kinds.has(node), value = isNumber ? typed.converted(node)?.value : typed.truth(node);
		if (!isNumber || value === undefined) return value;
		return Number.isFinite(Number(value)) && (typeof value === 'number' || Number.isSafeInteger(Number(value))) ? Number(value) : undefined;
	}
	staticValue(node, probe = false) {
		const { kinds, operations } = this.machine?.report ?? {}, value = unwrapValue(node, true);
		// The parts of a choice such as a ? b : c have their values one by one.
		const isChoice = ts.isConditionalExpression(value) || ts.isBinaryExpression(value) && ts.isLogicalOrCoalescingBinaryOperator(value.operatorToken.kind);
		const isNumber = kinds?.has(node) && kinds.has(value);
		if ((isNumber || operations?.has(value)) && !isChoice && !ts.isNonNullExpression(value) && this.readsMember(value)) {
			const known = this.machineValue(isNumber ? node : value);
			if (known !== undefined) return known;
			if (isStaticScalarExpression(value)) {
				// An operand that is not constant has a message of its own.
				this.configurationRead(value, probe);
				this.fail(value, 'This calculation has no constant result');
			}
		}
		return this.configurationRead(value, probe);
	}
	configurationRead(node, probe) {
		node = unwrapValue(node, true);
		if (ts.isNonNullExpression(node)) {
			const value = this.staticValue(node.expression, probe);
			if (value === null || value === undefined) this.fail(node, 'A non-null assertion in static configuration cannot unwrap null or undefined');
			return value;
		}
		const enumConstant=this.enumLanguage?.constantValue(node);if(enumConstant)return enumConstant.value;
		const prop = this.components?.prop(node);
		if (prop?.kind === 'scalar') return prop.value;
		if (isStaticScalarExpression(node))
			return evaluateStaticScalar(node, operand => this.staticValue(operand, probe), (expression, message) => this.fail(expression, message));
		const query = this.configurationMethod(node);
		if (query) return this.configurationValue(query, node);
		const resource = this.resourceCall(node);
		if (resource) {
			if (probe) this.fail(node, 'Static scalar folding cannot initialize resources');
			return this.createResource(resource, node);
		}
		if (ts.isIdentifier(node)) {
			if (this.asyncLanguage?.global(node, 'undefined')) return undefined;
			const image = this.graph.assetImports.get(this.checker.getSymbolAtLocation(node));
			if (image) return { [assetBrand]: image };
			const font = this.graph.fontImports.get(this.checker.getSymbolAtLocation(node));
			if (font) return { [fontSourceBrand]: font };
			const api = this.api(node);
			if (api?.module === '@uvm/target' && api.name === 'target') return this.profile;
			const symbol = this.resolveSymbol(node);
			if (this.handles.has(symbol)) return this.handles.get(symbol);
			if (this.staticValues.has(symbol)) return this.staticValues.get(symbol);
			if (this.stateSymbols.get(this.checker.getSymbolAtLocation(node)) instanceof StateGroup)
				this.fail(node, 'A state group is not a value: read an element (group[i].value), a field (group.name.value) or group.length, or map it in JSX');
			const declaration = this.graph.constants.get(symbol);
			if (!declaration) this.fail(node, 'Configuration requires a const literal or a declared resource handle');
			// const SIZE: u8 = 300 holds 44.
			const known = declaration.type && this.machine?.typed?.declaration(declaration)?.value;
			if (typeof known === 'bigint' && Number.isSafeInteger(Number(known))) return Number(known);
			const runtime = this.libraryLanguage?.object(this.checker.getTypeAtLocation(node)) &&
				(this.startupLocals.has(symbol) || (probe && !this.staticConfiguration(declaration)));
			if (runtime && !this.isReadOnly(declaration))
				this.fail(node, `Static configuration cannot read a mutable runtime object. The program changes ${node.text} or uses it as an ordinary value. Only read its fields by name, or keep the configuration in a record of its own`);
			if (this.readingConstants.has(symbol)) this.fail(node, 'Circular static configuration constants are unsupported');
			this.readingConstants.add(symbol);
			try {
				const value = this.staticValue(declaration.initializer, probe);
				// A finite comparison may read a non-finite intermediate. Never
				// make that intermediate look like an encodable package constant.
				if (!probe && !runtime && (typeof value !== 'number' || Number.isFinite(value))) this.staticValues.set(symbol, value);
				return value;
			} finally { this.readingConstants.delete(symbol); }
		}
		if (ts.isPropertyAccessExpression(node) && !node.questionDotToken) {
			const length = this.groupLength(node);
			if (length !== undefined) return length;
			const object = this.staticValue(node.expression, probe);
			if (!object || typeof object !== 'object' || !Object.hasOwn(object, node.name.text))
				this.fail(node, `Unknown static property or target pin alias ${node.name.text}`);
			return object[node.name.text];
		}
		if (ts.isArrayLiteralExpression(node)) {
			if (node.elements.length > 256 || node.elements.some(item => ts.isSpreadElement(item) || ts.isOmittedExpression(item)))
				this.fail(node, 'Static arrays support at most 256 explicit elements without spreads or holes');
			return node.elements.map(item => this.staticValue(item, probe));
		}
		if (ts.isObjectLiteralExpression(node)) {
			const object = Object.create(null);
			for (const property of node.properties) {
				if ((!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) ||
					(!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name)))
					this.fail(property, 'Static configuration supports literal properties without spreads or computed names');
				const key = property.name.text;
				if (Object.hasOwn(object, key)) this.fail(property, `Duplicate configuration property ${key}`);
				if (ts.isPropertyAssignment(property)) object[key] = this.staticValue(property.initializer, probe);
				else {
					const symbol = this.checker.getShorthandAssignmentValueSymbol(property);
					const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
					if (!declaration?.name) this.fail(property, 'Unknown shorthand configuration value');
					object[key] = this.staticValue(declaration.name, probe);
				}
			}
			return object;
		}
		return this.literal(node);
	}
	object(value, node, allowed, required = []) {
		if (!value || typeof value !== 'object' || this.sdk.isHandle(value)) this.fail(node, 'Expected a static configuration object');
		for (const key of Object.keys(value)) if (!allowed.includes(key)) this.fail(node, `Unsupported configuration property ${key}`);
		for (const key of required) if (!Object.hasOwn(value, key)) this.fail(node, `Missing configuration property ${key}`);
		return value;
	}
	openResource(binding, declaration, call) {
		this.handles.set(this.resolveSymbol(declaration.name), this.createResource(binding, call));
	}
	createResource(binding, call, args = call.arguments) {
		// Static nested declarations use the same trusted registry and are opened
		// once per source expression, including a later reference to their const.
		this.staticResources ??= new WeakMap();
		if (this.staticResources.has(call)) return this.staticResources.get(call);
		const optional = binding.optionalOptions === true;
		if ((args.length !== 1 && !(optional && args.length === 0)) || call.typeArguments?.length)
			this.fail(call, optional ? 'Resource setup accepts at most one static options object' : 'Resource setup requires exactly one static options object');
		const value = args.length ? this.staticValue(args[0]) : {};
		let handle;
		try { handle = this.sdk.open(binding, value); }
		catch (error) { this.fail(call, error.message); }
		this.staticResources.set(call, handle);
		return handle;
	}
	render(call) {
		if (this.renderedComponent) this.fail(call, 'Only one render call is supported');
		if (call.arguments.length !== 2 || call.typeArguments?.length) this.fail(call, 'Use render(Component, { display })');
		const options = this.object(this.staticValue(call.arguments[1]), call, ['display', 'touch'], ['display']);
		if (!this.sdk.resource(options.display, 'display')) this.fail(call, 'render requires a previously created display handle');
		const attachedTouch = this.sdk.record(options.display).touch !== undefined;
		if (Object.hasOwn(options, 'touch')) {
			if (attachedTouch) this.fail(call, 'Touch is already attached to display; omit render touch');
			if (!this.sdk.resource(options.touch, 'touch')) this.fail(call, 'render touch requires a previously created touch controller handle');
			this.renderedTouch = true;
		}
		if (attachedTouch) this.renderedTouch = true;
		// Explicit input metadata distinguishes new display-only apps from legacy
		// packages which enabled onboard touch implicitly with their panel.
		const component = unwrap(call.arguments[0]);
		if (!ts.isIdentifier(component)) this.fail(component, 'render requires a named component reference');
		const declaration = this.resolveSymbol(component)?.declarations?.find(ts.isFunctionDeclaration);
		if (!declaration || !this.graph.functions.has(declaration)) this.fail(component, 'render requires a local named component function');
		this.renderedComponent = declaration;
		this.component(declaration);
		attachCanvasReferences(this);
	}
	staticRead(node) {
		if (ts.isIdentifier(node) && this.startupLocals.has(this.resolveSymbol(node)))
			this.fail(node, 'Callbacks cannot capture startup local variables; use state(...) for shared mutable values');
		const value = this.staticValue(node);
		if (value !== null && !['number', 'string', 'boolean'].includes(typeof value)) this.fail(node, 'Only scalar configuration values can be used in bytecode expressions');
		return value;
	}
	runtimeRead(fn, node) {
		const literal = this.modulePropertyReads?.has(node) ? this.modulePropertyReads.get(node) :
			this.moduleLiterals?.get(moduleReference(this, node));
		if (literal !== undefined) {
			const value = fn.loadConstant(literal, node);
			fn.moduleLiteralLoad = fn.instructions.at(-1);
			return value;
		}
		if (ts.isIdentifier(node) && node.text === 'undefined' && this.asyncLanguage.global(node, 'undefined')) return this.libraryLanguage.undefined(fn,node);
		const declaration = this.graph.functionDeclaration(node);
		if (declaration) return this.asyncLanguage.closure(fn, declaration, node);
		if(ts.isIdentifier(node)) {
			const target=this.resolveSymbol(node)?.valueDeclaration;
			if(this.graph.namespaces.has(target))this.fail(node,'Runtime or optional access to static SDK function namespaces is unsupported');
			if(target&&ts.isVariableDeclaration(target)&&this.builtins.isOwnedSource(target.getSourceFile())) {
				// A compiled asset has only its brand and is a configuration value.
				const member=this.checker.getPropertiesOfType(this.checker.getTypeAtLocation(node)).find(property=>!property.name.startsWith('__'));
				if(member)this.fail(node,`${node.text} is not a value. Name its member directly, for example ${node.text}.${member.name}`);
			}
		}
		if (this.isStaticHandle(node)) {
			const value = this.handles.get(this.resolveSymbol(node));
			const handle = this.sdk.resource(value), materialize = this.sdk.materialization(value);
			if (!materialize) this.fail(node, 'This resource cannot be used as a runtime handle value');
			if (fn.pure) this.fail(node, 'Reactive bindings cannot access hardware handles');
			if (materialize.native) return fn.callValues(OP.NATIVE_CALL, this.nativeImport(materialize.native, node), [fn.loadConstant(handle.index, node)], node);
			const result = fn.register(node); fn.emit(OP[materialize.opcode], result, handle.index); return result;
		}
		return this.machine.configuration(fn, node, this.staticRead(node));
	}
	// The ABI controls the value actually returned by a native library.
	// Check it independently of the declaration before trusting its kind.
	machineLibraryRep(binding, type, node, argument = false) {
		if (!this.machine || binding.effect !== 'native-library') return;
		const expected = type === 'number' || type === 'f64' ? 0 : this.primitiveLanguage.nameKind(type) || undefined;
		const { kinds, conversions } = this.machine.report;
		const actual = (argument && conversions.get(node)?.to) || kinds.get(node);
		if (expected === undefined) {
			if (actual) this.fail(node, `Native library ${binding.id} expects ${type}, received a numeric declaration`);
			return;
		}
		if (!actual || this.machine.kind(actual) !== expected)
			this.fail(node, `Native library ${binding.id} ${argument ? 'argument' : 'result'} requires ${type}`);
		return expected === 0 ? REP.NUMBER : REP.U8 + expected - 1;
	}
	boundNativeCall(fn, binding, arguments_, node) {
		if (fn.pure) this.fail(node, 'Reactive bindings cannot call console.log, log, GPIO or UART APIs');
		const projected = binding.options ? this.nativeOptions(fn, binding, arguments_, node) : undefined;
		if (!binding.options && arguments_.length !== binding.parameters.length) this.fail(node, 'Native call argument count does not match its binding');
		for (let index = 0; !binding.options && index < arguments_.length; index++) {
			const argument = arguments_[index], type = binding.parameters[index];
			if (this.machineLibraryRep(binding, type, argument, true) !== undefined) continue;
			if (Array.isArray(type)) {
				if (!this.matchesBindingType(this.checker.getTypeAtLocation(argument),type)) this.fail(argument,`Native argument requires ${type.join(' or ')}`);
			} else if ([...this.sdk.nativeTypes.values()].includes(type)) {
				if (!this.isNativeHandleType(this.checker.getTypeAtLocation(argument), type)) this.fail(argument, `Native operations require an opaque SDK ${type} handle`);
			} else if (type === 'buffer') {
				if (!this.bufferLanguage.isBinary(this.checker.getTypeAtLocation(argument)) && !this.isSerialBufferType(this.checker.getTypeAtLocation(argument))) this.fail(argument, 'Native buffer parameters require a binary buffer or view');
			} else if (type === 'callable') {
				if (binding.callback && this.sourceFacts.nativeCallbacks?.get(node) !== binding)
					this.fail(argument, 'Native callbacks require a direct call with a verified synchronous signature');
				if (!this.asyncLanguage.isCallable(this.checker.getTypeAtLocation(argument))) this.fail(argument, 'Native callback parameters require a function');
			} else if (type === 'value') {
				this.assertRuntimeValue(argument);
			} else if (this.primitiveLanguage.nameKind(type)) {
				if (!this.matchesBindingType(this.checker.getTypeAtLocation(argument), type)) this.fail(argument, `Native argument requires ${type}; use an explicit numeric constructor to convert another primitive kind`);
			} else fn.assertType(argument, type);
		}
		const receiver = arguments_[0] && unwrap(arguments_[0]);
		const handle = receiver && ts.isIdentifier(receiver) ? this.sdk.resource(this.handles.get(this.resolveSymbol(receiver)), 'gpio') : undefined;
		if (handle && binding.legacyOpcode) {
			const opcode = OP[binding.legacyOpcode];
			if (binding.result === 'void') {
				fn.emit(opcode, fn.expression(arguments_[1]), handle.index); return fn.loadConstant(null, node);
			}
			const result = fn.register(node); fn.emit(opcode, result, handle.index); return result;
		}
		// Only the registered SDK clock can select the monotonic instruction.
		// Read the i64 timestamp directly without a native ABI Number round trip.
		if (binding.effect === 'clock' && binding.id === 'uvm.clock.microseconds' && binding.version === 1 && !arguments_.length) {
			const result = fn.register(node);
			fn.emit(OP.MONOTONIC_US, result);
			return result;
		}
		const index = this.nativeImport(binding, node);
		if (projected) return fn.callValues(OP.NATIVE_CALL, index, projected, node);
		const values = arguments_.map((argument, position) => {
			const type = binding.parameters[position];
			const actual = this.checker.getTypeAtLocation(argument), actualKind = this.primitiveLanguage.kind(argument);
			const primitive = Array.isArray(type) ? type.find(name => this.primitiveLanguage.nameKind(name) && (actualKind === this.primitiveLanguage.nameKind(name) || numericRepresentation(actual).like)) : type;
			return fn.expression(argument, this.primitiveLanguage.nameKind(primitive));
		});
		const rep = this.machineLibraryRep(binding, binding.result, node);
		const raw = fn.callValues(OP.NATIVE_CALL, index, values, node);
		if (rep === undefined) return raw;
		const result = fn.register(node);
		fn.emit(OP.UNBOX, result, raw, rep, node);
		return result;
	}
	nativeImport(binding, node) {
		for (const requirement of binding.hardware ?? []) this.hardwareRequirements.add(requirement);
		let index = this.nativeImports.findIndex(item => item.name === binding.id && item.version === binding.version);
		if (index < 0) {
			if (this.nativeImports.length >= 64) this.fail(node, 'At most 64 native binding imports are supported');
			index = this.nativeImports.length;
			this.nativeImports.push({ name: binding.id, version: binding.version });
		}
		return index;
	}
	nativeOptions(fn, binding, arguments_, node) {
		if (arguments_.length !== 1) this.fail(node, 'Native options require exactly one options object');
		const argument = unwrap(arguments_[0]);
		if (!ts.isObjectLiteralExpression(argument)) {
			const value = this.staticValue(argument);
			this.object(value, argument, binding.options, binding.options);
			return binding.options.map((key, index) => {
				if (typeof value[key] !== binding.parameters[index]) this.fail(argument, `Option ${key} requires a ${binding.parameters[index]}`);
				return fn.loadConstant(value[key], argument);
			});
		}
		const fields = new Map();
		// Evaluate fields in source order, then arrange registers in ABI order.
		// This projection never creates or evaluates a general runtime object.
		for (const property of argument.properties) {
			if ((!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) ||
				(!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name)))
				this.fail(property, 'Native options require literal properties without spreads or computed names');
			const name = property.name.text, index = binding.options.indexOf(name);
			if (index < 0) this.fail(property, `Unsupported native option ${name}`);
			if (fields.has(name)) this.fail(property, `Duplicate native option ${name}`);
			const expression = ts.isPropertyAssignment(property) ? property.initializer :
				this.checker.getShorthandAssignmentValueSymbol(property)?.valueDeclaration?.name;
			if (!expression) this.fail(property, 'Unknown shorthand native option');
			fn.assertType(expression, binding.parameters[index]);
			fields.set(name, fn.expression(expression));
		}
		return binding.options.map(name => {
			if (!fields.has(name)) this.fail(argument, `Missing native option ${name}`);
			return fields.get(name);
		});
	}
	configurationMethod(node) {
		if (!ts.isCallExpression(node)) return;
		const expression = unwrap(node.expression);
		if (!ts.isPropertyAccessExpression(expression)) return;
		const binding = this.sdk.methods.get(this.checker.getSymbolAtLocation(expression.name));
		return binding?.configuration ? binding : undefined;
	}
	configurationValue(binding, node) {
		const expression = unwrap(node.expression);
		if (node.questionDotToken || expression.questionDotToken || node.typeArguments?.length || node.arguments.length)
			this.fail(node, `${binding.member} requires no arguments, optional calls, or type arguments`);
		const { resource } = this.staticReceiver(expression, binding);
		let application;
		try { application = validateHardwareConfig({ target: this.profile, ...this.sdk.records }); }
		catch (error) { this.fail(node, error.message); }
		const collection = application[binding.configuration.collection];
		const record = Array.isArray(collection) ? collection[resource.index] : collection;
		const value = record?.[binding.configuration.field];
		if (typeof value !== binding.result || (typeof value === 'number' && !Number.isFinite(value)))
			this.fail(node, `Invalid resolved configuration value for ${binding.member}`);
		return value;
	}
	staticMethodCall(fn, binding, node) {
		if (fn.pure) this.fail(node, 'Reactive bindings cannot call console.log, log, GPIO or UART APIs');
		const { resource } = this.staticReceiver(unwrap(node.expression), binding);
		if (node.arguments.length !== binding.parameters.length) this.fail(node, `${binding.member} requires ${binding.parameters.length} argument(s)`);
		for (let index = 0; index < binding.parameters.length; index++) {
			if (!this.matchesBindingType(this.checker.getTypeAtLocation(node.arguments[index]), binding.parameters[index]))
				this.fail(node.arguments[index], `${binding.member} requires ${[binding.parameters[index]].flat().join(', ')} values`);
		}
		if (binding.result === 'void') {
			fn.emit(OP[binding.opcode], fn.expression(node.arguments[0]), resource.index);
			return fn.loadConstant(null, node);
		}
		const result = fn.register(node); fn.emit(OP[binding.opcode], result, resource.index); return result;
	}
	nativeCall(fn, node) {
		this.callbackContracts.validate(node);
		const expression = unwrap(node.expression);
		const query = this.configurationMethod(node);
		if (query) return this.machine.configuration(fn, node, this.configurationValue(query, node));
        // Exact SDK member declarations may project a managed wrapper's private
        // capability straight into a native call, avoiding dispatch/boxing frames.
        const projected = ts.isPropertyAccessExpression(expression) && this.sdk.nativeMethods.get(this.checker.getSymbolAtLocation(expression.name));
        if (projected?.receiverProperty) {
            if (fn.pure) this.fail(node, 'Reactive bindings cannot call effectful native methods');
            if (node.arguments.some(ts.isSpreadElement)) this.fail(node, 'Projected native methods require direct calls');
            this.libraryLanguage.checkArguments(node);
            if (node.arguments.length !== projected.argumentCount) this.fail(node, 'Native method argument count does not match its binding');
            const receiver = fn.expression(expression.expression);
            // Descriptor-owned capability fields are plain data. The raw read rejects
            // accessor substitutions rather than invoking user code on a native fast path.
            const handle = this.libraryLanguage.op(fn, VALUE.GET, [receiver, fn.loadConstant(projected.receiverProperty, node)], node);
            const args = node.arguments.map(argument => { fn.assertType(argument, 'number'); return fn.expression(argument); });
            const values = projected.projection.map(value => value === 'receiver' ? handle : typeof value === 'number' ? args[value] : fn.loadConstant(value.constant, node));
            return fn.callValues(OP.NATIVE_CALL, this.nativeImport(projected, node), values, node);
        }
		const classCall = this.classes?.call(fn,node);
		if (classCall !== undefined) return classCall;
		const collectionCall = this.collectionLanguage?.call(fn,node);
		if (collectionCall !== undefined) return collectionCall;
		const libraryCall = this.libraryLanguage?.call(fn,node);
		if (libraryCall !== undefined) return libraryCall;
		const binaryMemory = this.bufferLanguage.call(fn, node);
		if (binaryMemory !== undefined) return binaryMemory;
		const asynchronous = this.asyncLanguage.call(fn, node);
		if (asynchronous !== undefined) return asynchronous;
		if (!ts.isIdentifier(expression) && !ts.isPropertyAccessExpression(expression))
			this.fail(node, 'Dynamic function calls are unsupported; use a named function or static namespace member');
		const userCall = this.userCall(fn, node);
		if (userCall !== undefined) return userCall;
		if (node.arguments.some(ts.isSpreadElement)) this.fail(node, 'Spread arguments in native calls are unsupported');
		const binding = this.sdk.natives.get(this.bindingSymbol(expression));
		if (binding) return this.boundNativeCall(fn, binding, [...node.arguments], node);
		if (ts.isPropertyAccessExpression(expression) && this.isNativeHandleType(this.checker.getTypeAtLocation(expression.expression))) {
			const staticMethod = this.sdk.methods.get(this.checker.getSymbolAtLocation(expression.name));
			if (staticMethod && this.isStaticHandle(expression.expression)) return this.staticMethodCall(fn,staticMethod,node);
			const method = this.sdk.nativeMethods.get(this.checker.getSymbolAtLocation(expression.name));
			if (method) return this.boundNativeCall(fn, method, [expression.expression, ...node.arguments], node);
		}
		if (ts.isPropertyAccessExpression(expression)) {
			const symbol = this.checker.getSymbolAtLocation(expression.name);
			const callback = this.sdk.callbacks.get(symbol);
			if (callback) this.fail(node, `${callback.member} must be declared directly at entry top level`);
			const method = this.sdk.methods.get(symbol);
			if (method) return this.staticMethodCall(fn, method, node);
		}
		if (ts.isPropertyAccessExpression(expression) && this.isSerialBufferType(this.checker.getTypeAtLocation(expression.expression))) {
			if (expression.name.text !== 'toString' || node.arguments.length > 1)
				this.fail(node, 'SerialBuffer supports only toString(), toString("utf8") and toString("hex") calls');
			const argument = node.arguments.length ? unwrap(node.arguments[0]) : undefined;
			if (argument && (!ts.isStringLiteral(argument) || !['utf8', 'hex'].includes(argument.text)))
				this.fail(argument, 'SerialBuffer encoding must be the literal "utf8" or "hex"');
			const source = fn.expression(expression.expression), result = fn.register(node);
			fn.emit(OP.BUFFER_TEXT, result, source, argument?.text === 'hex' ? 1 : 0); return result;
		}
		if (fn.pure) this.fail(node, 'Reactive bindings cannot call console.log, log, GPIO or UART APIs');
		const consoleKind = this.consoleKind(node);
		if (consoleKind) {
			const values = node.arguments.map(argument => {
				this.assertRuntimeValue(argument);
				return fn.expression(argument);
			});
			// Evaluate arguments exactly once, left to right, before formatting them.
			// Their registers preserve earlier values when later arguments mutate state.
			let text = fn.loadConstant('', node);
			const space = values.length > 1 ? fn.loadConstant(' ', node) : undefined;
			for (let index = 0; index < values.length; index++) {
				if (index) { const joined = fn.register(node); fn.emit(OP.ADD, joined, text, space); text = joined; }
				const value = fn.register(node); fn.emit(OP.TEXT, value, values[index]);
				const joined = fn.register(node); fn.emit(OP.ADD, joined, text, value); text = joined;
			}
			fn.emit(consoleKind === 'error' ? OP.LOG_ERROR : OP.LOG, text);
			return fn.loadConstant(null, node);
		}
		if (this.isApiCall(node, '@uvm/core', 'log')) {
			if (node.arguments.length !== 1) this.fail(node, 'log requires one scalar value');
			fn.emit(OP.LOG, fn.expression(node.arguments[0]));
			return fn.loadConstant(null, node);
		}
		this.fail(node, 'Only global console.log, legacy log, GPIO, UART read/write, SerialBuffer.toString, and named source or static-namespace calls are executable; resource setup and serial callbacks belong at entry top level');
	}
}

class FunctionCompiler {
	instructions = [];
	calls = new Set();
	callSites = [];
	effectful = false;
	registers = 0;
	scopes = [new Map()];
	tryDepth = 0;
	finalizers = [];
	loops = [];
	labels = [];
	constructor(compiler, name, pure) {
		this.compiler = compiler; this.pure = pure;
		this.componentContext = compiler.componentContext;
		this.stateSymbols = this.componentContext ? new Map(compiler.stateSymbols) : compiler.stateSymbols;
		if (compiler.functions.length >= 4096) compiler.fail(compiler.sourceFile, 'At most 4096 functions are supported');
		this.id = compiler.functions.length; this.name = compiler.constant(name); compiler.functions.push(this);
	}
	fail(node, message) { this.compiler.fail(node, message); }
	// Virtual registers: allocateRegisters maps them to at most 256 after code generation.
	register(node) {
		if (this.registers >= MAX_VIRTUAL_REGISTERS) this.compiler.full(node, `Function exceeds ${MAX_VIRTUAL_REGISTERS} virtual registers`);
		return this.registers++;
	}
	// Remember the actual instruction. A simplification can discard a read
	// before register allocation, so a bare PC is insufficient here.
	recordScalarRead(value, rep) {
		if (!this.compiler.machine || this.generator || this.fixedRegisters || this.pure) return;
		// The first use of the number converts it (checkOperands).
		if (this.compiler.machine.report.shares && fixedStorage.has(rep)) return;
		(this.scalarReads ??= []).push({ pc: this.instructions.length - 1, op: this.instructions.at(-1), value, rep });
	}
	checkScalarRead(node, value, owner, indexed = false) {
		// A read that accepts both storages gets its conversion from the caller.
		if (!this.compiler.machine || owner.isUnion() || this.compiler.machine.report.either.has(node)) return;
		const { checker } = this.compiler;
		let declared;
		if (indexed) {
			// The SDK's index parameter is int. TypeScript may expose it
			// through the array's element type instead of the number index.
			declared = checker.getIndexTypeOfType(owner, ts.IndexKind.Number) ??
				(checker.isArrayType(owner) ? checker.getTypeArguments(owner)[0] : undefined);
		} else {
			const arg = ts.isElementAccessExpression(node) ? node.argumentExpression : undefined;
			if (arg && !ts.isStringLiteralLike(arg) && !ts.isNumericLiteral(arg)) return;
			const field = checker.getPropertyOfType(owner, arg ? arg.text : node.name.text);
			const decl = field?.valueDeclaration;
			if (!decl || field.flags & ts.SymbolFlags.Optional ||
				!(ts.isPropertySignature(decl) || ts.isPropertyDeclaration(decl) || ts.isPropertyAssignment(decl) ||
					ts.isShorthandPropertyAssignment(decl) || ts.isGetAccessorDeclaration(decl) || ts.isParameter(decl))) return;
			declared = checker.getTypeOfSymbolAtLocation(field, decl);
		}
		// Flow narrowing may describe a previous read of a getter. A union
		// that admits undefined must keep its original missing-value path.
		if (!declared || checker.isTypeAssignableTo(checker.getUndefinedType(), declared)) return;
		const kind = machineFieldKind(this.compiler, node, false);
		if (kind === 12 && declared === checker.getBooleanType()) this.recordScalarRead(value, REP.BOOL);
		else if (kind >= 1 && kind <= 10 && checker.isTypeAssignableTo(declared, checker.getNumberType()))
			this.recordScalarRead(value, kind === 10 ? REP.NUMBER : REP.U8 + kind - 1);
	}
	emit(opcode, a = 0, b = 0, c = 0, source = this.sourceNode) {
		if (this.instructions.length >= 65536) this.compiler.full(this.compiler.sourceFile, 'Function exceeds 65536 instructions');
		if ([OP.STORE_STATE, OP.LOG, OP.LOG_ERROR, OP.GPIO_READ, OP.GPIO_WRITE, OP.GPIO_HANDLE, OP.SERIAL_READ, OP.SERIAL_WRITE, OP.NEW_ERROR, OP.THROW, OP.NATIVE_CALL, OP.FIELD_SET, OP.SEQ_SET].includes(opcode) ||
			(opcode === OP.SEQ_OP && c !== 0))
			this.effectful = true;
		this.compiler.sourceMap?.record(this,this.instructions.length,source);
		this.instructions.push([opcode, a, b, c]); return this.instructions.length - 1;
	}
	// Projection keeps validation in the decoder. Remember only aliases
	// that the projection proof allows to consume the scalar directly.
	recordJsonScalar(sites) {
		this.jsonScalarSites ??= new Set();
		for (const site of sites) this.jsonScalarSites.add(site);
	}
	// A read-only guard preserves the value and its register. A checked
	// reference read (e.g. obj.field!++) must not re-evaluate its receiver.
	checkPresent(input, value) {
		const node = unwrapValue(input, true);
		if (ts.isNonNullExpression(node) && !checksItself(this, node, value)) this.emit(OP.UNWRAP, value, 0, 0, node);
		return value;
	}
	// TypeScript narrowed this variable by a read that can miss.
	checkMissing(node, value) {
		if (this.compiler.presentSteps.missing.checked.has(node)) this.emit(OP.UNWRAP, value, 0, 0, node);
		return value;
	}
	/** Whether a read of this variable can use its register without an evaluation. */
	plainRead(node) {
		return !this.expressionValues?.has(node) && !this.compiler.presentSteps.missing.checked.has(node);
	}
	call(opcode, target, arguments_, node) {
		const values = arguments_.map(argument => this.expression(argument));
		return this.callValues(opcode, target, values, node);
	}
	// Only duplicate one arithmetic expression on a hot path. Arguments have
	// already run once, in source order. Keep defaults, managed receivers,
	// non-scalar inputs and larger bodies on the ordinary call path.
	// A private, immediately awaited numeric leaf has no observable promise
	// identity. Keep the outer AWAIT to charge the private slot, enqueue the
	// continuation and preserve order. Never lift a possible rejection into
	// a synchronous throw in the caller.
	inlineAwaitedScalar(callee, declaration, args, call) {
		if (!this.async || !callee.async || callee.generator || callee.captureCount ||
			callee.receivesThis || callee.recordSignature || callee.parameterDispatch?.length ||
			!ts.isAwaitExpression(call.parent) || call.parent.expression !== call ||
			!ts.isFunctionDeclaration(declaration) || declaration.typeParameters ||
			!declaration.body || declaration.body.statements.length > 3 ||
			args.length > 3 || args.length !== call.arguments.length ||
			args.length !== declaration.parameters.length || (callee.inlineSites ?? 0) >= 2) return;
		const statements = declaration.body.statements, statement = statements.at(-1), c = this.compiler;
		if (!statement || !ts.isReturnStatement(statement) || !statement.expression) return;
		const result = statement.expression;
		const kind = machineFieldKind(c, call.parent, false);
		if (!kind || kind !== machineFieldKind(c, result)) return;
		const { bindings, operations, conversions, kinds } = c.machine.report;
		const values = new Map();
		for (const [i, p] of declaration.parameters.entries()) {
			if (!ts.isIdentifier(p.name) || p.initializer || p.dotDotDotToken || p.questionToken) return;
			const type = bindings.get(p), symbol = c.resolveSymbol(p.name);
			if (!symbol || !type || !machineFieldKind(c, call.arguments[i]) ||
				(c.machine.kind(type) || 10) !== machineFieldKind(c, call.arguments[i])) return;
			values.set(symbol, args[i]);
		}
		const previous = this.expressionValues, replacements = new Map(previous);
		// Prove the whole body before emitting any initializer. A use refers
		// to the original binding, even when the caller shadows its name.
		const known = new Set(values.keys()), steps = [];
		let reads = [], budget = 3;
		function safe(expr) {
			// Explicit checked conversions, division, property reads and
			// function calls retain the original async exception boundary.
			// The result annotation records an identity boundary even when
			// arithmetic already produced the exact promised scalar. A real
			// conversion, an assignment or a checked mode stays in the callee.
			const boundary = conversions.get(expr);
			if (boundary && (boundary.mode || boundary.writeBack || !boundary.to || kinds.get(expr) !== boundary.to)) return false;
			if (ts.isParenthesizedExpression(expr)) return safe(expr.expression);
			if (ts.isNumericLiteral(expr)) return true;
			if (ts.isIdentifier(expr)) {
				const symbol = c.resolveSymbol(expr);
				if (!known.has(symbol)) return false;
				reads.push([expr, symbol]);
				return true;
			}
			if (!ts.isBinaryExpression(expr) || --budget < 0 || !operations.has(expr)) return false;
			const op = expr.operatorToken.kind, k = ts.SyntaxKind;
			return [k.PlusToken, k.MinusToken, k.AsteriskToken, k.BarToken, k.AmpersandToken,
				k.CaretToken].includes(op) && safe(expr.left) && safe(expr.right);
		}
		for (const local of statements.slice(0, -1)) {
			if (!ts.isVariableStatement(local) || local.modifiers?.length) return;
			const list = local.declarationList;
			if ((list.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const || list.declarations.length !== 1) return;
			const d = list.declarations[0];
			if (!ts.isIdentifier(d.name) || !d.initializer) return;
			const symbol = c.resolveSymbol(d.name), type = bindings.get(d);
			if (!symbol || known.has(symbol) || !type || (c.machine.kind(type) || 10) !== machineFieldKind(c, d.initializer) ||
				!safe(d.initializer)) return;
			known.add(symbol);
			steps.push({ symbol, expr: d.initializer, reads });
			reads = [];
		}
		if (!safe(result)) return;
		callee.inlineSites = (callee.inlineSites ?? 0) + 1;
		this.expressionValues = replacements;
		try {
			for (const step of steps) {
				for (const [node, symbol] of step.reads) replacements.set(node, values.get(symbol));
				values.set(step.symbol, this.expression(step.expr));
			}
			for (const [node, symbol] of reads) replacements.set(node, values.get(symbol));
			return this.expression(result);
		} finally { this.expressionValues = previous; }
	}
	inlineArithmetic(callee, declaration, args, node) {
		if (!this.loops.length || this.fixedRegisters || callee.captureCount ||
			callee.receivesThis || callee.async || callee.generator || (callee.inlineSites ?? 0) >= 2 ||
			!declaration.body || !ts.isBlock(declaration.body) || declaration.body.statements.length !== 1 ||
			!args.length || args.length > 2 || declaration.parameters.length !== args.length) return;
		const statement = declaration.body.statements[0];
		if (!ts.isReturnStatement(statement) || !statement.expression || !ts.isBinaryExpression(statement.expression)) return;
		const { left, operatorToken, right } = statement.expression;
		const c = this.compiler, kind = machineFieldKind(c, statement.expression);
		if (!kind || !c.machine.report.operations.has(statement.expression) ||
			![ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken].includes(operatorToken.kind) ||
			kind !== machineFieldKind(c, node, false) || args.length !== node.arguments.length ||
			(ts.isNumericLiteral(left) && ts.isNumericLiteral(right))) return;
		const parameters = new Map();
		for (const [i, p] of declaration.parameters.entries()) {
			if (!ts.isIdentifier(p.name) || p.initializer || p.dotDotDotToken || p.questionToken) return;
			parameters.set(c.checker.getSymbolAtLocation(p.name), i);
		}
		// Substitute already evaluated arguments. Reuse the original machine
		// lowering for promotions, operation width and result conversion.
		const previous = this.expressionValues, substitutions = new Map(previous);
		for (const expr of [left, right]) {
			if (ts.isNumericLiteral(expr)) continue;
			if (!ts.isIdentifier(expr)) return;
			const i = parameters.get(c.checker.getSymbolAtLocation(expr));
			const source = machineFieldKind(c, expr, false);
			if (i === undefined || !source || source !== machineFieldKind(c, node.arguments[i])) return;
			substitutions.set(expr, args[i]);
		}
		callee.inlineSites = (callee.inlineSites ?? 0) + 1;
		this.expressionValues = substitutions;
		try { return this.expression(statement.expression); }
		finally { this.expressionValues = previous; }
	}
	argumentWindow(values, node, opcode) {
		// STRUCT_NEW reads a register slice directly. Its first slot holds
		// the prototype and each subsequent slot initializes one field.
		if (opcode === OP.STRUCT_NEW) {
			if (values.length < 2 || values.length > 65) this.fail(node, 'A record requires 1 through 64 fields');
		} else if (values.length > 32) this.fail(node, 'A call supports at most 32 arguments including the receiver and captures');
		// Arguments have been evaluated. A complete ordered window can be
		// anywhere in the frame. A prefix ending at the allocation frontier
		// can instead be extended with just the remaining copies. Never
		// overwrite an input or interleave copies with expression evaluation.
		let base = values.length ? this.registers : 0, ready = 0;
		if (values.length && !this.fixedRegisters) {
			const start = values[0];
			while (ready < values.length && values[ready] === start + ready) ready++;
			if (ready === values.length || start + ready === this.registers) base = start;
			else ready = 0;
		}
		for (let i = ready; i < values.length; i++) this.emit(OP.MOVE, this.register(node), values[i]);
		return base;
	}
	callValues(opcode, target, values, node) {
		const base = this.argumentWindow(values, node, opcode);
		const result = this.register(node);
		this.emit(opcode, result, target, (values.length << 16) | base);
		return result;
	}
	patch(index) { this.instructions[index][3] = this.joinedAt = this.instructions.length; }
	/**
	 * Evaluate a runtime state index. A compound assignment or update reads and then writes the
	 * same target, and a plain assignment evaluates the index before its value, so a write reuses
	 * the index evaluated just before it. Reads always evaluate it afresh.
	 */
	stateIndex(access, target, reuse = false) {
		this.stateIndexes ??= new Map();
		const ready = this.stateIndexes.get(target);
		this.stateIndexes.delete(target);
		if (reuse && ready !== undefined) return ready;
		const index = access.index;
		this.assertType(index, 'number');
		const position = this.expression(index);
		// A native integer index (usize, u8, ...) compares by its Number value.
		return this.compiler.primitiveLanguage.kind(index) ? this.compiler.libraryLanguage.op(this, VALUE.NUMBER, [position], index, false) : position;
	}
	/**
	 * Read (value undefined) or write one element of a state tuple through a runtime index. Each
	 * element is an ordinary state, so this compares the index with each position in turn; an
	 * index that is not an integer within the tuple throws an Error. No runtime group exists.
	 * A reactive binding cannot throw, so there such an index reads undefined, like an array.
	 */
	dynamicState(access, target, value) {
		const position = this.stateIndex(access, target, value !== undefined);
		// A read leaves its index for the write of a compound assignment that may follow.
		if (value === undefined) this.stateIndexes.set(target, position);
		const result = value === undefined ? this.register(target) : undefined;
		const constant = this.register(target), matches = this.register(target), exits = [];
		access.group.members.forEach((id, offset) => {
			this.emit(OP.CONST, constant, this.compiler.constant(offset, target));
			this.emit(OP.EQ, matches, position, constant);
			const next = this.emit(OP.JUMP_FALSE, matches);
			if (value === undefined) this.emit(OP.LOAD_STATE, result, id); else this.emit(OP.STORE_STATE, value, id);
			exits.push(this.emit(OP.JUMP));
			this.patch(next);
		});
		const last = access.group.members.length - 1;
		if (this.pure) this.emit(OP.CONST, result, this.compiler.constant(undefined, target));
		else {
			this.emit(OP.CONST, constant, this.compiler.constant(`State index is outside ${access.group.name} (0..${last})`, target));
			const error = this.register(target);
			this.emit(OP.NEW_ERROR, error, constant);
			this.emit(OP.THROW, error);
		}
		for (const exit of exits) this.patch(exit);
		return result;
	}
	loadConstant(value, node) { const result = this.register(node); this.emit(OP.CONST, result, this.compiler.constant(value, node)); return result; }
	implicitReturnValue(node) { const value=this.loadConstant(null,node);(this.implicitReturns??=[]).push(this.instructions.length-1);return value; }
	finish(addReturn = true) {
		if (!addReturn) return;
		// A dead implicit return otherwise occupies a dedicated undefined slot
		// in every typed frame and hides the type of the result.
		if (!this.live()) return;
		this.emit(OP.RETURN, this.implicitReturnValue(this.compiler.sourceFile));
	}
	/** Whether control can reach the next instruction. A patched branch or a handler may enter it. */
	live() {
		const end = this.instructions.length;
		return !ENDS.has(this.instructions[end - 1]?.[0]) ||
			this.instructions.some(([op, , , target]) => (op === OP.JUMP || op === OP.JUMP_FALSE) && target === end) ||
			this.compiler.handlers.some(handler => handler.function === this.id && handler.catchPC === end);
	}
	bind(node, value) { this.scopes.at(-1).set(this.compiler.parameterSymbol?.(node) ?? this.compiler.checker.getSymbolAtLocation(node), value); }
	local(node) {
		const symbol = this.compiler.resolveSymbol?.(node) ?? this.compiler.checker.getSymbolAtLocation(node);
		return this.localSymbol(symbol);
	}
	localSymbol(symbol) {
		for (let i = this.scopes.length - 1; i >= 0; i--) if (this.scopes[i].has(symbol)) return this.scopes[i].get(symbol);
	}
	assertType(node, kind) {
		const type = this.compiler.checker.getTypeAtLocation(node);
		const flag = kind === 'boolean' ? ts.TypeFlags.BooleanLike : kind === 'string' ? ts.TypeFlags.StringLike : 0;
		const types = type.isUnion() ? type.types : [type];
		if (!types.every(item => (item.flags & flag) || (kind === 'number' && (numericRepresentation(item).like || this.compiler.primitiveLanguage.typeKind(item))))) this.fail(node, `This operation requires a ${kind}; implicit coercion is unsupported`);
	}
	condition(node) {
		if (this.compiler.isStaticHandle?.(node)) return this.loadConstant(true, node);
		const known = this.compiler.machine?.typed?.truth(node);
		if (known !== undefined) return this.loadConstant(known, node);
		const boolean = input => { const type = this.compiler.checker.getTypeAtLocation(input); return (type.isUnion() ? type.types : [type]).every(item => item.flags & ts.TypeFlags.BooleanLike); };
		if (this.compiler.libraryLanguage) {
			const choice = ts.skipParentheses(node), kind = ts.isBinaryExpression(choice) && choice.operatorToken.kind;
			// Each side has its own type. Test the sides and never store the chosen value.
			if ([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(kind) && !(boolean(choice.left) && boolean(choice.right))) {
				const result = this.register(node);
				this.emit(OP.MOVE, result, this.condition(choice.left));
				const right = this.emit(OP.JUMP_FALSE, result), done = kind === ts.SyntaxKind.BarBarToken ? this.emit(OP.JUMP) : undefined;
				if (done !== undefined) this.patch(right);
				this.emit(OP.MOVE, result, this.condition(choice.right));
				this.patch(done ?? right);
				return result;
			}
			if (!boolean(node)) return this.compiler.libraryLanguage.truthy(this, this.expression(node), node);
		}
		this.assertType(node, 'boolean');
		return this.expression(node);
	}
	/** A state id, or `{ group, index }` for a runtime index into a state tuple in ordinary code. */
	stateId(node) {
		if (ts.isPropertyAccessExpression(node) && !node.questionDotToken && node.name.text === 'value') {
			if (this.compiler.components) {
				const dynamic = this.compiler.components.dynamicMember(node.expression, this.componentContext, this.stateSymbols);
				return dynamic || this.compiler.components.state(node.expression, this.componentContext, this.stateSymbols);
			}
			if (ts.isIdentifier(node.expression)) {
				const id = this.stateSymbols.get(this.compiler.checker.getSymbolAtLocation(node.expression));
				return typeof id === 'number' ? id : undefined;
			}
		}
	}
	// An outer activation loads an immutable view once, then passes
	// ordinary rooted references through the direct-call prefix.
	viewArgument(slot, node) {
		const cached = this.viewRegisters?.get(slot);
		if (cached !== undefined) return cached;
		const object = this.localSymbol(slot.symbol).register;
		const field = this.compiler.machineFields?.fields.get(slot.site);
		if (!this.fixedRegisters && field?.kind === 13 && field.key === slot.key) {
			this.compiler.libraryLanguage.use(this, node);
			const result = this.register(node);
			this.emit(OP.FIELD_GET, result, object, (field.kind << 16) | this.compiler.constant(field.key, node), node);
			markField(this.compiler, this, slot.site);
			return result;
		}
		return this.compiler.classes.windowOp(this, VALUE.GET, [object, { constant: slot.key }], node);
	}
	readTarget(node) {
		if (this.viewRegisters) {
			const reg = this.viewRegisters.get((this.compiler.machineFields ?? this.compiler.typedHeap).moduleViews.get(node));
			if (reg !== undefined) return reg;
		}
		const generated=this.compiler.generatorLanguage?.expression(this,node);if(generated!==undefined)return generated;
		const enumValue=this.compiler.enumLanguage?.read(this,node);if(enumValue!==undefined)return enumValue;
		const functionValue=this.compiler.asyncLanguage?.readNamedValue(this,node);
		if(functionValue!==undefined)return functionValue;
		const collection = this.compiler.collectionLanguage?.property(this,node);
		if(collection!==undefined)return collection;
		const binaryMemory = this.compiler.bufferLanguage?.property(this, node);
		if (binaryMemory !== undefined) return binaryMemory;
		const groupLength = this.compiler.groupLength(node, this.componentContext, this.stateSymbols);
		if (groupLength !== undefined) return this.compiler.machine.configuration(this, node, groupLength);
		const stateId = this.stateId(node);
		if (typeof stateId === 'object') return this.dynamicState(stateId, node);
		if (stateId !== undefined) { const result = this.register(node); this.emit(OP.LOAD_STATE, result, stateId); return result; }
		const prop = this.compiler.components?.prop(node, this.componentContext);
		if (prop?.kind === 'scalar') {
			const machine = this.compiler.machine, type = machine?.report.kinds.get(node);
			if (prop.initial !== undefined && (!type || machine.kind(type) === (prop.initial.primitive ?? 0)))
				return this.loadConstant(prop.initial, node);
			return type ? machine.configuration(this, node, prop.value) : this.loadConstant(prop.value, node);
		}
		if (prop?.kind === 'ref') return this.expression(prop.node);
		if (prop) this.fail(node, 'Read a State component prop through its .value property');
		const classReference=this.compiler.classes?.reference?.(this,node);
		if(classReference) return classReference.get();
		const libraryValue=this.compiler.libraryLanguage?.property(this,node);
		if(libraryValue!==undefined) return libraryValue;
		if (ts.isIdentifier(node)) { const local = this.local(node); if (local) { const result = this.register(node); this.emit(local.cell ? OP.CELL_GET : OP.MOVE, result, local.register); return result; } }
		if (ts.isPropertyAccessExpression(node) && this.compiler.isSerialBufferType(this.compiler.checker.getTypeAtLocation(node.expression))) {
			return this.serialMember(node.name.text, node, () => this.expression(node.expression));
		}
		if (ts.isPropertyAccessExpression(node) && this.compiler.isErrorType(this.compiler.checker.getTypeAtLocation(node.expression))) {
			if (!['message', 'name'].includes(node.name.text)) this.fail(node, 'Error values support only read-only message and name properties');
			const error = this.expression(node.expression);
			if (!this.compiler.isNativeErrorExpression(node.expression))
				return this.compiler.libraryLanguage.get(this, error, this.loadConstant(node.name.text, node), node);
			const result = this.register(node);
			this.emit(node.name.text === 'message' ? OP.ERROR_MESSAGE : OP.ERROR_NAME, result, error);
			return result;
		}
		if (this.compiler.runtimeRead) return this.compiler.runtimeRead(this, node);
		if (this.compiler.staticRead) return this.loadConstant(this.compiler.staticRead(node), node);
		this.fail(node, 'Only local scalar variables and state.value can be read');
	}
	serialMember(name, node, read) {
		if (!['length', 'byteLength'].includes(name))
			this.fail(node, 'SerialBuffer supports only read-only length and byteLength properties, numeric indexing, and toString calls');
		const buffer = read(), result = this.register(node);
		this.emit(OP.BUFFER_LENGTH, result, buffer);
		return result;
	}
	writeTarget(node, value) {
		if (this.pure) this.fail(node, 'Reactive bindings cannot modify state or local variables');
		value = this.compiler.primitiveLanguage.boundary(this, node, value);
		const stateId = this.stateId(node);
		if (typeof stateId === 'object') { this.dynamicState(stateId, node, value); return; }
		if (stateId !== undefined) { this.emit(OP.STORE_STATE, value, stateId); return; }
		const reference=this.compiler.classes?.reference?.(this,node)??this.compiler.libraryLanguage?.reference(this,node);
		if(reference) {reference.set(value);return;}
		if (ts.isIdentifier(node)) {
			const local = this.local(node);
			if (local && local.mutable) {
				// A repeated literal owner may already occupy the destination.
				if (local.cell || local.register !== value)
					this.emit(local.cell ? OP.CELL_SET : OP.MOVE, local.register, value);
				this.compiler.classes?.storeReceiverTag(this, node);
				return;
			}
		}
		this.fail(node, 'Assignment requires a mutable local variable or state.value');
	}
	expression(node, primitiveKind = 0, skipPrimitive = false) {
		const previous=this.sourceNode;this.sourceNode=node;
		try {
			const read = this.loops.at(-1)?.tableRead;
			if (read?.node === node && !primitiveKind && !skipPrimitive)
				return this.compiler.collectionLanguage.cachedRead(this, read);
			return this.compileExpression(node, primitiveKind, skipPrimitive);
		} finally { this.sourceNode = previous; }
	}
	compileExpression(node, primitiveKind = 0, skipPrimitive = false) {
		const choice = this.ordinalComparisons?.get(node);
		if (choice) {
			const key = this.loadConstant({ primitive: 1, bits: String(choice.ordinal) }, node);
			const equal = this.compiler.primitiveLanguage.op(this, 1, 12, choice.index, key, node);
			if (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) return equal;
			const result = this.register(node);
			this.emit(OP.NOT, result, equal, 0, node);
			return result;
		}
		this.compiler.libraryLanguage?.checkMember(this, node);
		if (!skipPrimitive && this.compiler.machine) {
			const adapter = this.compiler.numericAdapters?.nodes.get(ts.skipParentheses(node));
			if (adapter) return this.compiler.numericAdapters.emit(this, node, adapter);
			const value = this.compiler.machine.expression(this, node);
			if (value !== undefined) return value;
		} else if (!skipPrimitive) {
			if (ts.isCallExpression(node)) this.compiler.primitiveLanguage.checkCall(node);
			const primitive = this.compiler.primitiveLanguage.expression(this, node, primitiveKind);
			if (primitive !== undefined) return primitive;
		}
		this.compiler.libraryLanguage?.checkAssertion(node);
		// An assertion never changes a value. Its operand keeps the machine
		// kind and conversions that the source report records for it.
		if (this.compiler.machine && (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) &&
			this.compiler.machine.report.kinds.has(node.expression)) return this.expression(node.expression);
		node = unwrapValue(node, true);
		if (ts.isNonNullExpression(node)) {
			// Optional built-in chains cache a receiver including its assertions.
			const cached = this.expressionValues?.get(unwrap(node));
			return cached ?? this.checkPresent(node, this.expression(node.expression));
		}
		const generated=this.compiler.generatorLanguage?.expression(this,node);if(generated!==undefined)return generated;
		const enumValue=this.compiler.enumLanguage?.read(this,node);if(enumValue!==undefined)return enumValue;
		const cached=this.expressionValues?.get(node);if(cached!==undefined)return cached;
		if (this.compiler.modulePropertyReads?.has(node)) return this.compiler.runtimeRead(this, node);
		if (ts.isOptionalChain(node) && !this.compiler.presentSteps.has(node)) return lowerChain(this.compiler.libraryLanguage, this, node);
		const collectionValue=this.compiler.collectionLanguage?.construct(this,node);
		if(collectionValue!==undefined)return collectionValue;
		const classValue=this.compiler.classes?.expression(this,node);
		if(classValue!==undefined) return classValue;
		const libraryValue=this.compiler.libraryLanguage?.expression(this,node);
		if(libraryValue!==undefined) return libraryValue;
		if (ts.isAwaitExpression(node) && this.compiler.asyncLanguage) return this.compiler.asyncLanguage.await(this, node);
		if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && this.compiler.asyncLanguage) return this.compiler.asyncLanguage.closure(this, node);
		if (ts.isNumericLiteral(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ||
			[ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(node.kind))
			return this.loadConstant(this.compiler.literal(node), node);
		if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) return this.checkMissing(node, this.readTarget(node));
		if (ts.isElementAccessExpression(node)) {
			const binaryMemory = this.compiler.bufferLanguage?.index(this, node);
			if (binaryMemory !== undefined) return binaryMemory;
			const accessor = this.compiler.classes?.accessorReference(this, node);
			if (accessor) return accessor.get();
			const property=this.compiler.libraryLanguage?.property(this,node);
			if(property!==undefined) return property;
			if(this.compiler.isNativeHandleType?.(this.compiler.checker.getTypeAtLocation(node.expression)))this.fail(node,'Computed calls or property access on SDK hardware handles are unsupported');
			if(ts.isIdentifier(node.expression)&&this.compiler.graph?.namespaces.has(this.compiler.resolveSymbol(node.expression)?.valueDeclaration))this.fail(node,'Computed access on a static SDK namespace is unsupported');
			if (!this.compiler.isSerialBufferType(this.compiler.checker.getTypeAtLocation(node.expression)) || !node.argumentExpression)
				this.fail(node, 'Indexed reads require a SerialBuffer and a numeric index');
			this.assertType(node.argumentExpression, 'number');
			const buffer = this.expression(node.expression), index = this.expression(node.argumentExpression);
			const read = () => { const result = this.register(node); this.emit(OP.BUFFER_GET, result, buffer, index); return result; };
			if (!optionalRead(node)) return read();
			const length = this.register(node);
			this.emit(OP.BUFFER_LENGTH, length, buffer);
			return optionalIndex(this, node, index, length, read);
		}
		if (ts.isNewExpression(node)) {
			const binaryMemory = this.compiler.bufferLanguage?.construct(this, node);
			if (binaryMemory !== undefined) return binaryMemory;
			const asynchronous = this.compiler.asyncLanguage?.construct(this, node);
			if (asynchronous !== undefined) return asynchronous;
			if (this.pure) this.fail(node, 'Reactive bindings cannot construct Error values');
			if (!this.compiler.isErrorConstructor(node.expression) || node.typeArguments?.length || (node.arguments?.length ?? 0) > 1 || node.arguments?.some(ts.isSpreadElement))
				this.fail(node, 'Only new Error() or new Error(string) is supported; aliases, subclasses and cause are unsupported');
			if (node.arguments?.length) this.assertType(node.arguments[0], 'string');
			const message = node.arguments?.length ? this.expression(node.arguments[0]) : this.loadConstant('', node);
			const result = this.register(node); this.emit(OP.NEW_ERROR, result, message); return result;
		}
		if (ts.isCallExpression(node) && this.compiler.nativeCall) return this.compiler.nativeCall(this, node);
		if (ts.isTemplateExpression(node)) {
			const literal = constantText(this.compiler, node);
			if (literal !== undefined) return this.loadConstant(literal, node);
			let result = node.head.text ? this.loadConstant(node.head.text, node) : undefined;
			for (const span of node.templateSpans) {
				const value = this.expression(span.expression), text = this.register(span);
				this.emit(OP.TEXT, text, value);
				if (result === undefined) result = text;
				else {
					const combined = this.register(span);
					this.emit(OP.ADD, combined, result, text); result = combined;
				}
				if (span.literal.text) {
					const tail = this.loadConstant(span.literal.text, span), full = this.register(span);
					this.emit(OP.ADD, full, result, tail); result = full;
				}
			}
			return result;
		}
		if (ts.isConditionalExpression(node)) {
			const only = this.compiler.machine?.typed?.choice(node) ?? this.compiler.resourceOptions.tlsChoice(node);
			if (only) {
				const result = this.register(node);
				this.emit(OP.MOVE, result, this.expression(only));
				return result;
			}
			const condition = this.condition(node.condition), result = this.register(node);
			const branch = this.emit(OP.JUMP_FALSE, condition);
			this.emit(OP.MOVE, result, this.expression(node.whenTrue));
			const end = this.emit(OP.JUMP); this.patch(branch);
			this.emit(OP.MOVE, result, this.expression(node.whenFalse)); this.patch(end); return result;
		}
		if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
			const op = node.operator;
			if ([ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(op)) {
				const binaryMemory = this.compiler.bufferLanguage?.update(this, node);
				if (binaryMemory !== undefined) return binaryMemory;
				const libraryUpdate=this.compiler.libraryLanguage?.update(this,node);
				if(libraryUpdate!==undefined) return libraryUpdate;
				this.assertType(node.operand, 'number');
				const old = this.checkPresent(node.operand, this.readTarget(unwrap(node.operand))), one = this.loadConstant(1, node), updated = this.register(node);
				this.emit(op === ts.SyntaxKind.PlusPlusToken ? OP.ADD : OP.SUB, updated, old, one);
				this.writeTarget(unwrap(node.operand), updated); return ts.isPostfixUnaryExpression(node) ? old : updated;
			}
			if(op===ts.SyntaxKind.TildeToken&&this.compiler.libraryLanguage) return this.compiler.libraryLanguage.op(this,VALUE.NOT,[this.expression(node.operand)],node,false);
			if (![ts.SyntaxKind.MinusToken, ts.SyntaxKind.PlusToken, ts.SyntaxKind.ExclamationToken].includes(op)) this.fail(node, 'Unsupported unary operator');
			if (op === ts.SyntaxKind.ExclamationToken && this.compiler.isStaticHandle?.(node.operand)) return this.loadConstant(false, node);
			if(op!==ts.SyntaxKind.ExclamationToken) this.assertType(node.operand,'number');
			const operand = op===ts.SyntaxKind.ExclamationToken?this.condition(node.operand):this.expression(node.operand);
			if (op === ts.SyntaxKind.PlusToken) return operand;
			const result = this.register(node); this.emit(op === ts.SyntaxKind.MinusToken ? OP.NEG : OP.NOT, result, operand); return result;
		}
		if (ts.isBinaryExpression(node)) return this.binary(node);
		this.fail(node, `Unsupported expression: ${ts.SyntaxKind[node.kind]}`);
	}
	// String concatenation accepts every numeric width. Format the original
	// scalar directly, after evaluating both expressions, so u64 never passes
	// through binary64 and side effects retain their source order.
	concatOperand(node, value) {
		if (!this.compiler.machine?.report.kinds.has(node)) return value;
		const text = this.register(node);
		this.emit(OP.TEXT, text, value);
		return text;
	}
	binary(node) {
		if (node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
			const literal = constantText(this.compiler, node);
			if (literal !== undefined) return this.loadConstant(literal, node);
		}
		const collectionValue=this.compiler.collectionLanguage?.binary(this,node);
		if(collectionValue!==undefined)return collectionValue;
		const binaryMemory = this.compiler.bufferLanguage?.binary(this, node);
		if (binaryMemory !== undefined) return binaryMemory;
		const classBinary=this.compiler.classes?.binary?.(this,node);
		if(classBinary!==undefined) return classBinary;
		const libraryBinary=this.compiler.libraryLanguage?.binary(this,node);
		if(libraryBinary!==undefined) return libraryBinary;
		const kind = node.operatorToken.kind;
		if (kind === ts.SyntaxKind.InstanceOfKeyword) {
			if (!this.compiler.isErrorConstructor(node.right)) this.fail(node, 'instanceof supports only the built-in Error constructor');
			this.compiler.assertRuntimeValue(node.left);
			const value = this.expression(node.left), result = this.register(node); this.emit(OP.IS_ERROR, result, value); return result;
		}
		if (kind === ts.SyntaxKind.EqualsToken) {
			// A runtime state index is evaluated before the assigned value, as in JavaScript.
			const target = unwrap(node.left), state = this.stateId(target);
			if (typeof state === 'object') { const position = this.stateIndex(state, target); this.stateIndexes.set(target, position); }
			const value = this.expression(node.right); this.writeTarget(target, value); return value;
		}
		const arithmetic = new Map([[ts.SyntaxKind.PlusToken, OP.ADD], [ts.SyntaxKind.MinusToken, OP.SUB],
			[ts.SyntaxKind.AsteriskToken, OP.MUL], [ts.SyntaxKind.SlashToken, OP.DIV], [ts.SyntaxKind.PercentToken, OP.MOD]]);
		const compound = new Map([[ts.SyntaxKind.PlusEqualsToken, OP.ADD], [ts.SyntaxKind.MinusEqualsToken, OP.SUB],
			[ts.SyntaxKind.AsteriskEqualsToken, OP.MUL], [ts.SyntaxKind.SlashEqualsToken, OP.DIV], [ts.SyntaxKind.PercentEqualsToken, OP.MOD]]);
		if ([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(kind)) {
			this.assertType(node.left, 'boolean'); this.assertType(node.right, 'boolean');
			const left = this.expression(node.left), result = this.register(node); this.emit(OP.MOVE, result, left);
			if (kind === ts.SyntaxKind.AmpersandAmpersandToken) {
				const end = this.emit(OP.JUMP_FALSE, left); this.emit(OP.MOVE, result, this.expression(node.right)); this.patch(end);
			} else {
				const rhs = this.emit(OP.JUMP_FALSE, left), end = this.emit(OP.JUMP); this.patch(rhs);
				this.emit(OP.MOVE, result, this.expression(node.right)); this.patch(end);
			}
			return result;
		}
		let opcode = arithmetic.get(kind) ?? compound.get(kind);
		const equality = kind === ts.SyntaxKind.EqualsEqualsEqualsToken || kind === ts.SyntaxKind.ExclamationEqualsEqualsToken;
		const reverse = kind === ts.SyntaxKind.GreaterThanToken || kind === ts.SyntaxKind.GreaterThanEqualsToken;
		if (equality) opcode = OP.EQ;
		else if ([ts.SyntaxKind.LessThanToken, ts.SyntaxKind.GreaterThanToken].includes(kind)) opcode = OP.LT;
		else if ([ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanEqualsToken].includes(kind)) opcode = OP.LE;
		if (opcode === undefined) this.fail(node, `Unsupported binary operator ${node.operatorToken.getText()}`);
		if (opcode !== OP.ADD && opcode !== OP.EQ) { this.assertType(node.left, 'number'); this.assertType(node.right, 'number'); }
		let left = this.expression(node.left), right = this.expression(node.right);
		if (opcode === OP.ADD && (this.compiler.checker.getTypeAtLocation(node).flags & ts.TypeFlags.StringLike)) {
			left = this.concatOperand(node.left, left);
			right = this.concatOperand(node.right, right);
		}
		const result = this.register(node);
		this.emit(opcode, result, reverse ? right : left, reverse ? left : right);
		if (compound.has(kind)) this.writeTarget(unwrap(node.left), result);
		if (kind === ts.SyntaxKind.ExclamationEqualsEqualsToken) { const inverted = this.register(node); this.emit(OP.NOT, inverted, result); return inverted; }
		return result;
	}
	block(node) { const statements=node.statements.filter(statement=>!isProjectedCatchStatement(statement)); this.scopes.push(new Map()); this.compiler.asyncLanguage?.prepareScope(this, statements); for (const statement of statements) this.statement(statement); this.scopes.pop(); }
	variable(declaration, constant) {
		if ((!ts.isIdentifier(declaration.name)||!declaration.initializer)&&this.compiler.libraryLanguage) {
			const value=declaration.initializer?this.expression(declaration.initializer):this.compiler.libraryLanguage.undefined(this,declaration);
			this.compiler.libraryLanguage.bindPattern(this,declaration.name,value,constant,declaration);return;
		}
		if (!ts.isIdentifier(declaration.name) || !declaration.initializer) this.fail(declaration, 'Local variables need a scalar initializer and simple name');
		if (constant && [this.compiler.moduleObjects, this.compiler.moduleLiterals].some(known => known?.has(this.compiler.resolveSymbol(declaration.name)))) return;
		if (constant && this.compiler.asyncLanguage?.bindLocalArrow(this, declaration)) return;
		if (constant && this.compiler.controlFlowLanguage?.bindStringChoice(this, declaration)) return;
		if (this.compiler.libraryLanguage?.typeTests.isOnlyAsked(declaration)) return;
		if (this.compiler.classes?.promoteModuleFields(this, declaration)) return;
		if (this.compiler.libraryLanguage?.promoteRecord(this, declaration)) return;
		if (constant && bindTemporary(this, declaration)) return;
		if (!this.local(declaration.name) && this.compiler.asyncLanguage?.captured.has(this.compiler.checker.getSymbolAtLocation(declaration.name))) {
			this.compiler.asyncLanguage.use(this, declaration);
			const register = this.register(declaration); this.emit(OP.CELL, register, 65535);
			this.bind(declaration.name, { register, cell: true, mutable: !constant });
		}
		this.compiler.primitiveLanguage.checkNumberBoundary(declaration.name, declaration.initializer);
		const kind = this.compiler.primitiveLanguage.kind(declaration.name);
		const value = this.expression(declaration.initializer, kind), local = this.local(declaration.name);
		if (local?.cell) { this.emit(OP.CELL_SET, local.register, value); return; }
		const register = this.register(declaration); this.emit(OP.MOVE, register, value);
		markVariable(this.compiler, this, declaration.name);
		const binding = { register, mutable: !constant };
		this.bind(declaration.name, binding);
		if (!this.fixedRegisters && this.compiler.localClassTags?.has(declaration))
			binding.classTag = this.compiler.classes.classTag(this, declaration.name, register, declaration);
		else if (!this.fixedRegisters && this.compiler.classTagAliases?.has(declaration))
			binding.classTag = this.local(declaration.initializer)?.classTag;
		if (!constant) this.compiler.classes?.storeReceiverTag(this, declaration);
	}
	variables(list) {
		if (!(list.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let))) this.fail(list, 'Use let or const for local variables');
		for (const declaration of list.declarations) this.variable(declaration, !!(list.flags & ts.NodeFlags.Const));
	}
	discardExpression(node) {
		node = unwrapValue(node, true);
		const assign = this.recordAssignments?.get(node);
		if (assign) return assign();
		if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) {
			this.discardExpression(node.left); this.discardExpression(node.right);
		} else this.expression(node);
	}
	// A return from an array callback takes its value to the loop.
	loopJump(loop, kind, value) {
		// Only leave finalizers entered inside this loop. A continue within a
		// loop enclosed by a try must not prematurely run that try's finally.
		const depth = kind === 'continues' ? loop.continueFinalizerDepth ?? loop.finalizerDepth : loop.finalizerDepth;
		const frame = this.finalizers.length > depth ? this.finalizers.at(-1) : undefined;
		if (!frame) {
			if (value !== undefined) this.emit(OP.MOVE, loop.returned, value);
			loop[kind].push(this.emit(OP.JUMP)); return;
		}
		this.leaveBody(frame, loop[kind], 3 + frame.exits.size, value, value => this.loopJump(loop, kind, value));
	}
	// Go to the cleanup of a protected body. `finish` leaves it afterwards.
	leaveBody(frame, key, tag, value, finish) {
		let exit = frame.exits.get(key);
		if (!exit) frame.exits.set(key, exit = { tag, finish, jumps: [], moves: [] });
		// Snapshot the value before cleanup can modify locals or state.
		if (value !== undefined) exit.moves.push(this.emit(OP.MOVE, exit.value ??= this.register(this.sourceNode), value));
		else frame.empty.push(this.instructions[this.emit(OP.CONST, frame.value, this.compiler.constant(null))]);
		frame.tags.push(this.instructions[this.emit(OP.CONST, frame.kind, this.compiler.constant(exit.tag))]);
		exit.jumps.push(this.emit(OP.JUMP));
	}
	iterationBindings(initializer) {
		if (!initializer || !ts.isVariableDeclarationList(initializer) || !(initializer.flags & ts.NodeFlags.Let)) return;
		for (const declaration of initializer.declarations) {
			const local = this.local(declaration.name);
			if (local?.cell) { const value = this.register(declaration); this.emit(OP.CELL_GET, value, local.register); this.emit(OP.CELL, local.register, value); }
		}
	}
	loop(node) {
		const isFor = ts.isForStatement(node), isDo = ts.isDoStatement(node);
		this.scopes.push(new Map());
		if (isFor && node.initializer) {
			if (ts.isVariableDeclarationList(node.initializer)) this.variables(node.initializer);
			else this.discardExpression(node.initializer);
		}
		// Initializer closures retain their own environment, independently of
		// the first iteration's condition and body.
		if (isFor) this.iterationBindings(node.initializer);
		const tableRead = this.compiler.collectionLanguage?.loopRead(this, node);
		const switchRead = this.compiler.controlFlowLanguage.loopSwitch(this, node);
		const start = this.instructions.length, condition = isFor ? node.condition : node.expression;
		let exit = !isDo && condition ? this.emit(OP.JUMP_FALSE, this.condition(condition)) : undefined;
		const loop = this.compiler.controlFlowLanguage.loopScope(this, node);
		if (tableRead) loop.tableRead = tableRead;
		if (switchRead) loop.switchRead = switchRead;
		this.loops.push(loop);
		this.statement(node.statement);
		this.loops.pop();
		for (const jump of loop.continues) this.patch(jump);
		// A classic for(let ...) creates a fresh lexical environment before its
		// increment. Previously queued closures retain the prior iteration cell.
		if (isFor) this.iterationBindings(node.initializer);
		if (isFor && node.incrementor) this.discardExpression(node.incrementor);
		if (isDo) exit = this.emit(OP.JUMP_FALSE, this.condition(condition));
		this.emit(OP.JUMP, 0, 0, start);
		if (exit !== undefined) this.patch(exit);
		for (const jump of loop.breaks) this.patch(jump);
		this.scopes.pop();
	}
	beginHandler(node, catchRegister) {
		if (this.tryDepth >= 32) this.fail(node, 'At most 32 nested protected regions are supported');
		if (this.compiler.handlers.length >= 4096) this.compiler.full(node, 'At most 4096 exception handlers are supported');
		const handler = { function: this.id, start: this.instructions.length, catchRegister };
		this.compiler.handlers.push(handler);
		this.tryDepth++;
		return handler;
	}
	tryCatch(node) {
		const variable = projectedCatchBinding(node.catchClause) ?? node.catchClause.variableDeclaration;
		const handler = this.beginHandler(node, this.register(node));
		this.block(node.tryBlock);
		this.tryDepth--;
		if (this.instructions.length === handler.start) this.loadConstant(null, node.tryBlock);
		handler.end = this.instructions.length;
		const done = this.live() ? this.emit(OP.JUMP) : undefined;
		handler.catchPC = this.instructions.length;
		this.scopes.push(new Map());
		if (variable) {
			if (this.compiler.asyncLanguage?.captured.has(this.compiler.checker.getSymbolAtLocation(variable.name))) {
				this.compiler.asyncLanguage.use(this, variable);
				const cell = this.register(variable); this.emit(OP.CELL, cell, handler.catchRegister);
				this.bind(variable.name, { register: cell, cell: true, mutable: true });
			} else this.bind(variable.name, { register: handler.catchRegister, mutable: true });
		}
		this.block(node.catchClause.block);
		if (this.instructions.length === handler.catchPC) this.loadConstant(null, node.catchClause);
		this.scopes.pop();
		if (done !== undefined) this.patch(done);
	}
	returnValue(value) {
		value = this.compiler.primitiveLanguage.convert(this, value, this.primitiveReturnKind, this.primitiveReturnNode ?? this.compiler.sourceFile);
		const frame = this.finalizers.at(-1);
		if (!frame) { this.emit(OP.RETURN, value); return; }
		this.leaveBody(frame, 'return', 2, value, value => this.returnValue(value));
	}
	tryFinally(node) {
		this.finallyRegion(node, () => {
			if (node.catchClause) this.tryCatch(node);
			else this.block(node.tryBlock);
		}, () => this.block(node.finallyBlock), { copied: true });
	}
	/**
	 * Run `cleanup` on every way out of `body`. With `abrupt`, it does nothing
	 * after a normal end. With `copied`, it does not read the tag. Then a small
	 * one gets a copy for each way out, so no state is kept and a returned
	 * value keeps its type. A larger one gets a copy for the normal end, and
	 * only the other ways out keep a state.
	 */
	finallyRegion(node, body, cleanup, { abrupt = false, copied = false } = {}) {
		// Completion tags: 0 = normal, 1 = throw, 2 = return, 3+ = loop exits.
		// Initialize both registers on every entry, before any exception edge.
		const frame = { kind: this.loadConstant(0, node), value: this.loadConstant(null, node), exits: new Map(), tags: [], empty: [] };
		// These instructions only keep that state, and some forms need none of it.
		const initial = this.instructions.slice(-2);
		const drop = instructions => { for (const instruction of instructions) (this.idleState ??= new Set()).add(instruction); };
		const handler = this.beginHandler(node, frame.value);
		this.finalizers.push(frame);
		body(frame);
		this.finalizers.pop();
		const done = this.instructions.length === handler.start || this.live() ? this.emit(OP.JUMP) : undefined;
		handler.end = this.instructions.length;
		this.tryDepth--;
		handler.catchPC = this.instructions.length;
		frame.tags.push(this.instructions[this.emit(OP.CONST, frame.kind, this.compiler.constant(1))]);
		const start = this.instructions.length, first = this.registers, exits = [...frame.exits.values()];
		// The cleanup body lies outside its own handlers and lexical scopes.
		// Its abrupt completions target only the enclosing handlers/finalizers.
		cleanup(frame);
		const separate = copied && this.copyable(start, first, exits.length + Number(done !== undefined));
		const copy = separate || copied && done !== undefined && this.copyable(start, first, 1);
		// The first cleanup serves the normal end and the last one an error.
		let ready = true, end;
		const next = error => { copy(error, ready); ready = false; };
		// The handler and each other way out write the state before its use.
		if (copy) drop(initial);
		if (copy && done !== undefined) {
			this.instructions[done][3] = start;
			next();
			if (this.live()) end = this.emit(OP.JUMP);
		}
		if (separate) {
			drop(frame.tags); drop(frame.empty);
			for (const { jumps, value, finish } of exits) {
				for (const jump of jumps) if (ready) this.instructions[jump][3] = start; else this.patch(jump);
				next();
				if (this.live()) finish(value);
			}
			if (!ready) handler.catchPC = this.instructions.length;
			next(true);
			if (this.live()) this.emit(OP.THROW, frame.value);
			if (end !== undefined) this.patch(end);
			return;
		}
		let shared = start;
		if (copy) {
			handler.catchPC = this.emit(OP.CONST, frame.kind, this.compiler.constant(1));
			shared = this.instructions.length;
			copy();
		} else drop(frame.empty);
		for (const { jumps, moves } of exits) {
			for (const jump of jumps) this.instructions[jump][3] = shared;
			for (const move of moves) this.instructions[move][1] = frame.value;
		}
		if (!copy && done !== undefined && !abrupt) this.instructions[done][3] = start;
		const isThrow = this.register(node);
		this.emit(OP.EQ, isThrow, frame.kind, this.loadConstant(1, node));
		const notThrown = this.emit(OP.JUMP_FALSE, isThrow);
		this.emit(OP.THROW, frame.value);
		this.patch(notThrown);
		for (const { tag, value, finish } of exits) {
			const matches = this.register(node);
			this.emit(OP.EQ, matches, frame.kind, this.loadConstant(tag, node));
			const next = this.emit(OP.JUMP_FALSE, matches);
			finish(value === undefined ? undefined : frame.value);
			this.patch(next);
		}
		if (done !== undefined && abrupt) this.patch(done);
		if (end !== undefined) this.patch(end);
	}
	/**
	 * A function that repeats the code from `start` on, or undefined if `count`
	 * copies are too large. Each copy has its own registers from `first` on, as
	 * if the source contained it. Two definitions of one register would keep
	 * the later passes from joining a text or a value with its use. Only the
	 * register of a caught error is the same in all copies. An error should
	 * not happen at all, so the allocator can place several values of its copy
	 * in one slot. With `original`, the way out uses the code at `start` itself.
	 */
	copyable(start, first, count) {
		const end = this.instructions.length, size = end - start, { compiler } = this;
		const handlers = compiler.handlers.filter(handler => handler.function === this.id && handler.start >= start);
		if (this.generator || size > 64 && count > 1 || size * count > 192 || compiler.handlers.length + handlers.length * count > 4096) return;
		if (compiler.copyCleanups === false || compiler.closedHelpers?.has(cleanupKey(compiler, this))) return;
		// A break, continue or return that leaves the cleanup has no target yet.
		// Its copy waits in the same list.
		const waiting = new Set([...this.loops, ...this.labels.map(label => label.target)].flatMap(scope => [scope.breaks, scope.continues ?? []]));
		const outer = this.finalizers.flatMap(frame => [...frame.exits.values()]);
		for (const exit of outer) waiting.add(exit.jumps).add(exit.moves);
		const pending = [...waiting].flatMap(list => list.filter(pc => pc >= start).map(pc => ({ list, pc })));
		const leaves = new Set(pending.map(({ pc }) => pc));
		const states = this.finalizers.flatMap(frame => [frame.tags, frame.empty]);
		let loops = false;
		for (const [i, [op, , , target]] of this.instructions.slice(start).entries()) {
			if (op !== OP.JUMP && op !== OP.JUMP_FALSE || leaves.has(start + i)) continue;
			// All integer versions of loops share one size limit, so a loop
			// gets one copy at most.
			loops ||= target <= start + i;
			if (target < start || loops && count > 1) return;
		}
		this.copiedCleanups = compiler.copiedCleanups = true;
		const code = this.instructions.slice(start), values = (this.scalarReads ?? []).filter(({ pc }) => pc >= start);
		const caught = new Set([...handlers.map(handler => handler.catchRegister), ...outer.map(exit => exit.value).filter(value => value !== undefined)]);
		// The class code can have used and freed registers far above these.
		const last = Math.max(first - 1, ...caught, ...values.map(({ value }) => value), ...code.flatMap(instruction => [...reads(instruction), ...writes(instruction)]));
		const seldom = from => { if (!loops) (this.errorCopies ??= []).push([from, from + last + 1 - first]); };
		const implicit = (this.implicitReturns ?? []).filter(pc => pc >= start);
		const positions = compiler.sourceMap?.positions.get(this.id), places = positions?.filter(({ pc }) => pc >= start);
		return (error, original) => {
			if (original) { if (error) seldom(first); return; }
			const shift = this.instructions.length - start, own = Math.max(this.registers, this.classRegisterHighWater ?? 0);
			if (start + shift + size > 65536) compiler.full(compiler.sourceFile, 'Function exceeds 65536 instructions');
			if (own + last + 1 - first >= MAX_VIRTUAL_REGISTERS) compiler.full(compiler.sourceFile, `Function exceeds ${MAX_VIRTUAL_REGISTERS} virtual registers`);
			const map = Uint32Array.from({ length: last + 1 }, (_, r) => r < first || caught.has(r) ? r : r + own - first);
			if (error) seldom(own);
			this.registers = own + last + 1 - first;
			const copied = code.map((instruction, i) => {
				const next = rename(instruction, map);
				if ((next[0] === OP.JUMP || next[0] === OP.JUMP_FALSE) && !leaves.has(start + i)) next[3] += shift;
				for (const list of states) if (list.includes(instruction)) list.push(next);
				if (this.inlineArgumentChecks?.has(instruction)) this.inlineArgumentChecks.add(next);
				if (this.idleState?.has(instruction)) this.idleState.add(next);
				return followTable(compiler, instruction, next);
			});
			this.instructions.push(...copied);
			for (const { list, pc } of pending) list.push(pc + shift);
			for (const { op, pc, value, rep } of values) this.scalarReads.push({ value: map[value], rep, pc: pc + shift, op: copied[code.indexOf(op)] });
			for (const pc of implicit) this.implicitReturns.push(pc + shift);
			for (const place of places ?? []) positions.push({ ...place, pc: place.pc + shift });
			for (const handler of handlers)
				compiler.handlers.push({ ...handler, start: handler.start + shift, end: handler.end + shift, catchPC: handler.catchPC + shift });
		};
	}
	statement(node) {
		const previous=this.sourceNode;this.sourceNode=node;
		try{return this.compileStatement(node);}finally{this.sourceNode=previous;}
	}
	compileStatement(node) {
		if(ts.isEnumDeclaration(node)){this.compiler.enumLanguage.declaration(this,node);return;}
		if(ts.isFunctionDeclaration(node)) {

			if(!ts.isBlock(node.parent)&&!ts.isCaseClause(node.parent)&&!ts.isDefaultClause(node.parent)&&!ts.isSourceFile(node.parent))this.fail(node,'Function declarations require a lexical block');
			return;
		}
		if(this.compiler.controlFlowLanguage?.statement(this,node))return;
		if(ts.isClassDeclaration(node)&&this.compiler.classes){this.compiler.classes.declaration(this,node);return;}
		if (ts.isBlock(node)) { this.block(node); return; }
		if (ts.isThrowStatement(node)) {
			if (this.pure) this.fail(node, 'Reactive bindings cannot throw');
			this.compiler.assertRuntimeValue(node.expression);
			this.emit(OP.THROW, this.expression(node.expression)); return;
		}
		if (ts.isTryStatement(node)) {
			if (this.pure) this.fail(node, 'Reactive bindings cannot handle exceptions');
			if (node.finallyBlock) this.tryFinally(node);
			else if (node.catchClause) this.tryCatch(node);
			else this.fail(node, 'try requires a catch or finally clause');
			return;
		}
		if (ts.isExpressionStatement(node)) { this.discardExpression(node.expression); return; }
		const inline = ts.isReturnStatement(node) && this.inlineBodies?.at(-1);
		if (inline) {
			// The body of an array callback returns to the loop around it.
			const { loop, last } = inline;
			let value;
			if (loop.returned !== undefined) value = node.expression ? this.expression(node.expression) : this.loadConstant(undefined, node);
			else if (node.expression) this.discardExpression(node.expression);
			if (node !== last) this.loopJump(loop, 'continues', value);
			else if (value !== undefined) this.emit(OP.MOVE, loop.returned, value);
			return;
		}
		if (ts.isReturnStatement(node)) {
			if (node.expression && this.primitiveNumberReturn && this.compiler.primitiveLanguage.kind(node.expression)) this.fail(node.expression, 'Use Number(value) explicitly when returning an ordinary number');
			this.returnValue(node.expression ? this.expression(node.expression, this.primitiveReturnKind) : this.implicitReturnValue(node)); return;
		}
		if (ts.isEmptyStatement(node)) return;
		if (ts.isVariableStatement(node)) {
			this.variables(node.declarationList);
			return;
		}
		if (ts.isIfStatement(node)) {
			const selected = this.compiler.typeFlow.selectedBranches.get(node);
			if (selected !== undefined) {
				if (selected) this.statement(selected);
				return;
			}
			const condition = this.condition(node.expression), branch = this.emit(OP.JUMP_FALSE, condition);
			this.statement(node.thenStatement);
			const end = node.elseStatement && this.live() ? this.emit(OP.JUMP) : undefined;
			this.patch(branch);
			if (node.elseStatement) this.statement(node.elseStatement);
			if (end !== undefined) this.patch(end);
			return;
		}
		if (ts.isForStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)) { this.loop(node); return; }
		this.fail(node, `Unsupported statement: ${ts.SyntaxKind[node.kind]}`);
	}
}

function unwrap(node) { return unwrapValue(node); }

function jsxText(text) {
	const lines = text.replace(/\r/g, '').split('\n');
	const result = [];
	for (let index = 0; index < lines.length; index++) {
		let line = lines[index].replace(/\t/g, ' ');
		if (index !== 0) line = line.trimStart();
		if (index !== lines.length - 1) line = line.trimEnd();
		if (line) result.push(line);
	}
	return result.join(' ');
}

function decodeEntities(text, node, compiler) {
	const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
	return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]+);/gi, (match, entity) => {
		if (Object.hasOwn(entities, entity)) return entities[entity];
		if (entity.startsWith('#')) {
			const code = /^#x/i.test(entity) ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
			if (code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) return String.fromCodePoint(code);
		}
		compiler.fail(node, `Unsupported JSX entity ${match}`);
	});
}
