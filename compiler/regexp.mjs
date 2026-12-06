// SilicTS build-time regular-expression compiler. Project license not selected.
import ts from 'typescript';
import { OP } from './bytecode.mjs';

export const REGEXP = Object.freeze({ NEW: 192, TEST: 193, EXEC: 194, GET: 195, SET: 196, MATCH: 200, SEARCH: 201, REPLACE: 202, SPLIT: 203, PLAN: 204, ARGS: 205, APPEND: 206, FINISH: 207 });
export const REGEXP_LIMITS = Object.freeze({ source: 4096, states: 256, captures: 8, ranges: 4096 });
const FLAG = { g: 1, i: 2, m: 4, s: 8, y: 16 };
const CODE = { MATCH: 0, CHAR: 1, SPLIT: 2, SAVE: 3, CLEAR: 4, START: 5, END: 6, WORD: 7, NOT_WORD: 8 };
const classCache = new Map();
const unwrap = node => {
	while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node))) node = node.expression;
	return node;
};

// Character sets (including legacy /i canonicalization) are resolved by the
// build host. The MCU receives only sorted UTF-16 ranges, never this parser or
// Unicode case-folding tables. A class is a single character atom, so this
// build-time enumeration cannot invoke an application's ambiguous quantifiers.
function characterRanges(atom, ignoreCase) {
	const key = `${ignoreCase ? 'i' : ''}:${atom}`;
	if (classCache.has(key)) return classCache.get(key);
	const expression = new RegExp(`^(?:${atom})$`, ignoreCase ? 'i' : '');
	const ranges = [];
	let start = -1;
	for (let unit = 0; unit <= 0x10000; unit++) {
		const matches = unit < 0x10000 && expression.test(String.fromCharCode(unit));
		if (matches && start < 0) start = unit;
		if (!matches && start >= 0) { ranges.push([start, unit - 1]); start = -1; }
	}
	if (classCache.size >= 256) classCache.delete(classCache.keys().next().value);
	classCache.set(key, ranges);
	return ranges;
}
function nullable(node) {
	if (node.kind === 'char') return false;
	if (node.kind === 'sequence') return node.children.every(nullable);
	if (node.kind === 'alternative') return node.children.some(nullable);
	if (node.kind === 'group') return nullable(node.child);
	if (node.kind === 'repeat') return node.min === 0 || nullable(node.child);
	return true;
}
function capturesWithin(node, output = []) {
	if (node.kind === 'group') { output.push(node.group); capturesWithin(node.child, output); }
	else if (node.child) capturesWithin(node.child, output);
	else if (node.children) node.children.forEach(child => capturesWithin(child, output));
	return output;
}
class Parser {
	constructor(pattern, flags) { this.pattern = pattern; this.flags = flags; this.index = 0; this.captures = 0; this.depth = 0; }
	error(message) { throw new Error(`RegExp at pattern offset ${this.index}: ${message}`); }
	parse() { const node = this.alternative(); if (this.index !== this.pattern.length) this.error('unexpected closing parenthesis'); return node; }
	alternative() {
		const children = [this.sequence()];
		while (this.pattern[this.index] === '|') { this.index++; children.push(this.sequence()); }
		return children.length === 1 ? children[0] : { kind: 'alternative', children };
	}
	sequence() {
		const children = [];
		while (this.index < this.pattern.length && !')|'.includes(this.pattern[this.index])) children.push(this.term());
		return { kind: 'sequence', children };
	}
	term() {
		let child = this.atom();
		const start = this.index, character = this.pattern[this.index];
		let min, max;
		if (character === '*') { min = 0; max = Infinity; this.index++; }
		else if (character === '+') { min = 1; max = Infinity; this.index++; }
		else if (character === '?') { min = 0; max = 1; this.index++; }
		else if (character === '{') {
			const match = /^\{(\d+)(?:(,)(\d*))?\}/.exec(this.pattern.slice(this.index));
			if (!match) this.error('literal braces must be escaped');
			min = Number(match[1]); max = match[2] ? (match[3] ? Number(match[3]) : Infinity) : min;
			this.index += match[0].length;
		}
		if (this.index === start) return child;
		if (child.kind === 'assertion') this.error('quantified assertions are unsupported');
		if (min > max || min > REGEXP_LIMITS.states || (max !== Infinity && max > REGEXP_LIMITS.states)) this.error('repetition exceeds the bounded compiled-program limit');
		let greedy = true;
		if (this.pattern[this.index] === '?') { greedy = false; this.index++; }
		if (max > min && nullable(child)) this.error('variable repetition of an expression that can match empty text is unsupported');
		return { kind: 'repeat', child, min, max, greedy };
	}
	atom() {
		const character = this.pattern[this.index++];
		if (character === '(') {
			if (++this.depth > 32) this.error('group nesting exceeds 32');
			let group = 0;
			if (this.pattern[this.index] === '?') {
				if (this.pattern[this.index + 1] !== ':') this.error('lookaround, named captures and inline modifiers are unsupported');
				this.index += 2;
			} else {
				group = ++this.captures;
				if (group > REGEXP_LIMITS.captures) this.error(`at most ${REGEXP_LIMITS.captures} capture groups are supported`);
			}
			const child = this.alternative();
			if (this.pattern[this.index++] !== ')') this.error('unterminated group');
			this.depth--;
			return group ? { kind: 'group', group, child } : child;
		}
		if (character === '^' || character === '$') return { kind: 'assertion', code: character === '^' ? CODE.START : CODE.END };
		if (character === '.') return { kind: 'char', ranges: characterRanges(this.flags & FLAG.s ? '[^]' : '[^\\n\\r\\u2028\\u2029]', false) };
		if (character === '[') {
			const start = this.index - 1;
			while (this.index < this.pattern.length && this.pattern[this.index] !== ']') {
				if (this.pattern[this.index++] === '\\') this.escape(true);
			}
			if (this.pattern[this.index++] !== ']') this.error('unterminated character class');
			return { kind: 'char', ranges: characterRanges(this.pattern.slice(start, this.index), !!(this.flags & FLAG.i)) };
		}
		if (character === '\\') {
			const start = this.index - 1;
			const escaped = this.escape(false);
			if (escaped === 'b' || escaped === 'B') return { kind: 'assertion', code: escaped === 'b' ? CODE.WORD : CODE.NOT_WORD };
			return { kind: 'char', ranges: characterRanges(this.pattern.slice(start, this.index), !!(this.flags & FLAG.i)) };
		}
		if (!character || '*+?{}]'.includes(character)) this.error('unexpected metacharacter; escape literal punctuation');
		return { kind: 'char', ranges: characterRanges(`\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`, !!(this.flags & FLAG.i)) };
	}
	escape(inClass) {
		const character = this.pattern[this.index++];
		if (!character) this.error('incomplete escape');
		if (/[1-9]/.test(character) || character === 'k') this.error('backreferences and legacy octal escapes are unsupported');
		if (character === 'p' || character === 'P') this.error('Unicode property escapes are unsupported');
		if (character === '0' && /[0-9]/.test(this.pattern[this.index] ?? '')) this.error('legacy octal escapes are unsupported');
		if (character === 'u' || character === 'x') {
			const count = character === 'u' ? 4 : 2;
			const digits = this.pattern.slice(this.index, this.index + count);
			if (digits.length !== count || !/^[0-9a-f]+$/i.test(digits)) this.error('only fixed-width hexadecimal escapes are supported');
			this.index += count;
		} else if (character === 'c') {
			if (!/^[a-z]$/i.test(this.pattern[this.index] ?? '')) this.error('control escapes require an ASCII letter');
			this.index++;
		} else if (inClass && character === 'B') this.error('identity escape \\B inside a class is unsupported');
		return character;
	}
}

