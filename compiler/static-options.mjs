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

	constructor(compiler, root) {
		this.compiler = compiler;
		const { graph, sdk } = compiler;
		if (!sdk.staticOptions.size) return;
		const files = graph.files.filter(file => !inSdkDirectory(root, file.fileName));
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
		const fields = [], selectors = [];
		for (const prop of object.properties) {
			if (ts.isSpreadAssignment(prop) || ts.isComputedPropertyName(prop.name))
				c.fail(prop, 'Use named options for static SDK resources');
			const key = prop.name.text;
			if (!Object.hasOwn(binding.resources, key)) continue;
			if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop))
				c.fail(prop, 'Expected a static resource handle');
			const expr = unwrap(prop.initializer ?? prop.name);
			fields.push(prop);
			if (key === binding.disabled?.option && constant(c, expr).kind === ts.SyntaxKind.FalseKeyword)
				c.graph.callTargets.set(target, binding.silent);
			else selectors.push({ expr, kind: binding.resources[key] });
		}
		if (!fields.length) return;
		if (binding.required && !selectors.some(item => item.kind === binding.resources[binding.required]))
			c.fail(argument, binding.export + ' requires an explicit ' + binding.required + ' when selecting endpoints');
		if (symbol) {
			if (!uses.has(symbol)) uses.set(symbol, new Set([decl.name]));
			uses.get(symbol).add(argument);
		}
		const prior = removed.get(object);
		if (prior && (prior.size !== fields.length || fields.some(field => !prior.has(field))))
			c.fail(argument, 'Incompatible static SDK options');
		removed.set(object, new Set(fields));
		this.calls.set(node, { selectors });
	}

	bind(node) {
		const call = this.calls.get(node);
		if (!call) return;
		const c = this.compiler;
		for (const kind of call.defaults ?? []) this.defaults.add(kind);
		for (const { expr, kind } of call.selectors ?? []) {
			const handle = c.staticValue(expr);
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
