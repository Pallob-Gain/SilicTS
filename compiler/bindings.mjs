// uVM SDK binding and static resource registry. Project license not yet selected.
// Only repository-owned SDK descriptors run here; application source is never evaluated.
import path from 'node:path';
import fs from 'node:fs';
import ts from 'typescript';
import { resolvePort } from '../hardware/cores.mjs';
import { OP } from './bytecode.mjs';

export class BindingRegistry {
	natives = new Map();
	nativeMethods = new Map();
	resources = new Map();
	staticOptions = new Map();
	methods = new Map();
	callbacks = new Map();
	nativeTypes = new Map();
	nativeSources = new Set();
	records = Object.create(null);
	#issued = new WeakMap();
	#chip;
	constructor(program, checker, { natives, resources, staticOptions = [], methods, callbacks, nativeProjections }, chip = 'desktop') {
		this.#chip = chip;
		const resolve = symbol => symbol?.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
		const verifiedSources = new Set();
		const sourceFor = descriptor => {
			const source = program.getSourceFile(descriptor.source);
			if (source && !verifiedSources.has(source)) {
				// A preview projection must match both the original on disk and
				// the exact generated declaration seen by TypeScript.
				const raw = fs.readFileSync(descriptor.source, 'utf8');
				const projection = nativeProjections?.get(descriptor.source);
				if (projection ? projection.original !== raw || projection.text !== source.text : source.text !== raw)
					throw new Error('Native binding source contents were replaced: ' + descriptor.source);
				verifiedSources.add(source);
			}
			return source;
		};
		const requireSource = (symbol, source) => {
			const foreign = symbol?.declarations?.find(node => node.getSourceFile() !== source);
			if (foreign) {
				const file = foreign.getSourceFile(), position = file.getLineAndCharacterOfPosition(foreign.getStart(file));
				throw new Error(file.fileName + ':' + (position.line + 1) + ':' + (position.character + 1) +
					': Application declarations cannot augment native binding contracts');
			}
			return symbol;
		};
		const exported = descriptor => {
			const source = sourceFor(descriptor);
			const module = source && checker.getSymbolAtLocation(source);
			return requireSource(resolve(module && checker.getExportsOfModule(module).find(symbol => symbol.name === descriptor.export)), source);
		};
		const member = descriptor => {
			const source = sourceFor(descriptor);
			const declaration = source?.statements.find(node => ts.isInterfaceDeclaration(node) && node.name.text === descriptor.type);
			if (!declaration) return {};
			const type = checker.getTypeAtLocation(declaration);
			return { type: requireSource(type.getSymbol(), source),
				member: descriptor.member ? requireSource(type.getProperty(descriptor.member), source) : undefined };
		};
		for (const binding of natives) {
			if (binding.hardware && (!Array.isArray(binding.hardware) || binding.hardware.some(key => typeof key !== 'string' || !key)))
				throw new Error('Native hardware requirements must be an array of metadata field names');
			if (binding.options && (!Array.isArray(binding.options) || binding.options.length !== binding.parameters.length ||
				binding.options.some(key => typeof key !== 'string') || new Set(binding.options).size !== binding.options.length))
				throw new Error('Native options projection must name one unique field for each parameter');
			this.nativeSources.add(path.resolve(binding.source));
			const symbol = exported(binding);
			if (symbol) this.natives.set(symbol, binding);
			for (const descriptor of binding.handles ?? []) {
				const found = member(descriptor);
				if (!found.type) continue;
				const existing = this.nativeTypes.get(found.type);
				if (!descriptor.kind || (existing && existing !== descriptor.kind)) throw new Error('Conflicting native handle type declaration');
				this.nativeTypes.set(found.type, descriptor.kind);
			}
			for (const descriptor of binding.methods ?? []) {
				const found = member(descriptor);
				if (found.type && !descriptor.receiverProperty) {
					const kind = binding.parameters[0], existing = this.nativeTypes.get(found.type);
					if (!kind || (existing && existing !== kind)) throw new Error('Conflicting native handle type declaration');
					this.nativeTypes.set(found.type, kind);
				}
				if (Object.hasOwn(descriptor, 'receiverProperty') || Object.hasOwn(descriptor, 'projection') || Object.hasOwn(descriptor, 'argumentCount')) {
					const { receiverProperty, argumentCount, projection } = descriptor;
					const validConstant = entry => entry !== null && typeof entry === 'object' && !Array.isArray(entry) &&
						Object.keys(entry).length === 1 && Object.hasOwn(entry, 'constant') &&
						typeof entry.constant === 'number' && Number.isFinite(entry.constant);
					if (typeof receiverProperty !== 'string' || !receiverProperty ||
						!Number.isInteger(argumentCount) || argumentCount < 0 || argumentCount > 31 ||
						!Array.isArray(binding.parameters) || binding.parameters.length < 1 || binding.parameters.length > 32 ||
						!Array.isArray(projection) || projection.length !== binding.parameters.length ||
						projection.filter(entry => entry === 'receiver').length !== 1 ||
						Array.from(projection).some((entry, index) => entry === 'receiver'
							? !(binding.handles ?? []).some(handle => handle.kind === binding.parameters[index])
							: binding.parameters[index] !== 'number' || !(typeof entry === 'number'
								? Number.isInteger(entry) && entry >= 0 && entry < argumentCount : validConstant(entry))))
						throw new Error('Invalid native method projection');
				}
				if (found.member) this.nativeMethods.set(found.member, descriptor.receiverProperty ? { ...binding, ...descriptor } : binding);
			}
		}
		for (const binding of staticOptions) {
			const declaration = exported(binding)?.valueDeclaration;
			if (!declaration) continue;
			const silent = binding.disabled && exported({ ...binding, export: binding.disabled.export })?.valueDeclaration;
			if (binding.disabled && !silent) throw new Error('Missing SDK alternative for ' + binding.export);
			this.staticOptions.set(declaration, { ...binding, silent });
		}
		for (const binding of resources) {
			if (!binding.runtimeOption) this.nativeSources.add(path.resolve(binding.source));
			const symbol = exported(binding);
			if (symbol) this.resources.set(symbol, binding);
			if (!Object.hasOwn(this.records, binding.collection)) this.records[binding.collection] = binding.singleton ? null : [];
		}
		for (const [bindings, table] of [[methods, this.methods], [callbacks, this.callbacks]]) {
			for (const binding of bindings) {
				if (table === this.methods) {
					if (binding.configuration) {
						const { collection, field } = binding.configuration;
						if (!Array.isArray(binding.parameters) || binding.parameters.length || binding.opcode !== undefined ||
							!['number', 'string', 'boolean'].includes(binding.result) || typeof field !== 'string' || !field ||
							!resources.some(resource => resource.collection === collection && resource.handleKind === binding.handleKind))
							throw new Error(`Invalid SDK configuration query ${binding.member}: expected a zero-argument scalar projection of its resource collection`);
					} else {
						// This ABI has two static resource instruction layouts: a value
						// result with no arguments, or one argument with a void result.
						// Reject other layouts rather than silently dropping arguments.
						const arity = binding.result === 'void' ? 1 : 0;
						if (!Array.isArray(binding.parameters) || binding.parameters.length !== arity || !Object.hasOwn(OP, binding.opcode))
							throw new Error(`Invalid SDK static binding ${binding.member}: resource instructions require zero arguments for a value result or one argument for void, and a known opcode`);
					}
				}
				const found = member(binding);
				if (found.member) table.set(found.member, binding);
			}
		}
	}
	isHandle(value) { return value !== null && typeof value === 'object' && this.#issued.has(value); }
	kind(value) { return this.isHandle(value) ? this.#issued.get(value).kind : undefined; }
	resource(value, expectedKind) {
		const issued = this.isHandle(value) ? this.#issued.get(value) : undefined;
		return issued && (expectedKind === undefined || issued.kind === expectedKind) ? issued.metadata : undefined;
	}
	record(value) { return this.isHandle(value) ? this.#issued.get(value).record : undefined; }
	materialization(value) { return this.isHandle(value) ? this.#issued.get(value).materialize : undefined; }
	open(binding, value) {
		const collection = this.records[binding.collection];
		if (binding.singleton && collection !== null) throw new Error(binding.duplicateMessage ?? 'Only one resource of this kind is supported');
		if (!binding.singleton && !Array.isArray(collection)) throw new Error('Invalid SDK resource collection');
		const context = Object.freeze({
			resource: (value, kind) => this.resource(value, kind),
			port: (kind, name) => resolvePort(this.#chip, kind, name),
		});
		const record = binding.configure(value, context);
		if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('SDK resource configuration must produce a descriptor');
		const index = binding.singleton ? 0 : collection.length;
		const metadata = Object.freeze({ ...binding.handle, index });
		const handle = Object.freeze(Object.create(null));
		this.#issued.set(handle, { kind: binding.handleKind, metadata, record, materialize: binding.materialize });
		if (binding.singleton) this.records[binding.collection] = record;
		else collection.push(record);
		return handle;
	}
}
