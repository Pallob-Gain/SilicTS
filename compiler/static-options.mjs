// SilicTS static SDK options. Project license not selected.
import ts from 'typescript';
import { isDeepStrictEqual } from 'node:util';
import { unwrapValue as unwrap } from './library.mjs';
import { inSdkDirectory } from './sdk-selection.mjs';
import { audioConfiguration } from '../hardware/audio.mjs';

function constant(c, expr) {
	const seen = new Set();
	while (expr && ts.isIdentifier(expr) && !seen.has(expr)) {
		seen.add(expr);
		const decl = c.resolveSymbol(expr)?.valueDeclaration;
		if (!decl || !ts.isVariableDeclaration(decl) || !(decl.parent.flags & ts.NodeFlags.Const) || !decl.initializer) break;
		expr = unwrap(decl.initializer);
	}
	return expr;
}

// Resolve selectors before reachability and closure analysis. Only a call
// that survives lowering can reserve an endpoint. The remaining options
// (e.g. volume and progress callbacks) keep ordinary evaluation order.
export class StaticOptions {
	calls = new WeakMap();
	selected = new Map();
	defaults = new Set();
	// Calls with a live SDK controller keep a runtime value, while their
	// original options remain available only for static hardware validation.
	live = new WeakMap();

	constructor(compiler, root) {
		this.compiler = compiler;
		const { graph, sdk } = compiler;
		if (!sdk.staticOptions.size) return;
		const files = graph.files.filter(file => !inSdkDirectory(root, file.fileName));
		if ([...sdk.resources.values()].some(binding => binding.runtimeOption)) this.controllers(files);
		const removed = new Map(), uses = new Map();
		const visit = node => {
			if (ts.isCallExpression(node)) {
				const target = unwrap(node.expression);
				const binding = sdk.staticOptions.get(graph.functionDeclaration(target));
				if (binding) this.prepare(node, target, binding, removed, uses);
				else {
					const indirect = sdk.staticOptions.get(compiler.checker.getResolvedSignature(node)?.declaration);
					if (indirect && node.arguments[indirect.argument])
						compiler.fail(node, 'Call the SDK function directly when passing endpoint options');
				}
			}
			ts.forEachChild(node, visit);
		};
		for (const file of files) visit(file);
		// A const object could still be mutated or observed by another use.
		// Erasure is safe only when all references are options arguments.
		if (uses.size) {
			const check = node => {
				if (ts.isIdentifier(node)) {
					const refs = uses.get(compiler.resolveSymbol(node));
					if (refs && !refs.has(node)) compiler.fail(node, 'Use static endpoint options only as SDK call arguments');
				}
				ts.forEachChild(node, check);
			};
			for (const file of files) check(file);
		}
		for (const [object, fields] of removed) {
			const props = object.properties;
			object.properties = ts.setTextRange(ts.factory.createNodeArray(props.filter(p => !fields.has(p))), props);
		}
	}