export function compileRegExp(pattern, flags = '') {
	if (typeof pattern !== 'string' || typeof flags !== 'string') throw new Error('RegExp pattern and flags must be compile-time strings');
	if (!pattern.isWellFormed()) throw new Error('RegExp source cannot contain unpaired UTF-16 surrogates; use an escaped code unit');
	if (Buffer.byteLength(pattern) > REGEXP_LIMITS.source) throw new Error(`RegExp source exceeds ${REGEXP_LIMITS.source} bytes`);
	if (!/^[gimsy]*$/.test(flags)) throw new Error('RegExp supports g, i, m, s and y flags; Unicode u/v and indices d are not implemented');
	const validated = new RegExp(pattern, flags); // Syntax errors remain build errors.
	let bits = 0; for (const flag of flags) bits |= FLAG[flag];
	const parser = new Parser(pattern, bits), ast = parser.parse(), instructions = [], classes = [], classIds = new Map();
	function emit(op, a = 0, b = 0, c = 0) {
		if (instructions.length >= REGEXP_LIMITS.states) throw new Error(`RegExp exceeds ${REGEXP_LIMITS.states} compiled states`);
		instructions.push([op, a, b, c]); return instructions.length - 1;
	}
	function compile(node, next) {
		if (node.kind === 'sequence') { for (const child of [...node.children].reverse()) next = compile(child, next); return next; }
		if (node.kind === 'alternative') {
			let branch = compile(node.children.at(-1), next);
			for (let index = node.children.length - 2; index >= 0; index--) branch = emit(CODE.SPLIT, compile(node.children[index], next), branch);
			return branch;
		}
		if (node.kind === 'assertion') return emit(node.code, next);
		if (node.kind === 'char') {
			const key = JSON.stringify(node.ranges);
			if (!classIds.has(key)) { classIds.set(key, classes.length); classes.push(node.ranges); }
			return emit(CODE.CHAR, classIds.get(key), next);
		}
		if (node.kind === 'group') return emit(CODE.SAVE, node.group * 2, compile(node.child, emit(CODE.SAVE, node.group * 2 + 1, next)));
		if (node.kind === 'repeat') {
			const groups = capturesWithin(node.child);
			const iteration = continuation => {
				const body = compile(node.child, continuation);
				return groups.length ? emit(CODE.CLEAR, Math.min(...groups), groups.length, body) : body;
			};
			if (node.max === Infinity) {
				const split = emit(CODE.SPLIT), body = iteration(split);
				instructions[split] = [CODE.SPLIT, node.greedy ? body : next, node.greedy ? next : body, 0];
				next = split;
			} else for (let count = node.max; count > node.min; count--) {
				const body = iteration(next); next = emit(CODE.SPLIT, node.greedy ? body : next, node.greedy ? next : body);
			}
			for (let count = 0; count < node.min; count++) next = iteration(next);
			return next;
		}
		throw new Error('Internal RegExp compiler node');
	}
	const start = compile(ast, emit(CODE.MATCH));
	const ranges = classes.reduce((count, item) => count + item.length, 0);
	if (ranges > REGEXP_LIMITS.ranges) throw new Error(`RegExp exceeds ${REGEXP_LIMITS.ranges} compiled character ranges`);
	const source = validated.source;
	if (Buffer.byteLength(source) > REGEXP_LIMITS.source) throw new Error(`Escaped RegExp source exceeds ${REGEXP_LIMITS.source} bytes`);
	return { source, flags: bits, captures: parser.captures, start, instructions, classes };
}

