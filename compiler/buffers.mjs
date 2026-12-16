// uVM binary memory language lowering. Project license not yet selected.
import ts from 'typescript';
import { numericRepresentation } from './numeric-representation.mjs';
import { packedCallback } from './packed-callbacks.mjs';
import { OP } from './bytecode.mjs';

const names = ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'DataView', 'Buffer', 'ArrayBuffer', 'PackedArray'];
const widths = [1, 1, 1, 2, 2, 4, 4, 4, 8];
const primitiveWidths = [1, 1, 2, 2, 4, 4, 8, 8, 4, 8];
const numericKinds = { Int8: 0, Uint8: 1, UInt8: 1, Int16: 3, Uint16: 4, UInt16: 4, Int32: 5, Uint32: 6, UInt32: 6, Float32: 7, Float: 7, Float64: 8, Double: 8 };
const unwrap = node => {
	while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)) node = node.expression;
	return node;
};

export class BufferLanguage {
	constructor(compiler) {
		this.compiler = compiler;
		this.types = new Map(); this.constructors = new Map();
		for (const [symbol, entry] of compiler.builtins.intrinsics)
			if (entry.jsonBase64) this.types.set(symbol, 10);
		for (const source of compiler.program.getSourceFiles()) {
			if (!compiler.builtins.isOwnedSource(source)) continue;
			for (const statement of source.statements) {
				if (ts.isInterfaceDeclaration(statement) && names.includes(statement.name.text))
					this.types.set(compiler.checker.getSymbolAtLocation(statement.name), names.indexOf(statement.name.text));
				if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations)
					if (ts.isIdentifier(declaration.name) && names.includes(declaration.name.text))
						this.constructors.set(compiler.checker.getSymbolAtLocation(declaration.name), names.indexOf(declaration.name.text));
			}
		}
	}
	kind(type) { return this.types.get(type.getSymbol()); }
	packedElement(type) {
		return this.compiler.machine && type?.flags === ts.TypeFlags.Number
			? 10 : this.compiler.primitiveLanguage.typeKind(type);
	}
	packedKind(type, node) {
		if (this.kind(type) !== 12) return 0;
		const argument = this.compiler.checker.getTypeArguments(type)[0];
		const kind = this.packedElement(argument);
		if (!kind) this.compiler.fail(node, 'PackedArray requires a concrete native numeric element type such as u32 or f32');
		return kind;
	}
	packedSource(node, allowLength = false) {
		const type = this.compiler.checker.getTypeAtLocation(node);
		const supported = (type.isUnion() ? type.types : [type]).every(item => {
			const kind = this.kind(item);
			return this.compiler.libraryLanguage.array(item) || (kind !== undefined && kind !== 9) ||
				(allowLength && (numericRepresentation(item).like || this.compiler.primitiveLanguage.typeKind(item)));
		});
		if (!supported) this.compiler.fail(node, this.compiler.machine
			? 'Typed array sources require concrete numeric storage. Structural ArrayLike objects are unsupported.'
			: 'PackedArray sources require an ordinary array, typed array, packed array, or ArrayBuffer; structural ArrayLike objects are unsupported');
	}
	isType(type) { return this.kind(type) !== undefined; }
	isBinary(type) { return (type.isUnion() ? type.types : [type]).every(item => this.isType(item) || this.compiler.isSerialBufferType(item)); }
	constructorKind(node) {
		node = unwrap(node);
		if (!ts.isIdentifier(node)) return undefined;
		const symbol = this.compiler.checker.getSymbolAtLocation(node);
		const api = this.compiler.graph.apiSymbols.get(symbol);
		if (api?.module === '@uvm/buffer' && api.name === 'Buffer') return 10;
		return this.constructors.get(symbol);
	}
	use(fn, node) {
		if (fn.pure) fn.fail(node, 'Reactive bindings cannot access mutable binary memory');
		fn.effectful = true;
		this.compiler.minimumVersion = Math.max(this.compiler.minimumVersion, 11);
	}
	op(fn, code, values, node) {
		this.use(fn, node);
		if (code >= 31) this.compiler.minimumVersion = Math.max(this.compiler.minimumVersion, code >= 36 ? 38 : code >= 34 ? 34 : 25);
		return fn.callValues(OP.BUFFER_OP, code, values, node);
	}
	constant(fn, value, node) { return fn.loadConstant(value, node); }
	value(fn, node) { return node ? fn.expression(node) : this.constant(fn, null, this.compiler.sourceFile); }
	args(fn, node, min, max, generic = false) {
		const args = node.arguments ?? [];
		if (node.questionDotToken || (!generic && node.typeArguments?.length) || args.length < min || args.length > max || args.some(ts.isSpreadElement))
			fn.fail(node, `This binary memory operation requires ${min === max ? min : `${min}–${max}`} arguments without spread or generic calls`);
		return [...args];
	}
	string(node) {
		if (!node) return false;
		const type = this.compiler.checker.getTypeAtLocation(node);
		const members = (type.isUnion() ? type.types : [type]).filter(item => !(item.flags & ts.TypeFlags.Undefined));
		const string = members.some(item => item.flags & ts.TypeFlags.StringLike);
		if (string && members.some(item => !(item.flags & ts.TypeFlags.StringLike)))
			this.compiler.fail(node, 'Buffer encoding overloads require a statically known string or numeric argument type');
		return string;
	}
	literal(fn, node, kind, elements = node.elements, primitiveKind = 0) {
		this.use(fn, node);
		if (elements.some(element => ts.isSpreadElement(element) || ts.isOmittedExpression(element))) fn.fail(node, 'Binary array literals cannot contain holes or spreads');
		const result = this.op(fn, primitiveKind ? 31 : 2, [this.constant(fn, primitiveKind || kind, node), this.constant(fn, elements.length, node), this.constant(fn, null, node), this.constant(fn, null, node)], node);
		// Reuse a store argument window, keeping large literal buffers below the register limit.
		const base = fn.register(node), index = fn.register(node), value = fn.register(node), ignored = fn.register(node);
		fn.emit(OP.MOVE, base, result);
		for (let i = 0; i < elements.length; i++) {
			const element = this.compiler.packageVersion >= 38 ? elements[i] : unwrap(elements[i]);
			fn.assertType(element, 'number');
			fn.emit(OP.CONST, index, this.compiler.constant(this.compiler.machine ? { primitive: 6, bits: String(i) } : i, node));
			const folded = primitiveKind && !this.compiler.machine ? this.compiler.primitiveLanguage.constantValue(element, primitiveKind) : undefined;
			if (folded !== undefined) fn.emit(OP.CONST, value, this.compiler.constant(folded, element));
			else if (!this.compiler.machine && !primitiveKind && ts.isNumericLiteral(element)) fn.emit(OP.CONST, value, this.compiler.constant(Number(element.text), element));
			else fn.emit(OP.MOVE, value, fn.expression(element, primitiveKind));
			fn.emit(OP.BUFFER_OP, ignored, 8, (3 << 16) | base);
		}
		return result;
	}
	source(fn, node, literalKind = 8, primitiveKind = 0) {
		if(!primitiveKind&&node&&!ts.isArrayLiteralExpression(unwrap(node))&&this.compiler.libraryLanguage?.array(this.compiler.checker.getTypeAtLocation(node)))fn.fail(node,'Dynamic ordinary array sources for binary buffers are unsupported; use an array literal or a typed array');
		return node && ts.isArrayLiteralExpression(unwrap(node)) ? this.literal(fn, unwrap(node), literalKind, unwrap(node).elements, primitiveKind) : this.value(fn, node);
	}
	construct(fn, node) {
		const kind = this.constructorKind(node.expression);
		if (kind === undefined) return undefined;
		this.use(fn, node);
		if (kind === 10) fn.fail(node, 'Use Buffer.alloc or Buffer.from instead of new Buffer');
		if (kind === 12) {
			if (node.typeArguments?.length !== 1) fn.fail(node, 'PackedArray construction requires one concrete native numeric type argument');
			const primitiveKind = this.packedElement(this.compiler.checker.getTypeFromTypeNode(node.typeArguments[0]));
			if (!primitiveKind) fn.fail(node, 'PackedArray requires a concrete native numeric element type such as u32 or f32');
			const args = this.args(fn, node, 0, 3, true);
			if (args[0]) this.packedSource(args[0], true);
			if (args[0] && ts.isArrayLiteralExpression(unwrap(args[0]))) {
				if (args.length !== 1) fn.fail(node, 'Packed array literals require one constructor argument');
				return this.literal(fn, unwrap(args[0]), kind, unwrap(args[0]).elements, primitiveKind);
			}
			return this.op(fn, 31, [this.constant(fn, primitiveKind, node), args[0] ? fn.expression(args[0]) : this.constant(fn, 0, node), this.value(fn, args[1]), this.value(fn, args[2])], node);
		}
		const args = this.args(fn, node, kind === 9 || kind === 11 ? 1 : 0, kind === 11 ? 1 : 3);
		if (kind === 11) return this.op(fn, 0, [fn.expression(args[0])], node);
		if (args[0] && ts.isArrayLiteralExpression(unwrap(args[0]))) {
			if (kind === 9 || args.length !== 1) fn.fail(node, 'Typed array literals require one constructor argument');
			return this.literal(fn, unwrap(args[0]), kind);
		}
		if (this.compiler.machine && kind < 9 && args[0]) this.packedSource(args[0], true);
		if(!this.compiler.machine&&args[0]&&this.compiler.libraryLanguage?.array(this.compiler.checker.getTypeAtLocation(args[0])))fn.fail(node,'Dynamic ordinary array sources for typed arrays are unsupported; use an array literal or a typed array');
		return this.op(fn, 2, [this.constant(fn, kind, node), args[0] ? fn.expression(args[0]) : this.constant(fn, 0, node), this.value(fn, args[1]), this.value(fn, args[2])], node);
	}
	byteWidth(fn, width, node) {
		return this.constant(fn, this.compiler.machine ? { primitive: 6, bits: String(width) } : width, node);
	}
	property(fn, node) {
		if (!ts.isPropertyAccessExpression(node)) return undefined;
		const staticKind = this.constructorKind(node.expression);
		if (staticKind !== undefined) {
			if (node.name.text === 'BYTES_PER_ELEMENT' && staticKind < 9 && !node.questionDotToken) return this.byteWidth(fn, widths[staticKind], node);
			fn.fail(node, 'Unsupported binary memory constructor property');
		}
		const kind = this.kind(this.compiler.checker.getTypeAtLocation(node.expression));
		if (kind === undefined) return undefined;
		if (node.questionDotToken) fn.fail(node, 'Optional binary memory access is unsupported');
		if (node.name.text === 'BYTES_PER_ELEMENT' && kind === 12) {
			this.use(fn, node); fn.expression(node.expression);
			return this.byteWidth(fn, primitiveWidths[this.packedKind(this.compiler.checker.getTypeAtLocation(node.expression), node) - 1], node);
		}
		if (node.name.text === 'BYTES_PER_ELEMENT' && kind < 9) { this.use(fn, node); fn.expression(node.expression); return this.byteWidth(fn, widths[kind], node); }
		const op = { length: 3, byteLength: 4, byteOffset: 5, buffer: 6 }[node.name.text];
		if (op === undefined || (kind === 11 && op !== 4) || (kind === 9 && op === 3)) fn.fail(node, 'Unsupported binary memory property');
		return this.op(fn, op, [fn.expression(node.expression)], node);
	}
	reference(fn, node) {
		node = unwrap(node);
		if (!ts.isElementAccessExpression(node)) return undefined;
		const kind = this.kind(this.compiler.checker.getTypeAtLocation(node.expression));
		if (kind === undefined) return undefined;
		if (kind === 9 || kind === 11 || node.questionDotToken || !node.argumentExpression) fn.fail(node, 'Numeric indexing requires a typed array or Buffer');
		if (kind === 12) this.packedKind(this.compiler.checker.getTypeAtLocation(node.expression), node);
		this.use(fn, node); fn.assertType(node.argumentExpression, 'number');
		// A fixed unsigned index is already scalar. Keep an immutable packed
		// receiver in its original slot until the argument window is formed,
		// so the native loop can prove it is invariant. Mutable bindings still
		// need a snapshot before the index or right-hand side runs.
		const local = kind === 12 && this.compiler.packageVersion === 38 &&
			ts.isIdentifier(node.expression) && ts.isIdentifier(node.argumentExpression) &&
			this.compiler.primitiveLanguage.kind(node.argumentExpression) === 5 && fn.local(node.expression);
		const direct = local && !local.cell && !local.mutable && local.register !== undefined;
		const ref = [direct ? local.register : fn.expression(node.expression), fn.expression(node.argumentExpression)];
		ref.viewKind = kind;
		return ref;
	}
	// Keep the existing contiguous argument window and AOT scalar reload.
	// Only read-only inline callbacks share the regular indexed access path.
	indexRead(fn, ref, node) {
		if (this.compiler.machine) return this.compiler.machine.viewRead(fn, node, ref[0], ref[1]);
		const typed = this.compiler.packageVersion === 38;
		// Preserve the common byte and exact packed selectors. For other
		// numeric views keep the width hint through register allocation.
		const hint = ref.viewKind === 0 || (ref.viewKind >= 3 && ref.viewKind <= 8);
		const value = this.op(fn, typed ? (hint ? 38 + ref.viewKind : 36) : 7, ref, node);
		if (typed) {
			const access = unwrap(node);
			fn.checkScalarRead(access, value, this.compiler.checker.getTypeAtLocation(access.expression), true);
		}
		return value;
	}
	indexWrite(fn, ref, value, node) {
		const op = ref.viewKind <= 8 ? 47 + ref.viewKind : ref.viewKind === 10 ? 57 : 37;
		return this.op(fn, this.compiler.packageVersion >= 38 ? op : 8, [...ref, value], node);
	}
	index(fn, node) { const ref = this.reference(fn, node); return ref ? this.indexRead(fn, ref, node) : undefined; }
	update(fn, node) {
		const ref = this.reference(fn, node.operand);
		if (!ref) return undefined;
		const old = fn.checkPresent(node.operand, this.indexRead(fn, ref, node.operand)), one = this.constant(fn, 1, node), value = fn.register(node);
		fn.emit(node.operator === ts.SyntaxKind.PlusPlusToken ? OP.ADD : OP.SUB, value, old, one);
		this.indexWrite(fn, ref, value, node);
		return ts.isPostfixUnaryExpression(node) ? old : value;
	}
	binary(fn, node) {
		const kind = node.operatorToken.kind;
		if (kind === ts.SyntaxKind.InstanceOfKeyword) {
			const target = this.constructorKind(node.right);
			if (target !== undefined) return this.op(fn, 29, [fn.expression(node.left), this.constant(fn, target, node)], node);
			return undefined;
		}
		const compounds = new Map([[ts.SyntaxKind.PlusEqualsToken, OP.ADD], [ts.SyntaxKind.MinusEqualsToken, OP.SUB], [ts.SyntaxKind.AsteriskEqualsToken, OP.MUL], [ts.SyntaxKind.SlashEqualsToken, OP.DIV], [ts.SyntaxKind.PercentEqualsToken, OP.MOD]]);
		if (kind !== ts.SyntaxKind.EqualsToken && !compounds.has(kind)) return undefined;
		const ref = this.reference(fn, node.left);
		if (!ref) return undefined;
		fn.assertType(node.right, 'number');
		let value;
		if (kind === ts.SyntaxKind.EqualsToken) value = fn.expression(node.right);
		else {
			const old = fn.checkPresent(node.left, this.indexRead(fn, ref, node.left)), right = fn.expression(node.right); value = fn.register(node);
			fn.emit(compounds.get(kind), value, old, right);
		}
		const written = this.indexWrite(fn, ref, value, node);
		return this.compiler.machine && ref.viewKind === 2 ? written : value;
	}
	call(fn, node) {
		const expression = unwrap(node.expression);
		if (!ts.isPropertyAccessExpression(expression)) return undefined;
		const staticKind = this.constructorKind(expression.expression), name = expression.name.text;
		if (staticKind !== undefined) {
			this.use(fn, node);
			if (expression.questionDotToken) fn.fail(node, 'Optional binary memory calls are unsupported');
			if (staticKind === 11 && name === 'isView') { const args = this.args(fn, node, 1, 1); return this.op(fn, 21, args.map(arg => fn.expression(arg)), node); }
			if (staticKind < 9 && (name === 'of' || name === 'from')) {
				if (name === 'of') { this.args(fn, node, 0, 65535); return this.literal(fn, node, staticKind, node.arguments); }
				const args = this.args(fn, node, 1, 1);
				if (ts.isArrayLiteralExpression(unwrap(args[0]))) return this.literal(fn, unwrap(args[0]), staticKind);
				if (this.compiler.machine) this.packedSource(args[0]);
				if(!this.compiler.machine&&this.compiler.libraryLanguage?.array(this.compiler.checker.getTypeAtLocation(args[0])))fn.fail(node,'Dynamic ordinary array sources for typed arrays are unsupported; use an array literal or a typed array');
				return this.op(fn, 2, [this.constant(fn, staticKind, node), fn.expression(args[0]), this.constant(fn, null, node), this.constant(fn, null, node)], node);
			}
			if (staticKind !== 10) fn.fail(node, `Unsupported ${names[staticKind]}.${name} operation`);
			if (name === 'concat') {
				const args = this.args(fn, node, 1, 2), list = unwrap(args[0]);
				if (!ts.isArrayLiteralExpression(list) || list.elements.length > 31 || list.elements.some(ts.isSpreadElement)) fn.fail(node, 'Buffer.concat requires an array literal of at most 31 buffers without spread');
				const values = list.elements.map(element => fn.expression(element));
				return this.op(fn, 18, [this.value(fn, args[1]), ...values], node);
			}
			const operations = { alloc: [17, 1, 3], from: [16, 1, 3], byteLength: [19, 1, 2], isBuffer: [20, 1, 1], compare: [25, 2, 2] };
			const operation = operations[name];
			if (!operation) fn.fail(node, `Unsupported Buffer.${name} operation`);
			const [op, min, count] = operation, args = this.args(fn, node, min, count);
			const values = Array.from({ length: count }, (_, index) => name === 'from' && index === 0 ? this.source(fn, args[index], 1) : this.value(fn, args[index]));
			return this.op(fn, op, values, node);
		}
		const kind = this.kind(this.compiler.checker.getTypeAtLocation(expression.expression));
		if (kind === undefined) return undefined;
		this.use(fn, node);
		if (expression.questionDotToken) fn.fail(node, 'Optional binary memory calls are unsupported');
		const object = fn.expression(expression.expression);
		if (this.compiler.machine && (kind < 9 || kind === 12) &&
			(name === 'includes' || name === 'indexOf' || name === 'lastIndexOf')) {
			const args = this.args(fn, node, 1, 2);
			// Keep the original needle kind and distinguish omitted fromIndex.
			const selector = name === 'includes' ? 78 : name === 'indexOf' ? 79 : 80;
			return this.op(fn, selector, [object, ...args.map(arg => fn.expression(arg))], node);
		}
		if (['map', 'filter', 'reduce'].includes(name) && (kind < 9 || kind === 10 || kind === 12)) return packedCallback(this, fn, name, object, node, expression, kind);
		if (kind === 9 || kind === 10) {
			const exact = kind === 9 ? /^(get|set)(U64|I64)$/.exec(name) : /^(read|write)(UInt64|Int64)(LE|BE)$/.exec(name);
			if (exact) {
				const write = exact[1] === 'set' || exact[1] === 'write', primitiveKind = exact[2].startsWith('U') ? 7 : 8;
				const args = this.args(fn, node, kind === 9 ? (write ? 2 : 1) : (write ? 1 : 0), kind === 9 ? (write ? 3 : 2) : (write ? 2 : 1));
				const valueIndex = kind === 10 ? 0 : 1;
				const registers = args.map((argument, index) => fn.expression(argument, write && index === valueIndex ? primitiveKind : 0));
				const offset = registers[kind === 10 && write ? 1 : 0] ?? this.constant(fn, this.compiler.machine ? { primitive: 6, bits: '0' } : 0, node);
				const endian = kind === 10 ? this.constant(fn, exact[3] === 'LE', node) : registers[write ? 2 : 1] ?? this.constant(fn, false, node);
				if (this.compiler.machine && !write) return this.compiler.machine.viewRead(fn, node, object, offset, endian);
				return this.op(fn, write ? 33 : 32, [object, this.constant(fn, primitiveKind, node), offset, ...(write ? [registers[valueIndex]] : []), endian], node);
			}
			const match = kind === 9 ? /^(get|set)(Int8|Uint8|Int16|Uint16|Int32|Uint32|Float32|Float64)$/.exec(name) : /^(read|write)(UInt8|Uint8|Int8|UInt16|Uint16|Int16|UInt32|Uint32|Int32|Float|Double)(LE|BE)?$/.exec(name);
			if (match) {
				const write = match[1] === 'set' || match[1] === 'write', numeric = numericKinds[match[2]], width = widths[numeric];
				if (kind === 10 && ((width > 1 && !match[3]) || (width === 1 && match[3]))) fn.fail(node, 'Numeric Buffer methods require the appropriate LE/BE suffix');
				const args = this.args(fn, node, kind === 9 ? (write ? 2 : 1) : (write ? 1 : 0), kind === 9 ? (write ? 3 : 2) : (write ? 2 : 1));
				const registers = args.map(arg => fn.expression(arg));
				const offset = registers[kind === 10 && write ? 1 : 0] ?? this.constant(fn, this.compiler.machine ? { primitive: 6, bits: '0' } : 0, node);
				const value = write ? registers[kind === 10 ? 0 : 1] : undefined;
				const endian = kind === 10 ? this.constant(fn, match[3] === 'LE', node) : (registers[write ? 2 : 1] ?? this.constant(fn, false, node));
				if (this.compiler.machine && !write) return this.compiler.machine.viewRead(fn, node, object, offset, endian);
				return this.op(fn, write ? 27 : 26, [object, this.constant(fn, numeric, node), offset, ...(write ? [value] : []), endian], node);
			}
		}
		if (kind === 11) {
			if (name !== 'slice') fn.fail(node, 'ArrayBuffer supports only slice and byteLength');
			const args = this.args(fn, node, 1, 2); return this.op(fn, 1, [object, this.value(fn, args[0]), this.value(fn, args[1])], node);
		}
		if (kind === 9) fn.fail(node, `Unsupported DataView.${name} operation`);
		if (name === 'toString' && kind === 10) { const args = this.args(fn, node, 0, 3); return this.op(fn, 15, [object, ...Array.from({ length: 3 }, (_, index) => this.value(fn, args[index]))], node); }
		if (name === 'toString' || name === 'join') { const args = this.args(fn, node, 0, name === 'join' ? 1 : 0); return this.op(fn, 28, [object, this.value(fn, args[0])], node); }
		if (name === 'fill') {
			const args = this.args(fn, node, 1, kind === 10 ? 4 : 3);
			const primitiveKind = this.packedKind(this.compiler.checker.getTypeAtLocation(expression.expression), node);
			const values = args.map((arg, index) => fn.expression(arg, index === 0 ? primitiveKind : 0)), nil = this.constant(fn, null, node);
			let start = values[1] ?? nil, end = values[2] ?? nil, encoding = values[3] ?? nil;
			if (kind === 10 && this.string(args[1])) { encoding = start; start = nil; end = nil; }
			else if (kind === 10 && this.string(args[2])) { encoding = end; end = nil; }
			return this.op(fn, 11, [object, values[0], start, end, encoding], node);
		}
		if (name === 'set') {
			const args = this.args(fn, node, 1, 2), primitiveKind = this.packedKind(this.compiler.checker.getTypeAtLocation(expression.expression), node);
			if (primitiveKind) this.packedSource(args[0]);
			if (this.compiler.machine && (kind < 9 || kind === 12)) {
				if (!primitiveKind) this.packedSource(args[0]);
				const source = unwrap(args[0]);
				const input = ts.isArrayLiteralExpression(source)
					? this.literal(fn, source, kind, source.elements, primitiveKind)
					: fn.expression(args[0]);
				return this.op(fn, 12, [object, input, this.value(fn, args[1])], node);
			}
			return this.op(fn, 12, [object, this.source(fn, args[0], 8, primitiveKind), this.value(fn, args[1])], node);
		}
		if (name === 'write' && kind === 10) {
			const args = this.args(fn, node, 1, 4), values = args.map(arg => fn.expression(arg)), nil = this.constant(fn, null, node);
			let offset = values[1] ?? nil, length = values[2] ?? nil, encoding = values[3] ?? nil;
			if (this.string(args[1])) { encoding = offset; offset = nil; length = nil; }
			else if (this.string(args[2])) { encoding = length; length = nil; }
			return this.op(fn, 22, [object, values[0], offset, length, encoding], node);
		}
		if (name === 'at') {
			const args = this.args(fn, node, 0, 1), library = this.compiler.libraryLanguage;
			const raw = args.length ? fn.expression(args[0]) : this.constant(fn, 0, node);
			const index = library.op(fn, 35, [raw], node, false);
			const result = this.op(fn, 30, [object, index], node), absent = fn.register(node);
			// Older selector 30 uses null for absence; the source API returns undefined.
			fn.emit(OP.EQ, absent, result, this.constant(fn, null, node));
			const present = fn.emit(OP.JUMP_FALSE, absent);
			fn.emit(OP.CONST, result, this.compiler.constant(undefined, node));
			fn.patch(present);
			return result;
		}
		const operations = { slice: [9, 0, 2], subarray: [10, 0, 2], copyWithin: [13, 2, 3], reverse: [14, 0, 0], ...(kind === 10 ? { copy: [23, 1, 4], equals: [24, 1, 1], compare: [25, 1, 1] } : {}) };
		const operation = operations[name];
		if (!operation) fn.fail(node, `Unsupported ${names[kind]}.${name} operation`);
		const [op, min, count] = operation, args = this.args(fn, node, min, count);
		return this.op(fn, op, [object, ...Array.from({ length: count }, (_, index) => this.value(fn, args[index]))], node);
	}
}