	controllers(files) {
		const c = this.compiler;
		const used = new Set(), candidates = new Map();
		const visit = node => {
			if (ts.isCallExpression(node)) {
				const binding = c.resourceCall(node);
				if (binding?.runtimeOption) candidates.set(node, binding);
				// Calling a helper with the speaker also needs a live value.
				// Endpoint selectors live inside SDK options objects instead.
				for (const arg of node.arguments) {
					const setup = constant(c, unwrap(arg));
					if (ts.isCallExpression(setup)) used.add(setup);
				}
			}
			if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
				const setup = constant(c, unwrap(node.expression));
				if (ts.isCallExpression(setup)) used.add(setup);
			}
			ts.forEachChild(node, visit);
		};
		for (const file of files) visit(file);
		for (const [node, binding] of candidates) {
			const options = node.arguments.length && constant(c, unwrap(node.arguments[0]));
			const fields = options && ts.isObjectLiteralExpression(options)
				? options.properties.filter(p => p.name?.text === binding.runtimeOption) : [];
			if (!fields.length && !used.has(node)) continue;
			if (node.arguments.length > 1 || node.typeArguments?.length || (options && !ts.isObjectLiteralExpression(options)))
				c.fail(node, 'Resource setup requires a static options object');
			// Preserve the original source nodes for type flow. The runtime
			// factory sees only the level, never a driver, pin or bus.
			this.live.set(node, { binding, setup: node, args: node.arguments });
			if (fields.length) {
				const level = ts.factory.updateObjectLiteralExpression(options, fields);
				level.parent = node;
				node.arguments = ts.setTextRange(ts.factory.createNodeArray([level]), node.arguments);
			} else node.arguments = ts.setTextRange(ts.factory.createNodeArray(), node.arguments);
		}
	}

	prepare(node, target, binding, removed, uses) {
		const c = this.compiler;
		this.calls.set(node, { defaults: Object.values(binding.resources) });
		const argument = unwrap(node.arguments[binding.argument]);
		if (!argument) return;
		const symbol = ts.isIdentifier(argument) && c.resolveSymbol(argument);
		const decl = symbol?.valueDeclaration;
		const object = decl && ts.isVariableDeclaration(decl) && (decl.parent.flags & ts.NodeFlags.Const)
			? unwrap(decl.initializer) : argument;
		if (!object || !ts.isObjectLiteralExpression(object)) {
			const type = c.checker.getTypeAtLocation(argument);
			if ((type.isUnion() ? type.types : [type]).some(t => Object.keys(binding.resources).some(key => t.getProperty(key))))
				c.fail(argument, 'Audio endpoints require a static options object');
			return;
		}
		const fields = [], selectors = [], erase = [];
		for (const prop of object.properties) {
			if (ts.isSpreadAssignment(prop) || ts.isComputedPropertyName(prop.name))
				c.fail(prop, 'Use named options for static SDK resources');
			const key = prop.name.text;
			if (!Object.hasOwn(binding.resources, key)) continue;
			if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop))
				c.fail(prop, 'Expected a static resource handle');
			const expr = unwrap(prop.initializer ?? prop.name);
			fields.push(prop);
			const setup = constant(c, expr);
			const live = this.live.get(setup);
			if (!live) erase.push(prop);
			if (key === binding.disabled?.option && setup.kind === ts.SyntaxKind.FalseKeyword)
				c.graph.callTargets.set(target, binding.silent);
			else selectors.push({ expr, kind: binding.resources[key], live });
		}
		if (!fields.length) return;
		if (binding.required && !selectors.some(item => item.kind === binding.resources[binding.required]))
			c.fail(argument, binding.export + ' requires an explicit ' + binding.required + ' when selecting endpoints');
		if (symbol) {
			if (!uses.has(symbol)) uses.set(symbol, new Set([decl.name]));
			uses.get(symbol).add(argument);
		}
		const prior = removed.get(object);
		if (prior && (prior.size !== erase.length || erase.some(field => !prior.has(field))))
			c.fail(argument, 'Incompatible static SDK options');
		removed.set(object, new Set(erase));
		this.calls.set(node, { selectors });
	}

	// Only omit the platform root bundle when every direct caller supplies a
	// string. Unknown calls, spreads, mutable options and mixed use keep both
	// paths. Never use the presence of a TS annotation to select a trust store.
	tlsChoice(node) {
		const c = this.compiler, test = node.condition;
		if (!ts.isBinaryExpression(test) || test.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken ||
			!ts.isIdentifier(test.right) || test.right.text !== 'undefined' || !ts.isIdentifier(test.left) ||
			node.getSourceFile() !== c.sdkSource(c.sourceModules['@uvm/tls'])) return;
		const connect = ts.findAncestor(node, ts.isFunctionDeclaration);
		if (connect?.name?.text !== 'connect' || this.caParameter(test.left) !== connect) return;

		const explicit = (fn, forward) => {
			const calls = c.asyncLanguage.directCalls.functions.get(fn);
			return calls?.length && calls.every(call => {
				const options = unwrap(call.arguments[0]);
				if (!options || !ts.isObjectLiteralExpression(options)) return false;
				let ca;
				for (const field of options.properties) {
					if (ts.isSpreadAssignment(field) || ts.isComputedPropertyName(field.name)) return false;
					if (field.name.text !== 'ca') continue;
					if (ca || !(ts.isPropertyAssignment(field) || ts.isShorthandPropertyAssignment(field))) return false;
					ca = unwrap(field.initializer ?? field.name);
				}
				if (!ca) return false;
				if (ts.isStringLiteralLike(ca) || ts.isIdentifier(ca) && typeof c.moduleLiterals.get(c.resolveSymbol(ca)) === 'string') return true;
				// HTTPS and WSS forward a const copy of their own options.ca.
				const wrapper = forward && this.caParameter(ca);
				return wrapper && ['@uvm/https/client', '@uvm/https/stream', '@uvm/websocket/client'].some(
					id => c.sdkSource(c.sourceModules[id]) === wrapper.getSourceFile()) && explicit(wrapper, false);
			});
		};
		if (explicit(connect, true)) return node.whenFalse;
	}

	caParameter(value) {
		if (!ts.isIdentifier(value)) return;
		const c = this.compiler, decl = c.resolveSymbol(value)?.valueDeclaration;
		if (!decl || !ts.isVariableDeclaration(decl) || !(decl.parent.flags & ts.NodeFlags.Const)) return;
		const read = decl.initializer;
		if (!read || !ts.isPropertyAccessExpression(read) || read.name.text !== 'ca' || !ts.isIdentifier(read.expression)) return;
		const parameter = c.resolveSymbol(read.expression)?.valueDeclaration;
		if (parameter && ts.isParameter(parameter) && ts.isFunctionDeclaration(parameter.parent) &&
			parameter.parent.parameters[0] === parameter) return parameter.parent;
	}

	bind(node) {
		const call = this.calls.get(node);
		const c = this.compiler;
		const controller = this.live.get(node);
		if (controller) c.createResource(controller.binding, node, controller.args);
		if (!call) return;
		for (const kind of call.defaults ?? []) this.defaults.add(kind);
		for (const { expr, kind, live } of call.selectors ?? []) {
			const handle = live ? c.createResource(live.binding, live.setup, live.args) : c.staticValue(expr);
			if (!c.sdk.resource(handle, kind)) c.fail(expr, 'Expected a static ' + kind + ' handle');
			const config = c.sdk.record(handle);
			if (this.selected.has(kind) && !isDeepStrictEqual(this.selected.get(kind), config))
				c.fail(expr, 'Only one ' + kind + ' endpoint can be selected per application');
			this.selected.set(kind, config);
		}
	}

	audio() {
		const { profile, hardwareRequirements } = this.compiler;
		if (!this.selected.size || !hardwareRequirements.has('audio')) return null;
		// One physical codec per firmware. An implicit call must never be
		// redirected to different pins by an explicit call elsewhere.
		const board = profile.defaultAudio;
		const tx = this.defaults.has('audioOutput') && board?.speaker;
		const rx = this.defaults.has('audioInput') && board?.microphone;
		const output = this.selected.get('audioOutput') ?? (tx ? {} : null);
		const input = this.selected.get('audioInput') ?? (rx ? {} : null);
		const active = audioConfiguration(profile, output, input);
		if (this.defaults.size) {
			if (!board) throw new Error('No defaultAudio configuration. Specify the endpoint at every audio call');
			const expected = audioConfiguration(profile, tx ? {} : null, rx ? {} : null);
			if (!expected || !isDeepStrictEqual(active.control, expected.control) || active.driver !== expected.driver ||
				Object.entries(expected.i2s).some(([key, value]) => value !== null && active.i2s[key] !== value) ||
				(tx && !isDeepStrictEqual(active.amplifier, expected.amplifier)))
				throw new Error('Conflicting default and explicit audio wiring. Use the same endpoints at every call');
		}
		return active;
	}
}