export function encodeRegExpProgram(program) {
	const source = Buffer.from(program.source, 'utf8');
	const parts = [], header = Buffer.alloc(14);
	header.write('RXP1'); header[4] = program.flags; header[5] = program.captures;
	header.writeUInt16LE(program.start, 6); header.writeUInt16LE(program.instructions.length, 8);
	header.writeUInt16LE(program.classes.length, 10); header.writeUInt16LE(source.length, 12);
	parts.push(header, source);
	for (const instruction of program.instructions) {
		const bytes = Buffer.alloc(8); bytes[0] = instruction[0];
		for (let index = 1; index < 4; index++) bytes.writeUInt16LE(instruction[index], index * 2);
		parts.push(bytes);
	}
	for (const ranges of program.classes) {
		const bytes = Buffer.alloc(2 + ranges.length * 4); bytes.writeUInt16LE(ranges.length);
		for (let index = 0; index < ranges.length; index++) { bytes.writeUInt16LE(ranges[index][0], 2 + index * 4); bytes.writeUInt16LE(ranges[index][1], 4 + index * 4); }
		parts.push(bytes);
	}
	return Buffer.concat(parts);
}

export class RegExpLanguage {
	constructor(compiler) {
		this.compiler = compiler; this.types = new Set();
		for (const source of compiler.program.getSourceFiles()) if (compiler.program.isSourceFileDefaultLibrary(source)) for (const declaration of source.statements)
			if (ts.isInterfaceDeclaration(declaration) && declaration.name.text === 'RegExp') this.types.add(compiler.checker.getSymbolAtLocation(declaration.name));
	}
	get lib() { return this.compiler.libraryLanguage; }
	isType(type) {
		type = this.compiler.checker.getNonNullableType(type);
		return type.isUnion() ? type.types.every(member => this.isType(member)) : this.types.has(type.getSymbol());
	}
	op(fn, operation, args, node) {
		this.compiler.minimumVersion = Math.max(this.compiler.minimumVersion, operation >= 200 ? 34 : 33);
		return this.lib.op(fn, operation, args, node, true);
	}
	staticString(input, visited = new Set()) {
		const node = unwrap(input);
		if (ts.isStringLiteralLike(node)) return node.text;
		if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
			const left = this.staticString(node.left, visited), right = this.staticString(node.right, visited);
			if (left !== undefined && right !== undefined) return left + right;
		}
		if (ts.isIdentifier(node)) {
			let symbol = this.compiler.checker.getSymbolAtLocation(node);
			symbol = this.compiler.graph.resolve(symbol) ?? symbol;
			if (!symbol || visited.has(symbol) || visited.size >= 32) return;
			const declaration = symbol.valueDeclaration;
			if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer &&
				ts.isVariableDeclarationList(declaration.parent) && declaration.parent.flags & ts.NodeFlags.Const) {
				visited.add(symbol); const value = this.staticString(declaration.initializer, visited); visited.delete(symbol); return value;
			}
		}
	}
	construct(fn, input) {
		const node = unwrap(input);
		let pattern, flags = '';
		if (ts.isRegularExpressionLiteral(node)) {
			const end = node.text.lastIndexOf('/'); pattern = node.text.slice(1, end); flags = node.text.slice(end + 1);
		} else {
			if (!(ts.isNewExpression(node) || ts.isCallExpression(node)) || !this.lib.global(node.expression, 'RegExp')) return;
			const args = [...(node.arguments ?? [])];
			if (args.length > 2 || args.some(ts.isSpreadElement)) fn.fail(node, 'RegExp expects a compile-time pattern and optional flags');
			const read = argument => {
				let value;
				try { value = this.compiler.staticRead(argument); } catch { value = this.staticString(argument); }
				if (typeof value !== 'string') fn.fail(argument, 'RegExp pattern and flags must be compile-time strings; dynamic patterns are unsupported');
				return value;
			};
			pattern = args[0] ? read(args[0]) : ''; flags = args[1] ? read(args[1]) : '';
		}
		let program;
		try { program = compileRegExp(pattern, flags); } catch (error) { fn.fail(node, error.message); }
		return this.op(fn, REGEXP.NEW, [fn.loadConstant({ regexp: program }, node)], node);
	}
	call(fn, node) {
		const constructor = this.construct(fn, node); if (constructor !== undefined) return constructor;
		const expression = unwrap(node.expression);
		if (!ts.isPropertyAccessExpression(expression) || !this.isType(this.compiler.checker.getTypeAtLocation(expression.expression))) return;
		const name = expression.name.text, args = [...node.arguments];
		if (!['test', 'exec'].includes(name)) fn.fail(node, `RegExp.${name} is not implemented; use test or exec`);
		if (args.length !== 1 || args.some(ts.isSpreadElement)) fn.fail(node, `RegExp.${name} expects one text argument`);
		if (node.questionDotToken || expression.questionDotToken) fn.fail(node, 'Optional RegExp calls must use the supported optional-chain lowering');
		return this.op(fn, name === 'test' ? REGEXP.TEST : REGEXP.EXEC, [fn.expression(expression.expression), fn.expression(args[0])], node);
	}
	stringCall(fn, node) {
		const expression = unwrap(node.expression);
		if (!ts.isPropertyAccessExpression(expression) || !this.lib.string(this.compiler.checker.getTypeAtLocation(expression.expression))) return;
		const name = expression.name.text, args = [...node.arguments];
		if (!['match', 'search', 'replace', 'split'].includes(name)) return;
		const regex = args[0] && this.isType(this.compiler.checker.getTypeAtLocation(args[0]));
		if (!regex && (name === 'replace' || name === 'split')) return;
		if (args.some(ts.isSpreadElement) || args.length > (name === 'replace' || name === 'split' ? 2 : 1) || (name === 'replace' && args.length !== 2))
			fn.fail(node, `String.${name} has unsupported arguments`);
		if (node.questionDotToken || expression.questionDotToken) fn.fail(node, 'Optional RegExp string calls require optional-chain lowering');
		const input = fn.expression(expression.expression);
		let pattern;
		if (regex) pattern = fn.expression(args[0]);
		else {
			let text = '';
			if (args[0] && !this.lib.global(unwrap(args[0]), 'undefined')) {
				text = this.staticString(args[0]);
				if (text === undefined) fn.fail(args[0], `String.${name} requires a RegExp or compile-time pattern string; runtime pattern compilation is unsupported`);
				// Preserve ordinary identifier initialization checks even though the
				// immutable pattern itself is compiled on the build host.
				fn.expression(args[0]);
			}
			let program;
			try { program = compileRegExp(text, ''); } catch (error) { fn.fail(node, error.message); }
			pattern = this.op(fn, REGEXP.NEW, [fn.loadConstant({ regexp: program }, node)], node);
		}
		if (name === 'match' || name === 'search') return this.op(fn, name === 'match' ? REGEXP.MATCH : REGEXP.SEARCH, [pattern, input], node);
		const extra = args[1] ? fn.expression(args[1]) : this.lib.undefined(fn, node);
		if (name === 'split') return this.op(fn, REGEXP.SPLIT, [pattern, input, extra], node);
		const callback = this.compiler.asyncLanguage.isCallable(this.compiler.checker.getTypeAtLocation(args[1]));
		if (!callback) return this.op(fn, REGEXP.REPLACE, [pattern, input, extra], node);
		const declaration = unwrap(args[1]);
		let observable = 11;
		if (ts.isArrowFunction(declaration) || ts.isFunctionExpression(declaration)) {
			if (declaration.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword)) fn.fail(args[1], 'RegExp replacement callbacks are synchronous; async callbacks are unsupported');
			if (!declaration.parameters.some(parameter => parameter.dotDotDotToken)) observable = Math.min(11, declaration.parameters.filter(parameter => parameter.name?.text !== 'this').length);
		}
		if (!this.replaceHelper) {
			const helper = this.compiler.makeFunction('__regexp_replace_callback'); this.replaceHelper = helper;
			const re = helper.register(node), source = helper.register(node), operation = helper.register(node), maximum = helper.register(node);
			this.compiler.callables.push({ fn: helper.id, arity: 4 });
			const plan = this.op(helper, REGEXP.PLAN, [re, source], node);
			const start = helper.instructions.length;
			const values = this.op(helper, REGEXP.ARGS, [plan, maximum], node);
			const missing = this.lib.op(helper, 33, [values], node, false), present = helper.register(node);
			helper.emit(OP.NOT, present, missing); const end = helper.emit(OP.JUMP_FALSE, present);
			const returned = helper.callValues(OP.INVOKE_METHOD_ARRAY, operation, [this.lib.undefined(helper, node), values], node);
			this.op(helper, REGEXP.APPEND, [plan, returned], node);
			helper.emit(OP.JUMP, 0, 0, start); helper.patch(end);
			helper.emit(OP.RETURN, this.op(helper, REGEXP.FINISH, [plan], node));
		}
		fn.calls.add(this.replaceHelper.id);
		return fn.callValues(OP.CALL, this.replaceHelper.id, [pattern, input, extra, fn.loadConstant(observable, node)], node);
	}

	reference(fn, node) {
		if (!ts.isPropertyAccessExpression(node) || !this.isType(this.compiler.checker.getTypeAtLocation(node.expression))) return;
		if (node.name.text !== 'lastIndex') fn.fail(node, 'Only RegExp.lastIndex is writable');
		const object = fn.expression(node.expression), key = fn.loadConstant('lastIndex', node);
		return { get: () => this.op(fn, REGEXP.GET, [object, key], node), set: value => this.op(fn, REGEXP.SET, [object, value], node) };
	}
	property(fn, node) {
		if (!ts.isPropertyAccessExpression(node) || !this.isType(this.compiler.checker.getTypeAtLocation(node.expression))) return;
		if (!['lastIndex', 'source', 'flags', 'global', 'ignoreCase', 'multiline', 'dotAll', 'sticky', 'unicode', 'unicodeSets', 'hasIndices'].includes(node.name.text)) fn.fail(node, 'RegExp methods require a direct call');
		return this.op(fn, REGEXP.GET, [fn.expression(node.expression), fn.loadConstant(node.name.text, node)], node);
	}
}
