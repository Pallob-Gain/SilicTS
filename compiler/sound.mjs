// SilicTS compile-time sound-subset validation. Project license not selected.
import ts from 'typescript';
import { contextualType, placeCalls } from './contextual-types.mjs';
import { mixedBigIntOrder } from './bigint-comparisons.mjs';
import { numericRepresentation } from './numeric-representation.mjs';
import { DISJOINT, SoundTypes } from './sound-types.mjs';
import { machineExpressions } from './numeric-expressions.mjs';
import { isProjected, withNumericConstructors } from './numeric-constructors.mjs';
import { inferConstantBindings } from './numeric-assignment.mjs';
import { argumentPosition } from './numeric-overloads.mjs';
import { checkNumericBindings } from './numeric-inference.mjs';
import { fixedMember, mayWriteMethod } from './sound-methods.mjs';
import { NarrowingCheck, declaredRead } from './narrowing.mjs';
import { isProjectedCatchBinding } from './exception-types.mjs';
import { isLengthKey, isList, keyTypes, readsLength } from './length-keys.mjs';
import { presentType } from './optional-types.mjs';
import { isCreatedField } from './script-numbers.mjs';
import { callbackMatches, nativeCallbackContracts } from './native-callbacks.mjs';
import { ConstructorOverrides } from './constructor-overrides.mjs';

export const lentIssue = name => `${name} is mutable and invariant: a function of another record reads this.${name} with another type. Write the function in this record, or give the field the same type in both records`;
export const SOUND_CODES = Object.freeze({
	any: 98001, assignment: 98002, assertion: 98003, narrowing: 98004, void: 98005,
	predicate: 98006, overload: 98007, initialization: 98008, holes: 98009,
	thenable: 98010, receiver: 98011, prototype: 98012, unsupported: 98013, unknown: 98014, exception: 98015, numeric: 98016,
});
const hasModifier = (node, kind) => node?.modifiers?.some(item => item.kind === kind) ?? false;
const isWrite = node => ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
const unparen = node => { while (node && ts.isParenthesizedExpression(node)) node = node.expression; return node; };
const isFieldStore = node => isWrite(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
	ts.isPropertyAccessExpression(node.left) && node.left.expression.kind === ts.SyntaxKind.ThisKeyword;
const isFunction = node => ts.isFunctionLike(node) && !ts.isCallSignatureDeclaration(node) && !ts.isConstructSignatureDeclaration(node);
const OUTDATED = 'This narrowing is invalid after a call, await, yield or store; bind it to a const first';
const ZERO = 'This value can also be the number on the left of &&, which is 0 or NaN; test the number first, or use a type that includes it';
const functionOwner = node => { for (let parent = node.parent; parent; parent = parent.parent) if (isFunction(parent)) return parent; };
// The 2 of list.length - 2.
const isCount = node => { node = ts.skipOuterExpressions(node); return ts.isNumericLiteral(node) && Number.isInteger(Number(node.text)); };
const nameOf = node => node && (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node) || ts.isPrivateIdentifier(node)) ? node.text : undefined;
const literalKey = type => type.flags & (ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral) ? String(type.value) :
	type.flags & ts.TypeFlags.UniqueESSymbol ? type.escapedName : undefined;
// The v of { n: v }.
const fieldValue = (node, name) => node && ts.isObjectLiteralExpression(node) && node.properties.every(field => ts.isPropertyAssignment(field) && !ts.isComputedPropertyName(field.name)) ?
	node.properties.findLast(field => nameOf(field.name) === name)?.initializer : undefined;
const walk = (node, callback) => { callback(node); ts.forEachChild(node, child => walk(child, callback)); };

/**
 * Returns TypeScript diagnostics; does not change ASTs, codegen, packages or runtime behavior.
 *
 * sourceFiles limits executable-source traversal, never the explicit-any declaration scan.
 * primitiveFile must identify the actual SDK primitive declarations, not a user overlay.
 * trustedIntrinsics is a Map keyed by resolved ts.Symbol identity, supplied by the host
 * from its verified builtin/native declarations. Values have kind:
 * promise (Promise<T> type symbol), promise-resolve, number-conversion,
 * numeric-conversion (also name), array-constructor, object-create, object-assign,
 * prototype-mutation, snapshot-props (with argument index), native-type (with representation token), or declaration.
 * Instantiated generic members resolve only through all verified declaration identities.
 * 'declaration' trusts only an external
 * predicate/overload implementation contract, never any or an assignment.
 *
 * Pruning TypeFlow's proofComplete:false data is intentionally not consumed.
 * Immutable known-class origins and immediate compatible common-member use are
 * proved locally; broader whole-program casts remain rejected. Complex overload
 * correlation, arbitrary record provenance and tuple-rest relations fail closed.
 * Indexed-access/non-null traps belong to S1b; this pass adds no runtime guards.
 */
export function validateSoundTypes(program, options = {}) {
	const validator = new SoundValidator(program, options), diagnostics = validator.run();
	for (const [node, read] of validator.narrowing.retested) options.guards?.set(node, read);
	if (options.facts) options.facts.narrowing = validator.narrowing;
	return diagnostics;
}

// Internal N1 query. Reuse the exact same writes as validation, but never
// use these partial results to accept source or to emit machine operations.
export function previewAssignmentKinds(program, options) {
	const validator = new SoundValidator(program, { trustedIntrinsics: options.builtins?.intrinsics, ...options });
	return inferConstantBindings(validator, validator.indexWrites(), options);
}

// Internal checker view for the source migration. Lowering still rejects
// unimplemented machine APIs until the matching runtime is available.
export function previewMachineTypes(program, options = {}) {
	return withNumericConstructors(program, (checker, constructorProjections, rounds) => {
		const validator = new SoundValidator(program, { trustedIntrinsics: options.builtins?.intrinsics, ...options }, checker);
		return machineExpressions(validator, validator.indexWrites(), { ...options, constructorProjections, ...rounds });
	});
}

class SoundValidator {
	constructor(program, options, checker = options.machineReport?.checker ?? program.getTypeChecker()) {
		// Each checker merges the global declarations into its own symbols.
		if (options.trustedIntrinsics && checker !== program.getTypeChecker()) options = { ...options,
			trustedIntrinsics: new Map([...options.trustedIntrinsics].map(([symbol, entry]) => {
				const name = symbol.declarations?.find(item => item.name)?.name;
				return [name && checker.getSymbolAtLocation(name) || symbol, entry];
			})) };
		this.program = program; this.checker = checker; this.options = options;
		this.nativeCallbacks = nativeCallbackContracts(program, options.nativeBindings);
		this.types = new SoundTypes(this.checker, options);
		const errorSymbol=[...(options.trustedIntrinsics?.keys() ?? [])].find(symbol=>symbol.name==='Error' && symbol.declarations?.some(node=>ts.isInterfaceDeclaration(node)));
		this.errorType=errorSymbol && this.types.type(this.checker.getDeclaredTypeOfSymbol(errorSymbol));
		this.httpJson = [...this.types.trustedIntrinsics.values()].find(entry => entry.kind === 'http-json')?.declaration;
		this.files = this.types.files = options.sourceFiles ?? program.getSourceFiles();
		this.diagnostics = []; this.reported = new Set(); this.assignments = new Map(); this.functions = new Map();
		this.writeTargets = new WeakSet();
		this.assertedWrites = new WeakMap();
		this.widenedSelectors = new Set();
		// The type parameters T of an awaited Promise<T>, and the places that give a type to one.
		this.delivered = new Set(); this.genericUses = [];
		// The new records that get a function with other types.
		this.copies = [];
		this.narrowing = this.types.narrowing = new NarrowingCheck(this);
	}
	error(node, code, message) {
		if (!node || message.includes(DISJOINT) && this.isReported(node)) return;
		const file = node.getSourceFile(), start = node.getStart(file), key = file.fileName + ':' + start + ':' + code + ':' + message;
		if (this.reported.has(key)) return;
		this.reported.add(key);
		this.diagnostics.push({ file, start, length: Math.max(1, node.getEnd() - start), category: ts.DiagnosticCategory.Error, code, source: 'silicts', messageText: message });
	}
	compare(sourceNode, target, at = sourceNode, message = '') {
		let source = this.types.expression(sourceNode), argument = sourceNode;
		if (ts.isInJSFile(sourceNode)) source = this.types.compared(source, target, true);
		while (argument.parent && ts.isParenthesizedExpression(argument.parent)) argument = argument.parent;
		const boundary = this.options.machineReport?.conversions.get(argument);
		// These checked built-ins consume values. They never publish the source
		// storage as a mutable alias with a different numeric element type.
		if (boundary) {
			const numeric = type => type.kind === 'native' || type.kind === 'number' ||
				type.kind === 'union' && type.items.every(numeric);
			if (boundary.mode === 'clamp' && numeric(source) && numeric(target)) return;
			// The numbers of an (i32 | null)[] are searched with its i32.
			const parts = type => type.kind === 'union' ? type.items : [type];
			if (boundary.mode === 'search' && parts(target).some(numeric) &&
				parts(source).every(item => numeric(item) || !this.types.assignable(item, target))) return;
			if (boundary.mode === 'copy' && target.type?.getSymbol()?.name === 'ArrayLike' &&
				numeric(this.types.element(source))) return;
		}
		const { newValues } = this.types, issue = newValues.placed(source, target, () => newValues.expression(sourceNode, target));
		if (issue && !this.fitsInScript(sourceNode, source, target)) this.error(at, SOUND_CODES.assignment, (message ? message + ': ' : '') + issue);
	}
	// TypeScript has compared the values of a script, and each read converts their storage.
	fitsInScript(node, source, target) {
		return this.options.machineReport?.shares && ts.isInJSFile(node) && !this.types.inScript(() => this.types.assignable(source, target));
	}
	// TypeScript takes the T of call<T>(record: T) from the { n: 5 } of a script itself. checkCall compares such a record with the parameter.
	isIndirect(node) {
		if (!ts.isInJSFile(node)) return false;
		while (ts.isParenthesizedExpression(node.parent) || ts.isObjectLiteralExpression(node.parent) || ts.isArrayLiteralExpression(node.parent) || ts.isPropertyAssignment(node.parent)) node = node.parent;
		const indirect = this.options.machineReport?.indirectArguments?.get(node.parent);
		return !!indirect && !indirect.isGeneric && indirect.some(item => item.value === node);
	}
	// The numeric checker names the joined value that has another number type.
	// Its error stops the build. Do not repeat it for the expression around it.
	isReported(node) {
		return !!this.options.machineReport?.mixed?.some(value => !!ts.findAncestor(value, item => item === node));
	}
	typeAt(node) {
		if (this.numericDestinations?.has(node)) return this.types.type(this.checker.getNumberType());
		return this.types.type(this.checker.getTypeAtLocation(node));
	}
	indexWrites() {
		const numericBindings = [];
		for (const file of this.files) walk(file, node => {
			if (!file.isDeclarationFile && (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) ||
				ts.isParameter(node) && node.initializer || ts.isBindingElement(node)))
				numericBindings.push(node);
			if (isWrite(node)) this.recordWrite(node.left, node);
			this.narrowing.index(node);
			if (ts.isDeleteExpression(node)) this.recordWrite(node.expression, node);
			if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) this.recordWrite(node.initializer,node);
			if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
				if ([ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) this.recordWrite(node.operand, node);
			}
			if (isFunction(node) && node.body) this.functions.set(node, this.functionReads(node));
		});
		return numericBindings;
	}
	run() {
		// No file path, SDK import or trusted implementation is an any exemption.
		for (const file of this.program.getSourceFiles()) walk(file, node => {
			if(ts.isTypeReferenceNode(node)||ts.isExpressionWithTypeArguments(node))this.checkTypeArguments(node);
			if (file.isDeclarationFile && isFunction(node)) { this.checkDeclarationContract(node); this.checkFunction(node); }
			if (node.kind === ts.SyntaxKind.AnyKeyword) this.error(node, SOUND_CODES.any, 'any is not supported; use a concrete type or an explicit union');
			if (node.kind === ts.SyntaxKind.UnknownKeyword) this.error(node,SOUND_CODES.unknown,'unknown is not supported; provide a concrete type, a resolved generic or an explicit union');
			if (ts.isJSDocTypeExpression(node)) walk(node.type, child => {
				if (child.kind === ts.SyntaxKind.JSDocAllType || child.kind === ts.SyntaxKind.JSDocUnknownType)
					this.error(child, SOUND_CODES.any, 'JSDoc catch-all types are not supported; provide a concrete type or an explicit union');
			});
		});
		const numericBindings = this.indexWrites();
		const visitSource = node => {
			this.visit(node);
			if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return;
			ts.forEachChild(node, visitSource);
		};
		if (!this.options.machineReport) this.numericDestinations = checkNumericBindings(this, numericBindings, name => this.error(name, SOUND_CODES.numeric,
			`Cannot infer a single integer or floating-point representation for '${name.text}'. Declare '${name.text}: number' for binary64 or choose an explicit numeric type such as i32 or f64.`));
		for (const file of this.files) visitSource(file);
		for (const file of this.files) walk(file, node => { if (ts.isExpressionWithTypeArguments(node) && ts.isHeritageClause(node.parent)) this.genericUses.push(node); });
		this.checkDelivered();
		// TypeScript and the types of the place can agree on a v: f64, although the copied function reads an i32.
		for (const node of this.copies) if (!this.diagnostics.some(({ file, start, length }) => file === node.getSourceFile() && start < node.end && start + length > node.pos))
			this.error(node, SOUND_CODES.assignment, lentIssue(this.types.newValues.lentFields.get(node)));
		this.types.inferred.settle(({ at, issue }) => this.error(at, SOUND_CODES.assignment, 'Store into a union: ' + issue + '. Another name shows this record as only one of the types. Write the type of the record where the program makes it'));
		this.diagnostics.sort((a, b) => a.file.fileName.localeCompare(b.file.fileName) || a.start - b.start || a.code - b.code);
		return this.diagnostics;
	}
	writeMember(target) {
		this.writeTargets.add(target);
		const symbol = this.memberSymbol(target);
		if (this.types.intrinsic(symbol) && this.checker.getTypeAtLocation(target).getCallSignatures().length) {
			this.error(target, SOUND_CODES.prototype, 'Verified builtin/native operations cannot be replaced; use a wrapper function');
			return;
		}
		const key = ts.isPropertyAccessExpression(target) ? target.name.text : this.checker.getTypeAtLocation(target.argumentExpression);
		if (fixedMember(symbol) || this.methodSlot(target.expression, key))
			this.error(target, SOUND_CODES.prototype, 'Cannot replace or delete a declared method or class prototype; use a method override or a writable callback field');
	}
	methodSlot(receiver, key) {
		// Inspect the actual receiver as well as its asserted view. A class cast
		// for an immediate common-member access cannot grant write permission.
		for (;;) {
			if (mayWriteMethod(this.checker, this.checker.getTypeAtLocation(receiver), key)) return true;
			if (!(ts.isAsExpression(receiver) || ts.isTypeAssertionExpression(receiver) || ts.isParenthesizedExpression(receiver) ||
				ts.isNonNullExpression(receiver) || ts.isSatisfiesExpression(receiver))) return false;
			receiver = receiver.expression;
		}
	}
	// Follow the identity of the selected signature, including aliases and
	// Function.call/apply. A user-defined method named assign is unrelated.
	assignArguments(node, intrinsic, signature) {
		let args = node.arguments;
		if (!args || !ts.isCallExpression(node)) return;
		if (intrinsic?.kind !== 'object-assign' && !this.types.intrinsic(signature?.declaration?.name, 'object-assign')) {
			const access = unparen(node.expression);
			if (!ts.isPropertyAccessExpression(access) && !ts.isElementAccessExpression(access)) return;
			const method = this.memberSymbol(access);
			if (!['call', 'apply'].includes(method?.name) || !this.types.intrinsic(method)) return;
			const operations = presentType(this.checker, access.expression).getCallSignatures();
			if (!operations.some(operation => this.types.intrinsic(operation.declaration?.name, 'object-assign'))) return;
			if (method.name === 'call') args = args.slice(1);
			else {
				const list = unparen(args[1]);
				args = list && ts.isArrayLiteralExpression(list) ? list.elements : undefined;
			}
		}
		if (!args || args.some(ts.isSpreadElement)) {
			this.error(node, SOUND_CODES.prototype, 'Object.assign requires explicit arguments to verify method ownership');
			return;
		}
		return args;
	}
	checkMethodCopies(target, source) {
		const destination = this.types.expression(target);
		// A fresh wrapper {...view} can copy hidden own keys from a narrower
		// alias. Only recursively visible literal sources close that hole.
		const visible = value => {
			value = unparen(value);
			if (ts.isSatisfiesExpression(value)) return visible(value.expression);
			return ts.isObjectLiteralExpression(value) &&
				value.properties.every(item => !ts.isSpreadAssignment(item) || visible(item.expression));
		};
		if ((!destination.fresh || destination.type?.getProperties().length) && this.types.expression(source).fresh && !visible(source))
			this.error(source, SOUND_CODES.prototype, 'Object.assign could replace a hidden method through a spread or indirect source; list the own fields explicitly');
		const visit = type => {
			if (type.isUnion()) return type.types.some(visit);
			return type.getProperties().some(property => this.methodSlot(target, property.name)) ||
				this.checker.getIndexInfosOfType(type).some(index => this.methodSlot(target, index.keyType));
		};
		if (visit(this.checker.getTypeAtLocation(source)))
			this.error(source, SOUND_CODES.prototype, 'Object.assign cannot replace a declared method or class prototype');
	}
	// A write through an assertion can leave the selector's narrowed type
	// unchanged even though its runtime value is now a method name.
	widenedSelector(node, seen = new Set()) {
		while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
			ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
		if (ts.isConditionalExpression(node)) return this.widenedSelector(node.whenTrue, seen) || this.widenedSelector(node.whenFalse, seen);
		const symbol = ts.isIdentifier(node) ? this.types.symbol(node) :
			ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) ? this.memberSymbol(node) : undefined;
		if (!symbol || seen.has(symbol)) return false;
		if (this.widenedSelectors.has(symbol)) return true;
		seen.add(symbol);
		const declaration = symbol.valueDeclaration;
		if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer &&
			this.widenedSelector(declaration.initializer, seen)) return true;
		return this.assignments.get(symbol)?.some(write => isWrite(write) && write.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			this.widenedSelector(write.right, seen));
	}
	recordWrite(target, node) {
		const original = target;
		let assertion;
		while (ts.isParenthesizedExpression(target) || ts.isAsExpression(target) || ts.isTypeAssertionExpression(target) ||
			ts.isNonNullExpression(target) || ts.isSatisfiesExpression(target)) {
			if (ts.isAsExpression(target) || ts.isTypeAssertionExpression(target)) assertion ??= target;
			target = target.expression;
		}
		if (assertion) {
			this.assertedWrites.set(unparen(original), target);
			const value = isWrite(node) && node.left === original && node.operatorToken.kind === ts.SyntaxKind.EqualsToken ? node.right : assertion;
			const symbol = ts.isIdentifier(target) ? this.types.symbol(target) : this.memberSymbol(target);
			if (symbol && !this.checker.isTypeAssignableTo(this.checker.getTypeAtLocation(value), this.checker.getTypeAtLocation(target)))
				this.widenedSelectors.add(symbol);
		}
		if (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) this.writeMember(target);
		if(ts.isSpreadElement(target) || ts.isSpreadAssignment(target)) return this.recordWrite(target.expression,node);
		const symbol = ts.isShorthandPropertyAssignment(target.parent) && target.parent.name === target
			? this.checker.getShorthandAssignmentValueSymbol(target.parent)
			: ts.isElementAccessExpression(target) ? this.memberSymbol(target) : this.types.symbol(target);
		if (symbol) { if (!this.assignments.has(symbol)) this.assignments.set(symbol, []); this.assignments.get(symbol).push(node); }
		if (ts.isArrayLiteralExpression(target)) for (const child of target.elements) this.recordWrite(child, node);
		if (target !== node && ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken)
			this.recordWrite(target.left, node);
		if (ts.isObjectLiteralExpression(target)) for (const child of target.properties) {
			if (ts.isPropertyAssignment(child)) this.recordWrite(child.initializer, node);
			else if (ts.isShorthandPropertyAssignment(child)) this.recordWrite(child.name, node);
			else if(ts.isSpreadAssignment(child)) this.recordWrite(child.expression,node);
		}
	}
	// N1 declaration preview. Never lower a namespace member or a new
	// conversion signature through an older numeric opcode. Use symbols
	// so that a local object with the same spelling still works.
	pendingNumericApi(node) {
		if (!ts.isIdentifier(node) || node.getSourceFile().isDeclarationFile || ts.isPartOfTypeNode(node) || ts.isTypeQueryNode(node.parent)) return;
		const symbol = ts.isShorthandPropertyAssignment(node.parent)
			? this.checker.getShorthandAssignmentValueSymbol(node.parent) : this.types.symbol(node);
		if (!this.types.isPrimitiveSymbol(symbol) || !symbol.declarations.some(ts.isModuleDeclaration)) return;
		// An indirect call or destructure would erase the trusted identity.
		let ref = node;
		while (ts.isParenthesizedExpression(ref.parent)) ref = ref.parent;
		const call = ref.parent;
		if (this.options.machineReport) {
			const callee = ts.isPropertyAccessExpression(call) && call.expression === ref ? call : ref;
			let parent = callee;
			while (ts.isParenthesizedExpression(parent.parent)) parent = parent.parent;
			if (this.options.machineReport.casts?.has(parent.parent)) return;
		}
		if (ts.isCallExpression(call) && call.expression === ref && call.arguments.length === 1
			&& symbol.name !== 'int' && symbol.name !== 'uint' && !ts.isSpreadElement(call.arguments[0])) {
			const arg = this.checker.getTypeAtLocation(call.arguments[0]);
			const base = this.checker.getBaseConstraintOfType(arg) ?? arg;
			if ((base.isUnion() ? base.types : [base]).every(t =>
				this.checker.isTypeAssignableTo(t, this.checker.getNumberType()) ||
				// f64 currently lowers through Number, which accepts malformed
				// text as NaN. Wait for the checked conversion before exposing it.
				(symbol.name !== 'f64' && this.checker.isTypeAssignableTo(t, this.checker.getStringType())))) return;
		}
		this.error(node, SOUND_CODES.unsupported, 'This machine numeric conversion or constant requires runtime support that is not available yet');
	}
	// { ...(on ? { a: 1 } : {}), b: 2 }: TypeScript expects b in the inner
	// literals, too. The check of the outer literal covers their fields.
	isSpread(node) {
		let { parent } = node;
		while (ts.isParenthesizedExpression(parent) || ts.isConditionalExpression(parent) || ts.isBinaryExpression(parent)) ({ parent } = parent);
		return ts.isSpreadAssignment(parent);
	}
	// const [a] = [...list, 1]: TypeScript gives such a slot no type.
	readsSpread(node) {
		let declaration = this.checker.getSymbolAtLocation(node)?.valueDeclaration;
		while (declaration && ts.isBindingElement(declaration)) declaration = declaration.parent.parent;
		const source = declaration?.initializer && ts.isBindingPattern(declaration.name) && ts.skipParentheses(declaration.initializer);
		return !!source && ts.isArrayLiteralExpression(source) && source.elements.some(ts.isSpreadElement);
	}
	visit(node) {
		const parent = node.parent;
		if (this.options.numerics === 'machine') this.pendingNumericApi(node);
		// Validate after gathering writes from every scope, including deferred callbacks.
		if (this.widenedSelectors.size && ts.isElementAccessExpression(node) && this.widenedSelector(node.argumentExpression)) {
			if (this.writeTargets.has(node))
				this.error(node, SOUND_CODES.prototype, 'A selector changed through an incompatible assertion could replace a declared method');
			else this.error(node, SOUND_CODES.assertion, 'Cannot read with a selector changed through an incompatible assertion');
		}
		if (ts.isPrivateIdentifier(node) && ts.isBinaryExpression(parent) && parent.left===node && parent.operatorToken.kind===ts.SyntaxKind.InKeyword) return;
		if (ts.isIdentifier(node) && parent && (ts.isJsxOpeningElement(parent) || ts.isJsxClosingElement(parent) || ts.isJsxSelfClosingElement(parent)) && parent.tagName === node && /^[a-z]/.test(node.text)) return;
		if (ts.isTypeNode(node) || node.getSourceFile().isDeclarationFile) {
			if (isFunction(node)) this.checkDeclarationContract(node);
			return;
		}
		if (ts.isExpressionNode(node) && !this.isDeclarationName(node) && this.typeAt(node).kind === 'any' && !this.untypedTarget(node) && !(ts.isYieldExpression(node) && ts.isExpressionStatement(node.parent)))
			this.error(node, SOUND_CODES.any, this.readsSpread(node) ? 'A pattern cannot read a position after a spread. Store the new list in a variable first, for example const list = [...items]' :
				ts.isElementAccessExpression(node) && ['number', 'native'].includes(this.typeAt(node.argumentExpression).kind) && this.typeAt(node.expression).kind === 'object' ?
					'This number can be another one than the keys of the record. Declare it first, for example const key: 1 | 5 = value' : 'Inferred any is not supported; declare a concrete type or an explicit union');
		if(ts.isExpressionNode(node) && !this.isDeclarationName(node) && !(ts.isYieldExpression(node) && ts.isExpressionStatement(parent))){const issue=this.types.unknownValue(this.types.expression(node));if(issue)this.error(node,SOUND_CODES.unknown,'Unresolved executable type ('+issue+'): unknown is not supported; provide a concrete type, a resolved generic or an explicit union');}
		if((ts.isVariableDeclaration(node)||ts.isPropertyDeclaration(node)||ts.isParameter(node)) && node.name){const issue=this.types.unknownValue(this.typeAt(node.name));if(issue)this.error(node.name,SOUND_CODES.unknown,'Unresolved binding type ('+issue+'): unknown is not supported; provide a concrete type, a resolved generic or an explicit union');}
		if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isParameter(node)) && node.exclamationToken && !isProjectedCatchBinding(node))
			this.error(node.exclamationToken, SOUND_CODES.initialization, 'Definite-assignment assertions are forbidden; initialize the value before use');
		if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isParameter(node)) && node.initializer) {
			if (node.type) this.compare(node.initializer, this.types.type(this.checker.getTypeFromTypeNode(node.type)), node.initializer, 'Initializer');
			else if (ts.isBindingPattern(node.name)) { /* Inferred binding kinds are retained by SoundTypes.bindingValue. */ }
		}
		if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && node.parent.parent.initializer) {
			const source = this.types.expression(node.parent.parent.initializer), property = this.types.property(source, nameOf(node.propertyName ?? node.name), node);
			if (this.types.needsReceiver(property?.declaration)) this.error(node, SOUND_CODES.receiver, 'A this-using method cannot be destructured; wrap the receiver call in an arrow');
		}
		if(ts.isBindingElement(node)&&node.dotDotDotToken&&ts.isObjectBindingPattern(node.parent)&&(!node.parent.parent.initializer||!this.plainRecord(node.parent.parent.initializer)))this.error(node,SOUND_CODES.unsupported,'Object rest needs a proven plain-record source; copy explicit fields for prototype-bearing values');
		if (ts.isBindingElement(node) && node.initializer) {
			// A numeric binding is a slot of its own. The numeric pass joins the
			// width of the item with the width of its default. It can also hold the null of the item.
			const scalar = type => ['native', 'number', 'undefined', 'null'].includes(type.kind) || type.kind === 'union' && type.items.every(scalar);
			const target = this.typeAt(node.name);
			if (!this.options.machineReport?.bindings?.has(node) || !scalar(target) || !scalar(this.types.expression(node.initializer)))
				this.compare(node.initializer, target, node.initializer, 'Destructuring default');
		}
		if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) this.checkAssertion(node);
		if (ts.isSpreadAssignment(node) && !this.plainRecord(node.expression)) this.error(node,SOUND_CODES.unsupported,'Object spread requires a proven plain record with own data fields; copy explicit fields when the source may have prototype members or accessors');
		if (ts.isSatisfiesExpression(node)) this.compare(node.expression, this.types.type(this.checker.getTypeFromTypeNode(node.type)), node, 'satisfies');
		if (isWrite(node)) this.checkAssignment(node);
		else if (ts.isBinaryExpression(node)) { this.checkNumericOperands(node); this.checkInGuard(node); }
		if(ts.isThrowStatement(node)){const issue=this.errorType?this.types.assignable(this.types.expression(node.expression),this.errorType):'the verified Error protocol is unavailable';if(issue)this.error(node.expression,SOUND_CODES.exception,'Thrown values must satisfy the Error protocol with string name and message: '+issue);}
		if (ts.isReturnStatement(node)) this.checkReturn(node);
		if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) this.checkArrow(node);
		if (ts.isCallExpression(node) || ts.isNewExpression(node)) this.checkCall(node);
		if (ts.isObjectLiteralExpression(node)) for(const property of node.properties) if(property.name && ts.isComputedPropertyName(property.name)) { const key=this.checker.getTypeAtLocation(property.name.expression); if(!(key.flags & (ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral | ts.TypeFlags.UniqueESSymbol))) this.error(property.name,SOUND_CODES.unsupported,'Computed object keys require a known literal key; use an explicitly typed dictionary for dynamic keys'); }
		if (ts.isObjectLiteralExpression(node) && !ts.isInJSFile(node) && !ts.isAssignmentTarget(node) && this.types.newValues.borrowsThis(node) && this.types.newValues.misfits.has(node)) this.copies.push(node);
		if (ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node)) {
			const inferredBinding=ts.isVariableDeclaration(node.parent)&&ts.isBindingPattern(node.parent.name)&&!node.parent.type;
			const contextual = inferredBinding || this.isSpread(node) || ts.isYieldExpression(node.parent) && node.parent.asteriskToken ? undefined : contextualType(this.checker, node);
			// checkCall already compared this literal with the instantiated
			// Set<T> parameter. TS's original contextual Iterable<number>
			// predates the constructor's machine-width projection.
			// A fully resolved numeric pattern checks each copy in
			// checkWriteTarget. Its TS context can erase the original widths.
			if (contextual && !this.options.machineReport?.inferredSets?.has(node.parent) && !this.inferredLiteral(node) &&
				!this.options.machineReport?.patternLiterals?.has(node) &&
				// The SDK's generic A is inferred from the caller. Compare a fresh
				// Function.apply list with each actual callee slot in checkCall.
				!this.options.machineReport?.appliedLists?.has(node) && !this.isIndirect(node)) {
				const owner = ts.isReturnStatement(node.parent) ? functionOwner(node.parent) : node.parent;
				const worker = ts.isObjectLiteralExpression(node) && this.types.inferredWorker(owner);
				const exact = worker && worker.target.type === contextual ? worker.value :
					this.options.machineReport && ts.isObjectLiteralExpression(node) &&
					(this.checker.getContextualType(node)?.flags & ts.TypeFlags.Any) ? this.arrayPushLiteral(node) : undefined;
				this.compare(node, exact ?? this.types.type(contextual), node, 'Literal');
			}
		}
		if (ts.isJsxExpression(node) && node.expression) {
			const contextual = this.checker.getContextualType(node.expression);
			const target = contextual && this.types.type(contextual);
			// Text between tags can be a number of any type. The compiler converts it.
			const text = ts.isJsxElement(node.parent) && ['native', 'number'].includes(this.types.expression(node.expression).kind) && target?.kind === 'union' && target.items.some(item => item.kind === 'native');
			if (target && !text) this.compare(node.expression, target, node.expression, 'JSX property');
		}
		if (ts.isArrayLiteralExpression(node) && node.elements.some(ts.isOmittedExpression) && !ts.isAssignmentTarget(node))
			this.error(node, SOUND_CODES.holes, 'Sparse array literals are forbidden; initialize every element');
		if (ts.isDeleteExpression(node) && ts.isElementAccessExpression(node.expression) && this.isArray(node.expression.expression))
			this.error(node, SOUND_CODES.holes, 'Deleting an array element creates a hole; use splice instead');
		if (ts.isForOfStatement(node)) {
			this.checkIteration(node.expression, !!node.awaitModifier);
			this.checkIterationTarget(node);
		}
		if (ts.isForInStatement(node) && !ts.isVariableDeclarationList(node.initializer)) this.checkWriteTarget(node.initializer, { kind: 'string' }, 'For-in assignment');
		if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) {
			this.checkUnionStore(node.operand, { kind: this.typeAt(node.operand).kind === 'bigint' ? 'bigint' : 'number' });
			this.checkLengthStore(node.operand, () => node.operator === ts.SyntaxKind.MinusMinusToken ? 'less' : undefined);
		}
		if(ts.isSpreadElement(node) && !(ts.isArrayLiteralExpression(node.parent)&&isWrite(node.parent.parent)&&node.parent.parent.left===node.parent))this.checkIteration(node.expression,false);
		if(ts.isVariableDeclaration(node)&&ts.isArrayBindingPattern(node.name)&&node.initializer)this.checkIteration(node.initializer,false);
		if(ts.isYieldExpression(node)&&node.asteriskToken&&node.expression)this.checkIteration(node.expression,hasModifier(functionOwner(node),ts.SyntaxKind.AsyncKeyword),node);
		if (ts.isAwaitExpression(node)) { this.checkThenable(node.expression, 'await'); this.noteDelivery(this.types.expression(node.expression)); }
		// p.then(() => { ... }) takes no value.
		const isUnread = call => { const handler = call.arguments[0] && unparen(call.arguments[0]); return !!handler && isFunction(handler) && !handler.parameters.length; };
		if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'then' && !isUnread(node) && this.noteDelivery(this.types.expression(node.expression.expression)))
			this.error(node, SOUND_CODES.assignment, 'No Promise delivers another Promise, so this callback gets another type than its parameter shows. Await the value first');
		if (ts.isCallExpression(node) || ts.isNewExpression(node)) this.genericUses.push(node);
		if (ts.isYieldExpression(node) && node.expression && !node.asteriskToken) {
			const owner = functionOwner(node), signature = owner && this.checker.getSignatureFromDeclaration(owner);
			const type = signature && this.checker.getReturnTypeOfSignature(signature);
			if (owner?.type && type?.objectFlags & ts.ObjectFlags.Reference) { const yielded = this.checker.getTypeArguments(type)[0]; if (yielded) this.compare(node.expression, this.types.type(yielded), node.expression, 'Yield'); }
		}
		if (isFunction(node)) { this.checkDeclarationContract(node); this.checkFunction(node); this.checkClassDecoratorBody(node); }
		if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) this.checkClass(node);
		if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) this.checkNarrowing(node);
		if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) this.checkHidden(node, this.narrowing.hidden(node));
		if (ts.isIdentifier(node) && !this.isDeclarationName(node)) this.checkDirectTdz(node);
		if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) this.checkMethodExtraction(node);
		this.checkText(node);
		if (ts.isExpressionNode(node) && this.typeAt(node).kind === 'void' && !this.voidDiscarded(node))
			this.error(node, SOUND_CODES.void, 'A void result cannot be stored, narrowed or used; discard the call result');
	}
	isDeclarationName(node) {
		const parent = node.parent;
		return parent?.name === node && !ts.isShorthandPropertyAssignment(parent) ||
			ts.isPropertyAccessExpression(parent) && parent.name === node ||
			ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isImportClause(parent) ||
			ts.isQualifiedName(parent) || ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent);
	}
	voidDiscarded(node) {
		const parent = node.parent;
		if (ts.isExpressionStatement(parent) || ts.isVoidExpression(parent)) return true;
		if (ts.isForStatement(parent) && (parent.initializer === node || parent.incrementor === node)) return true;
		// The comma's left operand is discarded. Its right operand inherits the
		// surrounding context, which may still store or test the result.
		if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.CommaToken)
			return parent.left === node || this.voidDiscarded(parent);
		if (ts.isArrowFunction(parent) && parent.body === node) return true;
		if (ts.isReturnStatement(parent)) {
			const owner = functionOwner(parent), signature = owner && this.checker.getSignatureFromDeclaration(owner);
			return signature && this.types.type(this.checker.getReturnTypeOfSignature(signature)).kind === 'void';
		}
		if (this.isDeclarationName(node)) return true;
		if (ts.isParenthesizedExpression(parent)) return this.voidDiscarded(parent);
		return false;
	}
	plainRecord(node) {
		const proof={active:new Set(),roots:0};
		return this.recordOrigin(node,proof) && proof.roots>0;
	}
	originPrivateField(node) {
		if(!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return;
		const symbol=this.memberSymbol(node),declaration=symbol?.valueDeclaration;
		return declaration && ts.isPropertyDeclaration(declaration) && (hasModifier(declaration,ts.SyntaxKind.PrivateKeyword) || ts.isPrivateIdentifier(declaration.name)) ? {symbol,declaration} : undefined;
	}
	originFieldValues(field,proof,check) {
		if(proof.active.has(field.symbol)) return true;
		proof.active.add(field.symbol);
		const values=[];
		if(field.declaration.initializer)values.push(field.declaration.initializer);
		for(const write of this.assignments.get(field.symbol) ?? []) {
			if(!isWrite(write) || write.operatorToken.kind!==ts.SyntaxKind.EqualsToken) return false;
			values.push(write.right);
		}
		const valid=values.length>0 && values.every(value=>check.call(this,value,proof));
		proof.active.delete(field.symbol);
		return valid;
	}
	recordOrigin(node,proof) {
		node=unparen(node);if(!node)return false;
		if(ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node))return this.recordOrigin(node.expression,proof);
		const type=this.types.expression(node);
		if(type.nativeOrigin || ['array','tuple'].includes(type.kind) || type.classType)return false;
		const field=this.originPrivateField(node);
		if(field)return this.originFieldValues(field,proof,this.recordOrigin);
		if(proof.active.has(node))return false;
		proof.active.add(node);
		let valid=false;
		if(ts.isObjectLiteralExpression(node)) {
			valid=node.properties.every(property=>ts.isSpreadAssignment(property)?this.recordOrigin(property.expression,proof):!ts.isGetAccessorDeclaration(property)&&!ts.isSetAccessorDeclaration(property)&&nameOf(property.name)!=='__proto__');
			if(valid)proof.roots++;
		} else if(ts.isIdentifier(node)) {
			const symbol=this.types.symbol(node),declaration=symbol?.valueDeclaration;
			if(declaration && !isProjectedCatchBinding(declaration) && ts.isVariableDeclaration(declaration) && declaration.initializer && !(this.assignments.get(symbol)?.length))valid=this.recordOrigin(declaration.initializer,proof);
		} else if(ts.isConditionalExpression(node))valid=this.recordOrigin(node.whenTrue,proof)&&this.recordOrigin(node.whenFalse,proof);
		else if(ts.isCallExpression(node)) {
			const intrinsic=this.types.intrinsic(node.expression);
			if(intrinsic?.kind==='object-create' && node.arguments[0]?.kind===ts.SyntaxKind.NullKeyword || intrinsic?.plainResult) {valid=true;proof.roots++;}
			else if(intrinsic?.kind==='object-assign')valid=node.arguments.every(argument=>this.recordOrigin(argument,proof));
			else if(ts.isPropertyAccessExpression(node.expression) && ['pop','shift','at'].includes(node.expression.name.text) && intrinsic)valid=this.recordArrayOrigin(node.expression.expression,proof);
			else {
				const declaration=this.checker.getResolvedSignature(node)?.declaration;
				if(declaration?.body && !hasModifier(declaration,ts.SyntaxKind.AsyncKeyword) && !proof.active.has(declaration)) {
					proof.active.add(declaration);const returns=[];
					const visit=child=>{if(isFunction(child)&&child!==declaration)return;if(ts.isReturnStatement(child))returns.push(child.expression);else ts.forEachChild(child,visit);};visit(declaration.body);
					valid=returns.length>0 && returns.every(value=>this.recordOrigin(value,proof));proof.active.delete(declaration);
				}
			}
		}
		proof.active.delete(node);return valid;
	}
	recordArrayOrigin(node,proof) {
		node=unparen(node);
		if(ts.isArrayLiteralExpression(node))return node.elements.every(element=>!ts.isSpreadElement(element)&&!ts.isOmittedExpression(element)&&this.recordOrigin(element,proof));
		const field=this.originPrivateField(node);if(!field)return false;
		if(proof.active.has(field.symbol))return true;
		if(!this.originFieldValues(field,proof,this.recordArrayOrigin))return false;
		proof.active.add(field.symbol);
		let valid=true;
		walk(field.declaration.parent,reference=>{
			if(!valid || !ts.isPropertyAccessExpression(reference) && !ts.isElementAccessExpression(reference) || this.memberSymbol(reference)!==field.symbol)return;
			const parent=reference.parent;
			if(isWrite(parent)&&parent.left===reference)return;
			if(ts.isPropertyAccessExpression(parent)) {
				if(parent.name.text==='length')return;
				const call=parent.parent;
				if(!ts.isCallExpression(call)||call.expression!==parent){valid=false;return;}
				if(['pop','shift','at','slice'].includes(parent.name.text))return;
				if(['push','unshift'].includes(parent.name.text)){valid=call.arguments.every(value=>this.recordOrigin(value,proof));return;}
			}
			valid=false;
		});
		proof.active.delete(field.symbol);return valid;
	}
	checkAssertion(node) {
		if (ts.isTypeReferenceNode(node.type) && ts.isIdentifier(node.type.typeName) && node.type.typeName.text === 'const') return;
		// a = b = { v: 1 }: the compiler names the type of the inner assignment, which is not a claim of the program.
		if (isProjected(node.type) && ts.isBinaryExpression(ts.skipParentheses(node.expression)) && ts.skipParentheses(node.expression).operatorToken.kind === ts.SyntaxKind.EqualsToken) return;
		const type = this.checker.getTypeFromTypeNode(node.type), target = this.types.type(type), { newValues } = this.types;
		// An assertion can name a number that the value does not show, such as v as 1 | 5 for an i32.
		const isShown = this.checker.isTypeAssignableTo(this.checker.getTypeAtLocation(node.expression), type);
		const issue = newValues.placed(this.types.expression(node.expression), target, () => newValues.expression(node.expression, target), '', new Set(), isShown);
		if (issue && !this.provenClassCast(node.expression, target) && !this.commonMemberCast(node)) this.error(node, SOUND_CODES.assertion, 'Unsafe type assertion: ' + issue + '; narrow with instanceof or a checked guard first');
	}
	commonMemberCast(node) {
		let access = node.parent; while (ts.isParenthesizedExpression(access)) access = access.parent;
		if (!ts.isPropertyAccessExpression(access) && !ts.isElementAccessExpression(access)) return false;
		const name = ts.isPropertyAccessExpression(access) ? access.name.text : nameOf(access.argumentExpression);
		if (name === undefined || name.startsWith('#')) return false;
		const target = this.types.type(this.checker.getTypeFromTypeNode(node.type)), destination = this.types.property(target, name, access);
		const source = this.types.expression(node.expression), alternatives = source.kind === 'union' ? source.items : [source];
		if (!target.classType || !destination || !alternatives.length) return false;
		const writing = isWrite(access.parent) && access.parent.left === access || ts.isDeleteExpression(access.parent) || ts.isPostfixUnaryExpression(access.parent) || ts.isPrefixUnaryExpression(access.parent);
		return alternatives.every(value => {
			if (!value.classType) return false;
			const field = this.types.property(value, name, access);
			if (!field || field.declaration && (hasModifier(field.declaration, ts.SyntaxKind.PrivateKeyword) || hasModifier(field.declaration, ts.SyntaxKind.ProtectedKeyword))) return false;
			// A compatible public signature alone cannot justify changing
			// which implementation receives the compiler's private schema.
			if (this.httpJson && (field.declaration === this.httpJson) !== (destination.declaration === this.httpJson)) return false;
			if (field.optional && !destination.optional || this.types.assignable(field.value, destination.value)) return false;
			if (writing && (field.readonly || this.types.assignable(destination.write ?? destination.value, field.write ?? field.value))) return false;
			return true;
		});
	}
	provenClassCast(expression, target, seen = new Set()) {
		expression = unparen(expression);
		if (!target.classType || !expression || seen.has(expression)) return false; seen.add(expression);
		if (ts.isNewExpression(expression)) { const type = this.typeAt(expression); return type.classType && this.types.derivesFrom(type.type, target.symbol); }
		if (ts.isIdentifier(expression)) {
			const declaration = this.types.symbol(expression)?.valueDeclaration;
			return !!(declaration && ts.isVariableDeclaration(declaration) && (declaration.parent.flags & ts.NodeFlags.Const) && declaration.initializer && this.provenClassCast(declaration.initializer, target, seen));
		}
		if (ts.isConditionalExpression(expression)) return this.provenClassCast(expression.whenTrue, target, new Set(seen)) && this.provenClassCast(expression.whenFalse, target, new Set(seen));
		return false;
	}
	checkIterationTarget(node) {
		const target = node.initializer;
		const declaration = ts.isVariableDeclarationList(target) ? target.declarations[0] : undefined;
		// An ordinary loop declaration inherits the element's effective type.
		if (declaration && !declaration.type) return;
		const value = this.types.iterationElement(this.types.expression(node.expression), !!node.awaitModifier);
		if (!value) return; // checkIteration reports an unresolved protocol.
		if (!declaration) return this.checkWriteTarget(target, value, 'For-of assignment');
		const issue = this.types.assignable(value, this.types.type(this.checker.getTypeFromTypeNode(declaration.type)));
		if (issue) this.error(declaration, SOUND_CODES.assignment, 'For-of declaration: ' + issue);
	}
	// written is the expression of the value, if the source shows one.
	checkWriteTarget(target, source, context, fallback, given, written = given) {
		target = unparen(target);
		given &&= unparen(given);
		written &&= unparen(written);
		if (ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
			fallback = target.right;
			target = unparen(target.left);
		}
		const store = this.options.machineReport?.patternStores?.get(target);
		if (store) {
			// Only the numeric member is converted. Keep all other arms so
			// invalid writes and nullable inputs still require a proof. A 5
			// that nothing converts stays a member of 0.5 | 5, and so does the member of an enum.
			const isMember = part => store.from === store.to && (part.literal ?? part.members ?? part.enumeration) !== undefined && !this.types.assignable(part, this.writableType(target));
			const project = part => part.kind !== 'number' && part.kind !== 'native' || isMember(part) ? part :
				store.to === 'f64' ? { kind: 'number' } : { kind: 'native', name: store.to };
			source = source.kind === 'union' ? this.types.union(source.items.map(project)) : project(source);
		}
		if (fallback) {
			const present = (source.kind === 'union' ? source.items : [source]).filter(item => item.kind !== 'undefined');
			source = this.types.union([...present, this.types.expression(fallback)]);
		}
		const array = ts.isArrayLiteralExpression(target);
		if (!array && !ts.isObjectLiteralExpression(target)) {
			const place = this.writableType(target), issue = this.types.assignable(source, place);
			// The list in [a.v, b.v] = [b.v, a.v] shows only number for the 1 | 5 of a script. Each store converts its own value.
			const isHidden = issue && given && this.options.machineReport?.shares && !this.types.assignable(this.types.expression(given), place);
			if (issue && !isHidden) this.error(target, SOUND_CODES.assignment, context + ': ' + issue);
			else this.checkUnionStore(target, source);
			this.checkLengthStore(target, () => {
				const changes = (fallback ? [written, fallback] : [written]).map(value => this.lengthChange(target, value));
				return changes.every(Boolean) ? changes.find(change => change === 'less') ?? 'clear' : undefined;
			});
			return;
		}
		// [[key]] = map throws if the map is empty, before it writes key.
		if (array && source.kind === 'union')
			source = this.types.union(source.items.filter(item => item.kind !== 'undefined' && item.kind !== 'null'));
		const elements = array ? target.elements : target.properties;
		for (const [index, element] of elements.entries()) {
			if (ts.isOmittedExpression(element)) continue;
			if (ts.isSpreadAssignment(element) || ts.isSpreadElement(element)) {
				this.error(element, SOUND_CODES.unsupported, 'Rest assignment requires a complete own-field/element proof; use explicit assignments');
				continue;
			}
			const child = ts.isPropertyAssignment(element) ? element.initializer : ts.isShorthandPropertyAssignment(element) ? element.name : element;
			const key = element.name && ts.isComputedPropertyName(element.name) ?
				literalKey(this.checker.getTypeAtLocation(element.name.expression)) : nameOf(element.name);
			if (!array && key === undefined) {
				this.error(element, SOUND_CODES.unsupported, 'A destructuring write requires a known property key');
				continue;
			}
			const value = array ? this.types.element(source, index) : this.types.property(source, key, element)?.value;
			const own = array && given && ts.isArrayLiteralExpression(given) && !given.elements.some(ts.isSpreadElement) ? given.elements[index] : undefined;
			const part = array ? written && ts.isArrayLiteralExpression(written) && !written.elements.some(ts.isSpreadElement) ? written.elements[index] : undefined : fieldValue(written, key);
			if (value) this.checkWriteTarget(child, value, context, element.objectAssignmentInitializer, own, part ?? null);
		}
	}
	/** The arrays that a value can be, also as a member of a union or as the constraint of a T. The result of a match is one too. */
	arraysOf(node) {
		const arms = item => item.kind === 'union' ? item.items.flatMap(arms) : item.kind === 'parameter' ? item.constraint ? arms(item.constraint) : [] : [item];
		return arms(this.types.expression(node)).filter(item => ['array', 'tuple'].includes(item.kind) || item.type && isList(this.checker, item.type));
	}
	// The names that a.b, a['b'] and a[key] can reach.
	keysOf(access) {
		if (ts.isPropertyAccessExpression(access)) return [access.name.text];
		return [...new Set(keyTypes(this.checker, this.checker.getTypeAtLocation(access.argumentExpression)).map(literalKey))];
	}
	// What list.length = value does if value cannot be larger than the length: 'clear' for 0, 'less' for list.length - 2.
	lengthChange(target, value, owner = ts.skipOuterExpressions(target).expression) {
		const slot = access => {
			access = ts.skipOuterExpressions(access);
			if (!ts.isPropertyAccessExpression(access) && !ts.isElementAccessExpression(access)) return;
			const keys = this.keysOf(access);
			return access.expression.getText() + (keys.length === 1 && keys[0] ? '.' + keys[0] : '[' + access.argumentExpression.getText());
		};
		value &&= ts.skipOuterExpressions(value);
		if (!value || !owner) return;
		if (ts.isNumericLiteral(value)) return Number(value.text) === 0 ? 'clear' : undefined;
		const own = target ? slot(target) : owner.getText() + '.length', isOwn = node => slot(node) === own;
		return isOwn(value) || ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.MinusToken && isOwn(value.left) && isCount(value.right) ? 'less' : undefined;
	}
	// A longer array would have holes. This holds for every store that can reach its length: list.length,
	// list['length'], and list[key] with a key of the type 0 | 'length'.
	checkLengthStore(target, change) {
		target = ts.skipOuterExpressions(target);
		if (!ts.isPropertyAccessExpression(target) && !ts.isElementAccessExpression(target)) return;
		const keys = this.keysOf(target), lists = keys.includes('length') ? this.arraysOf(target.expression) : [];
		if (!lists.length) return;
		change = change();
		if (keys.length === 1) {
			if (!change) this.error(target, SOUND_CODES.holes, 'Array length may only shrink; use push, splice or append at array.length');
			return;
		}
		// The elements and the length share one expression, and 300 does not fit a u8.
		const parts = lists.flatMap(list => { const element = this.types.element(list); return element?.kind === 'union' ? element.items : [element]; });
		const narrow = change !== 'clear' && parts.find(part => part?.kind === 'native' && ['i8', 'u8', 'i16', 'u16'].includes(part.name));
		const issue = !change ? 'an array length may only shrink' : narrow ? 'the length of an array does not fit ' + narrow.name : undefined;
		if (issue) this.error(target, SOUND_CODES.holes, "This key can be 'length', and " + issue + ". Test the key first, for example with key !== 'length'");
	}
	// TypeScript shows i32 | string for the v of an x: { v: i32 } | { v: string } and accepts x.v = 'q'.
	// Another name can know this record as a { v: i32 }, so the value has to fit each record that x can be.
	checkUnionStore(target, value) {
		target = unparen(target);
		const isElement = ts.isElementAccessExpression(target);
		if (ts.isInJSFile(target) || !isElement && !ts.isPropertyAccessExpression(target)) return;
		// The k of r[k] = 'q' can be 'a' or 'b'.
		const index = isElement && this.checker.getTypeAtLocation(target.argumentExpression), owner = this.types.expression(target.expression);
		for (const key of index ? new Set((index.isUnion() ? index.types : [index]).map(literalKey)) : [target.name.text]) {
			const issue = this.unionStoreIssue(owner, key, value, target, target.expression);
			if (issue) return this.error(target, SOUND_CODES.assignment, 'Store into a union: ' + issue + '. Test which of the types it is before the store');
		}
	}
	// at and record name the store for a report that has to wait for the rest of the program.
	unionStoreIssue(owner, key, value, at, record) {
		const arms = item => item.kind === 'union' ? item.items : [item], owners = arms(owner).filter(item => !['null', 'undefined'].includes(item.kind));
		if (owners.length < 2) return;
		// The text or number itself does not matter here, only how the program stores it.
		const kindOf = item => item.kind === 'number' || item.kind === 'native' ? 'number' : item.kind === 'void' ? 'undefined' : item.kind;
		const isPlain = item => ['number', 'string', 'boolean', 'bigint', 'null', 'undefined'].includes(kindOf(item));
		const fits = (item, place) => isPlain(item) ? arms(place).some(part => kindOf(part) === kindOf(item)) : !this.types.assignable(item, place);
		const fieldOf = item => {
			if (['array', 'tuple'].includes(item.kind) && key !== 'length') return this.types.element(item, item.kind === 'tuple' && key !== undefined ? Number(key) : undefined);
			const field = key !== undefined && this.types.property(item, key);
			if (field) return field.optional ? this.types.union([field.write ?? field.value, { kind: 'undefined' }]) : field.write ?? field.value;
			const element = item.kind === 'object' && item.type && this.checker.getIndexInfosOfType(item.type)[0]?.type;
			return element && this.types.type(element, item.substitutions);
		};
		// The only texts, numbers or booleans that a part can have.
		const valuesOf = part => part.literal !== undefined ? [part.literal] : part.members ?? (part.type?.flags & ts.TypeFlags.NumberLiteral ? [part.type.value] :
			part.type?.flags & ts.TypeFlags.BigIntLiteral ? [(part.type.value.negative ? '-' : '') + part.type.value.base10Value] : undefined);
		const places = owners.map(fieldOf);
		const isAlike = (a, b) => arms(a).every(part => fits(part, b)) && arms(b).every(part => fits(part, a));
		const slotOf = (item, name) => {
			const field = item.kind === 'tuple' ? item.items[name] && { value: item.items[name] } : this.types.property(item, name);
			return field ? field.optional ? this.types.union([field.value, { kind: 'undefined' }]) : field.value : { kind: 'undefined' };
		};
		if (!places.every(Boolean)) return;
		for (const item of arms(value)) {
			const { inferred, narrowing } = this.types;
			let refusing = owners.filter((_, i) => !fits(item, places[i]));
			// if (typeof r.v === 'string') r.v = 'q' has found the { v: string } already.
			const shown = refusing.length && key !== undefined && at !== record && this.checker.getNonNullableType(this.checker.getTypeAtLocation(record)), symbol = shown && this.checker.getPropertyOfType(shown, key);
			// if (typeof r[0] === 'string') r[0] = 'q' has found the string[].
			const elements = shown && !symbol ? this.types.parts(shown).map(part => this.checker.getIndexInfosOfType(part)[0]?.type) : [];
			const declared = symbol ? this.checker.getTypeOfSymbol(symbol) : elements.length && elements.every(Boolean) ? this.checker.getUnionType(elements) : undefined;
			const possible = declared && narrowing?.possible(at, declared).map(type => kindOf(this.types.type(type)));
			if (possible) refusing = refusing.filter(part => arms(fieldOf(part)).some(place => possible.includes(kindOf(place))));
			if (refusing.length) {
				const issue = this.types.assignable(item, places[owners.indexOf(refusing[0])]) ?? 'the value does not fit every type';
				if (!refusing.every(part => inferred.isInferred(part)) || refusing.length === owners.length) return issue;
				// A test of this field can then show the other fields of a record that takes the value.
				const taking = owners.filter((_, i) => fits(item, places[i])), changes = name => name !== key && refusing.some(other => taking.some(part => !isAlike(slotOf(other, name), slotOf(part, name))));
				const isDiscriminant = places.some(place => arms(place).some(part => ['null', 'undefined'].includes(kindOf(part)) || valuesOf(part)));
				const hasOthers = isDiscriminant && [...refusing, ...taking].some(part => part.type?.getProperties().some(({ name }) => changes(name)));
				if (hasOthers && !taking.every(part => inferred.isInferred(part))) return 'another ' + key + ' changes the types of the other fields; make a new record';
				inferred.later({ at, issue, records: refusing, taking, differs: hasOthers ? changes : undefined, owner: this.checker.getNonNullableType(this.checker.getTypeAtLocation(record)), key,
					accepts: other => { const place = fieldOf(other); return !!place && fits(item, place); } });
				continue;
			}
			// x.kind = 'b' makes a { kind: 'b' } of each other record, so the fields of a { kind: 'b' } have to agree.
			// A value that TypeScript does not know can be any of the listed ones, or another one.
			const listed = places.flatMap(place => arms(place).filter(part => kindOf(part) === kindOf(item)).flatMap(part => valuesOf(part) ?? []));
			for (const value of listed.length ? valuesOf(item) ?? new Set(kindOf(item) === 'boolean' ? ['true', 'false'] : [...listed, undefined]) : []) {
				const accepts = place => arms(place).some(part => kindOf(part) === kindOf(item) && (valuesOf(part)?.includes(value) ?? true)), taking = owners.filter((_, i) => accepts(places[i]));
				for (const [i, other] of owners.entries()) {
					if (accepts(places[i]) || !taking.length || !['object', 'tuple'].includes(other.kind)) continue;
					// The record keeps the fields that a { kind: 'b' } does not show.
					if (!taking.some(part => (part.kind === 'tuple' ? part.items.map((_, i) => String(i)) : part.type?.getProperties().map(field => field.name))?.every(name => name === key || isAlike(slotOf(other, name), slotOf(part, name))))) return 'another ' + key + ' changes the types of the other fields; make a new record';
				}
			}
		}
	}
	// A function that awaits a Promise<T> gets a T. If T were a Promise<i32>, it would get the i32,
	// because no Promise delivers another Promise. A call can hand on such a T of its own.
	noteDelivery(promise) {
		const arms = item => item?.kind === 'union' ? item.items : item ? [item] : [];
		for (const item of arms(promise)) if (this.types.isPromise(item)) for (const part of arms(item.args[0])) {
			if (part.kind === 'parameter') this.delivered.add(part.type);
			else if (this.types.isPromise(part)) return true;
		}
		return false;
	}
	checkDelivered() {
		for (const parameter of this.types.delivered) this.delivered.add(parameter);
		if (!this.delivered.size) return;
		const uses = [], arms = item => item.kind === 'union' ? item.items.flatMap(arms) : [item];
		for (const node of this.genericUses) {
			if (!ts.isExpressionWithTypeArguments(node)) {
				const bindings = this.types.callBindings(node), signature = this.checker.getResolvedSignature(node), declaration = signature?.declaration;
				for (const [parameter, value] of bindings) uses.push({ node, parameter, items: arms(value) });
				// The rules above find no T for a T | Promise<T> or for a field of a { v: T }.
				const names = declaration?.typeParameters ?? (declaration && ts.isConstructorDeclaration(declaration) ? declaration.parent.typeParameters : undefined);
				for (const [index, type] of (names ? this.checker.getTypeArgumentsForResolvedSignature(signature) ?? [] : []).entries()) {
					const parameter = names[index] && this.checker.getTypeAtLocation(names[index]);
					if (parameter && !bindings.has(parameter)) uses.push({ node, parameter, items: arms(this.types.type(type)) });
				}
				continue;
			}
			const parameters = this.types.symbol(node.expression)?.declarations?.find(item => item.typeParameters)?.typeParameters ?? [];
			for (const [index, item] of (node.typeArguments ?? []).entries()) if (parameters[index]) {
				const parameter = this.checker.getTypeAtLocation(parameters[index]), type = this.checker.getTypeFromTypeNode(item);
				uses.push({ node, parameter, items: arms(this.types.type(type)) });
				// A call through the interface reaches the class that awaits.
				if (type.flags & ts.TypeFlags.TypeParameter) uses.push({ node, parameter: type, items: [this.types.type(parameter)] });
			}
			// The T of a method belongs to the method, also if an interface or a base class declares it.
			const owner = node.parent.parent, base = this.checker.getTypeAtLocation(node);
			for (const member of owner.members) if (ts.isMethodDeclaration(member) && member.typeParameters && !ts.isComputedPropertyName(member.name)) {
				const others = this.checker.getPropertyOfType(base, member.name.text)?.declarations?.find(item => item.typeParameters)?.typeParameters ?? [];
				for (const [index, item] of member.typeParameters.entries()) if (others[index]) {
					const [own, other] = [item, others[index]].map(at => this.checker.getTypeAtLocation(at));
					uses.push({ node, parameter: own, items: [this.types.type(other)] }, { node, parameter: other, items: [this.types.type(own)] });
				}
			}
		}
		for (let isChanged = true; isChanged;) {
			isChanged = false;
			for (const { parameter, items } of uses) if (this.delivered.has(parameter)) for (const item of items)
				if (item.kind === 'parameter' && !this.delivered.has(item.type)) { this.delivered.add(item.type); isChanged = true; }
		}
		for (const { node, parameter, items } of uses) if (this.delivered.has(parameter) && items.some(item => this.types.isPromise(item)))
			this.error(node, SOUND_CODES.assignment, `${parameter.symbol.name} is a Promise here, but the called code awaits a Promise<${parameter.symbol.name}>, and no Promise delivers another Promise. Await the value first`);
	}
	// A store through 0 | 'length' takes the type of the elements. TypeScript shows only the i32 of the length for an f64[].
	// The 'index' | 'length' of a match result names no element.
	mixedElement(node) {
		node = unparen(node);
		const type = item => this.checker.getTypeAtLocation(item), isElement = key => !key.isStringLiteral() || isLengthKey(key) || Number.isInteger(Number(key.value));
		return ts.isElementAccessExpression(node) && readsLength(this.checker, type(node.expression), type(node.argumentExpression)) && keyTypes(this.checker, type(node.argumentExpression)).every(isElement) ? this.types.element(this.types.expression(node.expression)) : undefined;
	}
	writableType(node) {
		node=unparen(node);
		const element = this.mixedElement(node);
		if (element) return element;
		node=this.assertedWrites.get(node) ?? node;
		if(ts.isIdentifier(node)){const symbol=this.types.symbol(node),declaration=symbol?.valueDeclaration;if(declaration){if(declaration.type)return this.types.type(this.checker.getTypeFromTypeNode(declaration.type));const value=this.types.expression(node);if(this.types.containsNative(value))return value;return this.types.type(this.checker.getTypeOfSymbolAtLocation(symbol,declaration));}}
		if(ts.isPropertyAccessExpression(node)||ts.isElementAccessExpression(node)){const symbol=this.memberSymbol(node),name=symbol?.name;const field=name && this.types.property(this.types.expression(node.expression),name,node);if(field)return field.write ?? field.value;}
		return this.typeAt(node);
	}

	checkIteration(expression,asynchronous,delegation) {
		const source=this.types.expression(expression),alternatives=source.kind==='union'?source.items:[source];
		const owner=delegation && functionOwner(delegation),signature=owner && this.checker.getSignatureFromDeclaration(owner),generator=signature && this.types.type(this.checker.getReturnTypeOfSignature(signature));
		for(const value of alternatives){
			const protocol=this.types.protocolIterator(value,asynchronous);
			if(!protocol){this.error(expression,SOUND_CODES.unsupported,'Iteration requires a resolved iterator protocol');continue;}
			const iterator=protocol.value,nextArgs=delegation?[this.types.union([{kind:'undefined'},generator?.args[2] ?? {kind:'undefined'}])]:[];
			let issue=this.types.protocolCall(value,protocol.methodName,[],true) ?? this.types.protocolCall(iterator,'next',nextArgs,true) ?? this.types.protocolCall(iterator,'return',[]) ?? this.types.iteratorOutputIssue(iterator,protocol.asynchronous);
			if(!issue&&delegation){
				const completion=generator?.args[1]?.kind==='void'?{kind:'undefined'}:generator?.args[1] ?? {kind:'undefined'};
				if(!this.types.property(iterator,'return') && this.types.assignable(completion,{kind:'undefined'}))issue='delegation through a next-only cursor cannot prove its hidden return method accepts this completion type';
				issue=issue ?? this.types.protocolCall(iterator,'throw',[this.errorType ?? {kind:'unknown'}]) ??
					this.types.protocolCall(iterator,'return',[this.types.union([{kind:'undefined'},generator?.args[1]?.kind==='void'?{kind:'undefined'}:generator?.args[1] ?? {kind:'undefined'}])]);
				const yielded=this.types.iterationElement(value,asynchronous);
				if(!issue && yielded && generator?.args[0])issue=this.types.assignable(yielded,generator.args[0]);
			}
			if(issue)this.error(expression,SOUND_CODES.assignment,'Automatic iterator call: '+issue);
		}
	}
	// JavaScript declares "let value;" without a type. TypeScript follows the
	// assigned types, so each read has one and each store accepts any.
	untypedTarget(node) {
		if (!(node.flags & ts.NodeFlags.JavaScriptFile) || !ts.isIdentifier(node) || !ts.isBinaryExpression(node.parent) ||
			node.parent.left !== node || node.parent.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return false;
		const declaration = this.types.symbol(node)?.valueDeclaration;
		return !!declaration && ts.isVariableDeclaration(declaration) && !declaration.initializer && !ts.getJSDocType(declaration) &&
			ts.isVariableStatement(declaration.parent.parent);
	}
	checkAssignment(node) {
		if (this.untypedTarget(node.left)) return;
		const op = node.operatorToken.kind;
		const logical = op === ts.SyntaxKind.AmpersandAmpersandEqualsToken || op === ts.SyntaxKind.BarBarEqualsToken || op === ts.SyntaxKind.QuestionQuestionEqualsToken;
		// Widening the read view cannot change the variable, array slot or
		// setter that receives the result. Check the actual store, including
		// the result of a compound operation, against the original destination.
		const target = this.assertedWrites.get(unparen(node.left));
		if (!ts.isObjectLiteralExpression(node.left) && !ts.isArrayLiteralExpression(node.left))
			this.checkUnionStore(target ?? node.left, logical || op === ts.SyntaxKind.EqualsToken ? this.types.expression(node.right) : this.typeAt(node));
		if (target) this.compare(logical || op === ts.SyntaxKind.EqualsToken ? node.right : node,
			this.writableType(target), node, 'Write through a type assertion');
		if (logical) {
			// The conditional store has the same write contract as '=' even if
			// the old value is narrowed to a falsy or nullish branch.
			if (!target) this.compare(node.right, this.writableType(node.left), node, 'Logical assignment');
		} else if (op === ts.SyntaxKind.EqualsToken) {
			if (ts.isObjectLiteralExpression(node.left) || ts.isArrayLiteralExpression(node.left)) {
				if (ts.isArrayLiteralExpression(node.left)) this.checkIteration(node.right, false);
				this.checkWriteTarget(node.left, this.types.expression(node.right), 'Destructuring assignment', undefined, node.right);
			} else if (!target) {
				const effective = this.types.expression(node.left);
				this.compare(node.right, this.mixedElement(node.left) ?? (this.types.containsNative(effective) ? effective : this.typeAt(node.left)), node, 'Assignment');
			}
		} else {
			const left = this.types.expression(node.left), right = this.types.expression(node.right);
			// The emitter concatenates a numeric RHS only for a proven string
			// destination. A number += string must still fail the write check.
			const concat = this.options.machineReport && op === ts.SyntaxKind.PlusEqualsToken && left.kind === 'string' &&
				(this.checker.getTypeAtLocation(node.left).flags & ts.TypeFlags.StringLike) &&
				(this.checker.getTypeAtLocation(node).flags & ts.TypeFlags.StringLike);
			if (!concat && !this.options.machineReport?.operations?.has(node) && !this.options.machineReport?.scriptUpdates.has(node) && (left.kind === 'native' || right.kind === 'native') && (left.kind !== right.kind || left.name !== right.name) && !(left.kind === 'native' && this.types.nativeLiteral(node.right, left.name)))
				this.error(node, SOUND_CODES.assignment, 'Compound arithmetic requires the same native numeric kind; convert explicitly');
		}
		if (!ts.isObjectLiteralExpression(node.left) && !ts.isArrayLiteralExpression(node.left)) this.checkLengthStore(node.left, () =>
			op === ts.SyntaxKind.EqualsToken ? this.lengthChange(node.left, node.right) : op === ts.SyntaxKind.MinusEqualsToken && isCount(node.right) ? 'less' : undefined);
		if (ts.isElementAccessExpression(node.left) && this.isArray(node.left.expression) && ts.isNumericLiteral(node.left.argumentExpression)) {
			const declaration = this.types.symbol(node.left.expression)?.valueDeclaration, initializer = declaration?.initializer;
			if (initializer && ts.isArrayLiteralExpression(initializer) && Number(node.left.argumentExpression.text) > initializer.elements.length)
				this.error(node.left, SOUND_CODES.holes, 'This array write can create a hole; append at array.length instead');
		}
	}
	checkInGuard(node) {
		if (node.operatorToken.kind !== ts.SyntaxKind.InKeyword || ts.isPrivateIdentifier(node.left)) return;
		const right = this.typeAt(node.right);
		const source = right.kind === 'parameter' ? right.constraint : right;
		if (source?.kind !== 'union') return;
		const key = this.checker.getTypeAtLocation(node.left);
		const keys = this.checker.getBaseConstraintOfType(key) ?? key;
		for (const candidate of keys.isUnion() ? keys.types : [keys]) {
			const name = literalKey(candidate);
			if (name === undefined) continue;
			const fields = source.items.map(item => this.types.property(item, name, node));
			if (fields.some(field => !field) && fields.some(field => field && field.value.kind !== 'unknown')) {
				this.error(node, SOUND_CODES.narrowing, 'An in-test cannot prove a property type across open object alternatives; check the value or use a discriminant');
				return;
			}
		}
	}
	checkNumericOperands(node) {
		// The number rules fold 60 * 60 * HOURS to one constant.
		if (this.options.machineReport?.operations?.has(node) || this.options.machineReport?.constant?.(node)) return;
		if (this.options.machineReport && mixedBigIntOrder(this.checker, node)) return;
		if (![ts.SyntaxKind.PlusToken,ts.SyntaxKind.MinusToken,ts.SyntaxKind.AsteriskToken,ts.SyntaxKind.SlashToken,ts.SyntaxKind.PercentToken,ts.SyntaxKind.AmpersandToken,ts.SyntaxKind.BarToken,ts.SyntaxKind.CaretToken,ts.SyntaxKind.LessThanLessThanToken,ts.SyntaxKind.GreaterThanGreaterThanToken,ts.SyntaxKind.EqualsEqualsEqualsToken,ts.SyntaxKind.ExclamationEqualsEqualsToken,ts.SyntaxKind.LessThanToken,ts.SyntaxKind.LessThanEqualsToken,ts.SyntaxKind.GreaterThanToken,ts.SyntaxKind.GreaterThanEqualsToken].includes(node.operatorToken.kind)) return;
		const left = this.types.expression(node.left), right = this.types.expression(node.right);
		if (this.options.machineReport &&
			(node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken) &&
			[left, right].some(t => t.kind === 'undefined' || t.kind === 'null')) return;
		if (node.operatorToken.kind === ts.SyntaxKind.PlusToken && [left, right].some(value =>
			value.kind === 'string' || value.kind === 'union' && value.items.every(item => item.kind === 'string'))) return;
		if (left.kind !== 'native' && right.kind !== 'native') return;
		if (left.kind === 'native' && right.kind === 'native' && left.name === right.name) return;
		const native = left.kind === 'native' ? left : right, other = left.kind === 'native' ? node.right : node.left;
		if (this.types.nativeLiteral(other, native.name)) return;
		this.error(node, SOUND_CODES.assignment, 'Native arithmetic requires matching numeric kinds or a representable numeric literal; convert ordinary number values explicitly');
	}
	isArray(node) { return ['array', 'tuple'].includes(this.types.expression(node).kind); }
	// The numeric pass takes the type arguments of these calls from the
	// literal itself. The original context still shows the widened number.
	inferredLiteral(node) {
		const { exactCalls, structuredCalls } = this.options.machineReport ?? {};
		for (let { parent } = node; exactCalls && parent; { parent } = parent) {
			if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) return exactCalls.has(parent);
			if (ts.isReturnStatement(parent) || ts.isArrowFunction(parent)) {
				const owner = ts.findAncestor(parent, ts.isFunctionLike);
				return !owner.type && ts.isCallExpression(owner.parent) && structuredCalls.has(owner.parent);
			}
			if (!ts.isParenthesizedExpression(parent) && !ts.isArrayLiteralExpression(parent) && !ts.isObjectLiteralExpression(parent) &&
				!ts.isPropertyAssignment(parent) && !ts.isConditionalExpression(parent) && !ts.isAsExpression(parent) && !ts.isNonNullExpression(parent) &&
				!(ts.isBinaryExpression(parent) && ['??', '||', '&&'].includes(ts.tokenToString(parent.operatorToken.kind)))) return false;
		}
		return false;
	}
	expectedReturn(owner) {
		if (!owner) return;
		const worker = this.types.inferredWorker(owner);
		if (worker) return worker.value;
		const source = !owner.type && this.options.machineReport?.adapters?.get(owner)?.output.from;
		if (source) return source === 'f64' ? { kind: 'number' } : { kind: 'native', name: source };
		if (this.options.machineReport?.scriptCalls?.has(owner.parent) && owner.parent.arguments[0] === owner) return { kind: 'number' };
		// A contextual () => void discards the computed result. In
		// particular, TypeScript infers number for () => counter.value++
		// even when the increment and write-back are exact machine words.
		if (this.options.machineReport && !owner.type && !hasModifier(owner, ts.SyntaxKind.AsyncKeyword) &&
			(ts.isArrowFunction(owner) || ts.isFunctionExpression(owner))) {
			const target = this.checker.getContextualType(owner);
			// Uncontextualized arrows have no declared return boundary.
			// The numeric pass assigns their inferred machine result.
			if (!target) return;
			const inferred = this.options.machineReport.inferredCallbackResults?.get(owner);
			if (inferred) return inferred === 'f64' ? { kind: 'number' } : { kind: 'native', name: inferred };
			const signatures = this.checker.getNonNullableType(target).getCallSignatures();
			if (signatures.length === 1) {
				const result = this.checker.getReturnTypeOfSignature(signatures[0]);
				if (result.flags & ts.TypeFlags.Void) return { kind: 'void' };
				// A typed arrow field keeps its declared result width. TS can
				// widen the implementation's integer expression to number.
				// Call arguments use the instantiated callback contract below.
				if (!ts.isCallExpression(owner.parent) && signatures[0].declaration?.type && this.types.nativeKind(result))
					return this.types.type(result);
			}
		}
		if (!owner.type && (ts.isCallExpression(owner.parent) || ts.isNewExpression(owner.parent))) {
			const call = owner.parent, declaration = this.checker.getResolvedSignature(call)?.declaration, { parameters: slots = [] } = this.checker.getResolvedSignature(call) ?? {};
			// Every callback of pipe(5, x => x + 1, x => x * 2) after the first one belongs to the rest parameter.
			const index = Math.min(call.arguments.indexOf(owner), slots.at(-1)?.valueDeclaration?.dotDotDotToken ? slots.length - 1 : Infinity);
			const parameter = declaration?.parameters.filter(item=>!(ts.isIdentifier(item.name) && item.name.text==='this'))[index];
			const bindings=this.types.callBindings(call), resolved=slots[index];
			const type = resolved && !this.types.widensResult(call) && ![...bindings.values()].some(value=>this.types.needsEffective(value)) ? this.checker.getTypeOfSymbolAtLocation(resolved,call) : parameter && this.checker.getTypeAtLocation(parameter);
			// With callbacks.push(() => v), the rest slot is an array
			// of functions, not the callback itself. Select its declared
			// element before testing the callback's result type.
			const rest = resolved?.valueDeclaration?.dotDotDotToken && this.checker.getTypeOfSymbolAtLocation(resolved, call);
			const callback = rest ? this.checker.isArrayType(rest) ? this.checker.getTypeArguments(rest)[0]
				: this.checker.getIndexTypeOfType(rest, ts.IndexKind.Number) : type;
			// Promise reaction operands include null and undefined. Obtain the
			// actual callback signature before instantiating its result.
			const signature = callback && placeCalls(this.checker, callback)[0];
			if (signature) {
				const returned = this.checker.getReturnTypeOfSignature(signature);
				if (!hasModifier(owner, ts.SyntaxKind.AsyncKeyword)) return this.types.type(returned, bindings);
				// The type parameter of map(async () => value) holds the promise.
				return this.types.promiseValue(this.types.type(this.checker.getPromisedTypeOfPromise(returned) ?? returned, bindings));
			}
		}
		const signature = this.checker.getSignatureFromDeclaration(owner);
		if (!signature) return;
		let type = this.checker.getReturnTypeOfSignature(signature);
		// TypeScript shows only number for the 5 of const f: () => i32 | null = () => 5,
		// and the result of v => v for a (v: string | i32) => string | f64 converts to f64.
		const place = !owner.type && !owner.asteriskToken && (ts.isArrowFunction(owner) || ts.isFunctionExpression(owner)) && !ts.isInJSFile(owner) && this.checker.getContextualType(owner);
		const calls = place ? placeCalls(this.checker, place) : [];
		const delivered = type => hasModifier(owner, ts.SyntaxKind.AsyncKeyword) ? this.checker.getPromisedTypeOfPromise(type) ?? type : type;
		const holdsNumbers = (type, depth = 0) => depth < 4 && this.types.parts(type).some(part => this.types.nativeKind(part) || part.flags & ts.TypeFlags.Number || this.checker.isArrayType(part) && holdsNumbers(this.checker.getTypeArguments(part)[0], depth + 1) ||
			part.getCallSignatures().some(call => holdsNumbers(this.checker.getReturnTypeOfSignature(call), depth + 1)) ||
			!part.isClassOrInterface() && !!(part.objectFlags & ts.ObjectFlags.Anonymous) && part.getProperties().some(field => holdsNumbers(this.checker.getTypeOfSymbol(field), depth + 1)));
		if (calls.length === 1 && !calls[0].typeParameters && holdsNumbers(delivered(this.checker.getReturnTypeOfSignature(calls[0])))) type = this.checker.getReturnTypeOfSignature(calls[0]);
		type = delivered(type);
		if (owner.asteriskToken && type.objectFlags & ts.ObjectFlags.Reference) type = this.checker.getTypeArguments(type)[1] ?? type;
		return this.types.type(type);
	}
	checkReturn(node) {
		const owner = functionOwner(node), expected = this.expectedReturn(owner);
		if (!node.expression || !expected) return;
		if (hasModifier(owner, ts.SyntaxKind.AsyncKeyword)) this.checkThenable(node.expression, 'async return');
		if (!owner.type && !ts.isConstructorDeclaration(owner) && !this.checker.getContextualType(owner)) return;
		if (expected.kind !== 'void') { let value=this.types.expression(node.expression); if(ts.isInJSFile(node))value=this.types.compared(value,expected,true); const issue=this.types.newValues.placed(hasModifier(owner,ts.SyntaxKind.AsyncKeyword)?this.types.promiseValue(value):value,expected,()=>this.types.newValues.expression(node.expression,expected)); if(issue)this.error(node.expression,SOUND_CODES.assignment,'Return: '+issue); }
	}
	checkArrow(node) {
		const expected = this.expectedReturn(node);
		if (hasModifier(node, ts.SyntaxKind.AsyncKeyword)) {
			this.checkThenable(node.body, 'async return');
			if (!node.type && !this.checker.getContextualType(node)) return;
		}
		if (expected && expected.kind !== 'void') { let value=this.types.expression(node.body); if(ts.isInJSFile(node))value=this.types.compared(value,expected,true); const issue=this.types.newValues.placed(hasModifier(node,ts.SyntaxKind.AsyncKeyword)?this.types.promiseValue(value):value,expected,()=>this.types.newValues.expression(node.body,expected)); if(issue)this.error(node.body,SOUND_CODES.assignment,'Arrow return: '+issue); }
	}
	checkTypeArguments(node) {
		if(!node.typeArguments?.length)return;const symbol=this.types.symbol(node.typeName ?? node.expression),declaration=symbol?.declarations?.find(item=>item.typeParameters?.length);if(!declaration)return;
		for(let index=0;index<node.typeArguments.length;index++){const argument=node.typeArguments[index],parameter=declaration.typeParameters[index];if(!parameter?.constraint)continue;const value=this.types.type(this.checker.getTypeFromTypeNode(argument));if(!this.types.needsEffective(value))continue;const constraint=this.types.type(this.checker.getTypeFromTypeNode(parameter.constraint)),issue=this.types.assignable(value,constraint);if(issue)this.error(argument,SOUND_CODES.assignment,'Generic constraint: '+issue);}
	}

	checkDecoratorInitialization(node) {
		const symbol=this.types.symbol(node.expression), trusted=this.types.intrinsic(symbol);
		if(!trusted || !symbol?.declarations?.some(declaration=>nameOf(declaration.name)==='addInitializer' && ['ClassMethodDecoratorContext','ClassGetterDecoratorContext','ClassSetterDecoratorContext'].includes(nameOf(declaration.parent?.name)) && this.types.intrinsic(this.types.symbol(declaration.parent.name))))return;
		let callback=unparen(node.arguments?.[0]);
		if(callback && ts.isIdentifier(callback)){const declaration=this.types.symbol(callback)?.valueDeclaration;callback=declaration && (isFunction(declaration)?declaration:declaration.initializer && unparen(declaration.initializer));}
		if(!callback || !isFunction(callback) || !callback.body){this.error(node,SOUND_CODES.initialization,'A method decorator initializer needs an inspectable callback that does not use the incomplete receiver');return;}
		walk(callback.body,child=>{if(child.kind===ts.SyntaxKind.ThisKeyword)this.error(child,SOUND_CODES.initialization,'Method decorator initializers run before instance or static fields; the incomplete receiver cannot be read, called, captured or published');});
	}
	checkClassDecoratorBody(node) {
		if(!node.body || node.parameters.length<2)return;
		const context=this.typeAt(node.parameters[1]);
		if(context.symbol?.name!=='ClassDecoratorContext' || !this.types.intrinsic(context.symbol))return;
		const value=this.types.symbol(node.parameters[0].name);
		const visit=child=>{
			if(isFunction(child))return;
			if(ts.isIdentifier(child) && this.types.symbol(child)===value){
				const parent=child.parent, access=(ts.isPropertyAccessExpression(parent)||ts.isElementAccessExpression(parent)) && parent.expression===child;
				const name=access ? nameOf(parent.name ?? parent.argumentExpression):undefined;
				const returning=ts.isReturnStatement(parent) && parent.expression===child;
				const extending=ts.isExpressionWithTypeArguments(parent) && parent.expression===child && parent.parent?.token===ts.SyntaxKind.ExtendsKeyword;
				if(!returning && !extending && !(access && ['name','length','prototype'].includes(name)))this.error(child,SOUND_CODES.initialization,'Class decorators run before static field initialization; defer receiver reads or publication to context.addInitializer');
			}
			ts.forEachChild(child,visit);
		};
		visit(node.body);
	}
	// This is a bounded diagnostic, not a proof that every generic/structural
	// value has a plain runtime representation. Snapshot validates unproven origins
	// and returns Error before exposing an unsupported value as the caller type.
	snapshotDataIssue(value, node, path = "props", seen = new Set(), depth = 0, budget = { remaining: 512 }) {
		for (let count = 0; node && count < 16; count++) {
			node = unparen(node);
			if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) { node = node.expression; continue; }
			const declaration = ts.isIdentifier(node) && this.types.symbol(node)?.valueDeclaration;
			if (declaration && ts.isVariableDeclaration(declaration) && declaration.parent.flags & ts.NodeFlags.Const && declaration.initializer) { node = declaration.initializer; continue; }
			break;
		}
		if (!value || depth > 48 || --budget.remaining < 0 || ["parameter", "unresolved", "never"].includes(value.kind)) return;
		if (["native", "number", "string", "boolean", "null", "undefined"].includes(value.kind)) return;
		if (value.kind === "union") {
			for (const item of value.items) { const issue = this.snapshotDataIssue(item, node, path, new Set(seen), depth + 1, budget); if (issue) return issue; }
			return;
		}
		if (value.classType) return path + " is a class instance; pass an explicit plain data record";
		if (value.nativeOrigin || this.options.trustedIntrinsics?.get(value.symbol)?.kind === "promise") return path + " uses native storage; pass plain scalar/array/record data";
		if (["symbol", "bigint", "void"].includes(value.kind)) return path + " has unsupported " + value.kind + " data";
		if (value.type?.getCallSignatures().length || value.type?.getConstructSignatures().length) return path + " contains a function or constructor";
		if (node && ts.isNewExpression(unparen(node)) && value.kind !== "array") return path + " is a constructed instance; pass an explicit plain data record";
		const identity = value.type ?? value;
		if (seen.has(identity)) return;
		seen.add(identity);
		if (value.kind === "array") return this.snapshotDataIssue(this.types.element(value), undefined, path + "[]", seen, depth + 1, budget);
		if (value.kind === "tuple") {
			for (let index = 0; index < value.items.length; index++) { const issue = this.snapshotDataIssue(value.items[index], undefined, path + "[" + index + "]", new Set(seen), depth + 1, budget); if (issue) return issue; }
			return;
		}
		for (const name of new Set([...(value.type?.getProperties().map(field => field.name) ?? []), ...(value.fields?.keys() ?? [])])) {
			if (name.startsWith("__@")) return path + " contains a symbol-keyed property";
			const field = this.types.property(value, name, node);
			if (!field) continue;
			if (field.getter || field.write || field.declaration && (ts.isGetAccessorDeclaration(field.declaration) || ts.isSetAccessorDeclaration(field.declaration))) return path + "." + name + " is an accessor; snapshot its value into a plain field first";
			const property = node && ts.isObjectLiteralExpression(node) ? node.properties.find(item => nameOf(item.name) === name) : undefined;
			const expression = property && ts.isShorthandPropertyAssignment(property) ? property.name : property?.initializer ?? field.declaration?.initializer;
			const issue = this.snapshotDataIssue(field.value, expression, path + "." + name, new Set(seen), depth + 1, budget);
			if (issue) return issue;
		}
		for (const index of value.type ? this.checker.getIndexInfosOfType(value.type) : []) {
			const issue = this.snapshotDataIssue(this.types.type(index.type, value.substitutions), undefined, path + "[key]", new Set(seen), depth + 1, budget);
			if (issue) return issue;
		}
	}
	// The minimal SDK library can give a push argument a contextual
	// `any` despite an exact instantiated rest parameter. Check the literal
	// again against that element, only after proving receiver identity.
	// An inferred union including the new value is never proof of T.
	arrayPushLiteral(node) {
		const call = node.parent;
		if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return;
		const signature = this.checker.getResolvedSignature(call), method = signature?.declaration;
		if (method?.name?.text !== 'push' || !method.parameters[0]?.dotDotDotToken ||
			!this.types.intrinsic(method.parent.name, 'array-constructor') ||
			!this.types.intrinsic(method.name, 'declaration') || signature.parameters.length !== 1) return;
		const array = this.types.expression(call.expression.expression);
		const rest = this.types.type(this.checker.getTypeOfSymbolAtLocation(signature.parameters[0], call));
		if (array.kind !== 'array' || array.readonly || rest.kind !== 'array') return;
		const element = this.types.element(rest);
		// Compare the instantiated TS element to the declared receiver first.
		// The effective view can additionally carry exact machine field widths.
		const receiver = this.types.type(presentType(this.checker, call.expression.expression));
		if (receiver.kind === 'array' && element.kind === 'object' && element.type &&
			element === this.types.element(receiver)) return this.types.element(array);
	}
	// What the elements hold that only this callback can reach.
	newElements(node, signature) {
		const { expression, arguments: [callback] = [] } = node, { declaration } = signature;
		if (!callback || !ts.isPropertyAccessExpression(expression) || !['map', 'forEach', 'some', 'every', 'findIndex', 'reduce'].includes(expression.name.text) || expression.name.text === 'reduce' && node.arguments.length < 2 ||
			!['Array', 'ReadonlyArray'].includes(declaration?.parent?.name?.text) || !this.types.trustedIntrinsics.has(this.types.symbol(declaration.parent.name))) return;
		// The last parameter is the list itself.
		const [own] = this.checker.getTypeAtLocation(callback).getCallSignatures();
		return own?.parameters.length < (expression.name.text === 'reduce' ? 4 : 3) && !own.declaration?.parameters.some(item => item.dotDotDotToken) ? this.types.newValues.element(expression.expression) : undefined;
	}
	checkCall(node) {
		if (ts.isNewExpression(node)) this.checkStaticConstruction(node);
		if(ts.isCallExpression(node))this.checkDecoratorInitialization(node);
		const intrinsic = this.types.intrinsic(node.expression), signature = this.checker.getResolvedSignature(node);
		const binding = this.nativeCallbacks?.get(signature?.declaration);
		if (binding) {
			const value = node.arguments?.at(-1);
			if (!value || binding.parameters.length !== node.arguments.length || !callbackMatches(value, binding.callback, this))
				this.error(value ?? node, SOUND_CODES.assignment, `Native callback requires a direct synchronous (value: i32) => ${binding.callback} function or a const reference to one`);
			else if (this.options.facts) (this.options.facts.nativeCallbacks ??= new WeakMap()).set(node, binding);
		}
		if (intrinsic?.kind === "snapshot-props" && node.arguments?.[intrinsic.argument]) {
			const argument = node.arguments[intrinsic.argument], issue = this.snapshotDataIssue(this.types.expression(argument), argument);
			if (issue) this.error(argument, SOUND_CODES.unsupported, "SSR snapshot: " + issue);
		}
		if (intrinsic?.kind === 'prototype-mutation') this.error(node, SOUND_CODES.prototype, 'Prototype mutation is unsupported; use nominal classes');
		if (intrinsic?.kind === 'object-create' && node.arguments?.[0]?.kind !== ts.SyntaxKind.NullKeyword)
			this.error(node, SOUND_CODES.prototype, 'Object.create only accepts null; use new Class() for class instances');
		if (intrinsic?.kind === 'promise-resolve' && node.arguments?.[0]) this.checkThenable(node.arguments[0], 'Promise.resolve');
		if (intrinsic?.kind === 'array-constructor' && node.arguments?.length === 1 && this.types.expression(node.arguments[0]).kind === 'number') {
			const parent = node.parent, filled = ts.isPropertyAccessExpression(parent) && parent.name.text === 'fill' &&
				ts.isCallExpression(parent.parent) && parent.parent.expression === parent && parent.parent.arguments.length === 1;
			if (!filled) this.error(node, SOUND_CODES.holes, 'A length-only Array allocation creates holes; immediately fill every element');
		}
		const copies = this.assignArguments(node, intrinsic, signature);
		if (copies?.length > 1) {
			const target = this.types.expression(copies[0]);
			if(target.nativeOrigin)this.error(node,SOUND_CODES.prototype,'Object.assign cannot mutate native storage or replace its operations');
			for (const argument of copies.slice(1)) {
				this.checkMethodCopies(copies[0], argument);
				const source = this.types.expression(argument);
				if(!this.plainRecord(argument))this.error(argument,SOUND_CODES.unsupported,'Object.assign sources need proven own data properties; copy explicit fields from class or native values');
				if (!source.fresh && (!target.fresh || target.type?.getProperties().length)) this.error(argument, SOUND_CODES.assignment, 'Object.assign needs a fresh source with known own keys when mutating typed fields; construct a fresh object explicitly');
				if (source.type && this.checker.getIndexInfosOfType(source.type).length && !target.fresh) this.error(argument, SOUND_CODES.assignment, 'Object.assign cannot prove indexed source keys safe for an aliased target');
				for (const property of source.type?.getProperties() ?? []) {
					const destination = this.types.property(target, property.name, argument), value = this.types.property(source, property.name, argument);
					if (property.name === 'length' && this.arraysOf(copies[0]).length && !this.lengthChange(undefined, fieldValue(unparen(argument), 'length'), copies[0]))
						this.error(argument, SOUND_CODES.holes, 'Array length may only shrink; use push, splice or append at array.length');
					else if (!destination && !target.fresh) this.error(argument, SOUND_CODES.assignment, 'Object.assign may not change an aliased object shape; construct a fresh object');
					else if (destination?.readonly) this.error(argument, SOUND_CODES.assignment, 'Object.assign cannot write readonly field ' + property.name);
					else if (destination && value) { const issue = this.types.assignable(value.value, destination.value) ?? this.unionStoreIssue(target, property.name, value.value, argument, copies[0]); if (issue) this.error(argument, SOUND_CODES.assignment, 'Object.assign ' + property.name + ': ' + issue); }
				}
			}
		}
		if (!signature) return;
		const received = ts.isCallExpression(node) && !ts.isInJSFile(node) ? this.types.newValues.shared.received(node) : undefined;
		if (received !== undefined) this.error(node.arguments[0], SOUND_CODES.assignment, lentIssue(received));
		// The generic Function.call/apply signature can reflect the caller's
		// tuple. Also check actual callee contracts, including the receiver.
		const indirect = this.options.machineReport?.indirectArguments?.get(node) ?? [], given = new Map();
		if (indirect.isPartial) this.error(node, SOUND_CODES.unsupported, 'A generic function needs each argument by itself in call() or apply(). Call it directly');
		if (indirect.isGeneric) for (const { value, type } of indirect) this.types.infer(type, this.types.expression(value), given);
		for (const { value, formal, type } of indirect) {
			const target = this.types.parameterType(this.types.type(type, given), formal);
			if (indirect.isGeneric && this.types.assignable(this.types.expression(value), target)) this.error(value, SOUND_CODES.assignment, 'A generic function cannot prove this argument in call() or apply(). Call it directly');
			else {
				// TypeScript does not show the parameter to a callback in call(), so its new numbers have no type.
				const issue = isFunction(unparen(value)) && !unparen(value).type && this.types.assignable(this.types.expression(value), target);
				if (issue) this.error(value, SOUND_CODES.assignment, 'Write the result type of this callback in call() or apply(), or call the function directly: ' + issue);
				else this.compare(value, target, value, 'Indirect argument');
			}
		}
		// f.apply(undefined, list) and f.call(undefined, ...list) hand on each element of the list.
		for (const { list, start } of indirect.lists ?? []) {
			const source = this.types.expression(list), isTuple = source.kind === 'tuple';
			const items = isTuple ? source.items : indirect.places.slice(start).concat(indirect.rest ?? []).map(() => this.types.element(source));
			for (const [i, item] of items.entries()) {
				const place = indirect.places[start + i] ?? indirect.rest;
				const issue = place && item && this.types.assignable(item, this.types.parameterType(this.types.type(place.type), place.formal));
				if (issue) { this.error(list, SOUND_CODES.assignment, 'Indirect argument: ' + issue); break; }
			}
		}
		// Exact SDK Math and console calls have already checked each scalar.
		// Their editor-only tuple constraints cannot express machine promotion.
		const conversion = this.options.machineReport?.scalarIntrinsics?.has(node) || ['number-conversion', 'numeric-conversion'].includes(intrinsic?.kind) ||
			this.types.isPrimitiveSymbol(this.types.symbol(node.expression)) && this.types.nativeKind(this.checker.getReturnTypeOfSignature(signature));
		if (!conversion) {
			const bindings = this.types.callBindings(node);
			// [{ next: 'a' }, { next: null }].map(text) hands each new record to text alone.
			const elements = this.newElements(node, signature);
			if (elements?.levels > 0) for (const [parameter, value] of bindings)
				if (parameter.symbol?.declarations?.some(item => item.parent === signature.declaration.parent)) bindings.set(parameter, this.types.newValues.renewed(value, elements));
			for(const [parameter,value]of bindings){const constraint=this.checker.getBaseConstraintOfType(parameter);if(constraint){const view=this.types.constraintView(value),place=this.types.type(constraint,bindings),issue=this.types.assignable(view,place);if(issue&&!this.fitsInScript(node,view,place))this.error(node,SOUND_CODES.assignment,'Generic constraint: '+issue);}}
			for (const [at, argument] of (node.arguments ?? []).entries()) {
				const index = argumentPosition(node.arguments, at, this.checker);
				let parameter = signature.parameters[index] ?? signature.parameters.at(-1);
				if (!parameter) continue;
				const declaration = parameter.valueDeclaration ?? parameter.declarations?.[0];
				if (index >= signature.parameters.length && !declaration?.dotDotDotToken) continue;
				const originalParameters=signature.declaration?.parameters.filter(item=>!(ts.isIdentifier(item.name) && item.name.text==='this'));
				const original = originalParameters?.[Math.min(index,originalParameters.length-1)];
				let target = this.types.parameterContract(node, original, parameter, bindings);
				if (declaration?.dotDotDotToken) target = target.kind==='tuple'?target.items[index-(signature.parameters.length-1)] ?? {kind:'never'}:this.types.element(target);
				// Parameter-body types exclude undefined after a default runs; callers may still supply it.
				else target = this.types.parameterType(target, declaration);
				if (ts.isSpreadElement(argument)) {
					const source = this.types.expression(argument.expression);
					if (source.kind === 'tuple') source.items.forEach((item, offset) => {
						const position=index+offset, last=signature.parameters.length-1;
						const destination = signature.parameters[position] ?? signature.parameters[last];
						const parameterDeclaration=destination?.valueDeclaration ?? destination?.declarations?.[0];
						if(!destination || position>last && !parameterDeclaration?.dotDotDotToken)return;
						const original=signature.declaration?.parameters.filter(item=>!(ts.isIdentifier(item.name)&&item.name.text==='this'))[Math.min(position,last)];
						let expected = this.types.parameterContract(node, original, destination, bindings);
						if(parameterDeclaration?.dotDotDotToken)expected=expected.kind==='tuple'?expected.items[position-last] ?? {kind:'never'}:this.types.element(expected);
						else expected=this.types.parameterType(expected,parameterDeclaration);
						const stored = parameterDeclaration?.dotDotDotToken ? this.types.spreadItem(argument, item) : item;
						// f(...pair) hands on the i32 of a [5, 5] unchanged, also to a parameter of 0.5 | 5.
						const issue=this.types.assignable(stored,expected,new Set(stored===item&&this.types.literalStorage(item)?['copied field']:[]));if(issue&&!this.fitsInScript(argument,stored,expected))this.error(argument,SOUND_CODES.assignment,'Spread argument: '+issue);
					});
					else if (!declaration?.dotDotDotToken) this.error(argument, SOUND_CODES.unsupported, 'A spread call needs a tuple or a matching rest parameter');
					else { const item = this.types.spreadItem(argument, this.types.element(source)), issue = this.types.assignable(item, target); if (issue && !this.fitsInScript(argument, item, target)) this.error(argument, SOUND_CODES.assignment, 'Spread argument: ' + issue); }
				} else if (!this.options.machineReport?.adapters?.has(ts.skipParentheses(argument)) && !this.isIndirect(argument) &&
					// The numeric pass converts the binary64 slots of this callback or copy.
					!(index === 0 && (this.options.machineReport?.scriptCalls?.has(node) || this.options.machineReport?.scriptCopies?.has(node)))) {
					// The 0.5 of [0.5, 1] as const is compared with every slot and never stored.
					const isNumber = value => value.kind === 'union' ? value.items.every(isNumber) : ['native', 'number'].includes(value.kind);
					if (this.options.machineReport?.searches?.has(argument) && isNumber(this.types.expression(argument))) continue;
					this.compare(argument, target, argument, 'Argument');
				}
			}
		}
		const declaration = signature.declaration;
		if (declaration?.body) this.checkCallTdz(node, declaration, new Set());
	}
	checkThenable(node, operation) {
		const source = this.types.expression(node);
		const visit = value => {
			if (value.kind === 'union') { value.items.forEach(visit); return; }
			if (value.kind === 'object' && this.types.property(value, 'then', node) && !this.types.isPromise(value))
				this.error(node, SOUND_CODES.thenable, operation + ' does not support custom thenables; use a genuine Promise');
		};
		visit(source);
	}
	checkDeclarationContract(node) {
		if (!node.type || !ts.isTypePredicateNode(node.type) || ts.isFunctionTypeNode(node) || ts.isConstructorTypeNode(node)) return;
		const trusted = !!this.types.intrinsic(this.types.symbol(node.name ?? node));
		if (!node.body) {
			if (!trusted) this.error(node.type, SOUND_CODES.predicate, 'An external type predicate needs a verified native declaration contract');
			return;
		}
		const predicate = node.type, parameter = node.parameters.find(item => nameOf(item.name) === nameOf(predicate.parameterName));
		if (!parameter) { this.error(predicate, SOUND_CODES.predicate, 'This assertion function is not proven; use an explicit checked guard'); return; }
		if (!predicate.type) {
			const statement = ts.isBlock(node.body) && node.body.statements.length === 1 && node.body.statements[0];
			const condition = statement && ts.isIfStatement(statement) && unparen(statement.expression), branch = statement?.thenStatement;
			const valid = predicate.assertsModifier && condition && ts.isPrefixUnaryExpression(condition) && condition.operator === ts.SyntaxKind.ExclamationToken && this.types.symbol(unparen(condition.operand)) === this.types.symbol(parameter.name) && !statement.elseStatement && (ts.isThrowStatement(branch) || ts.isBlock(branch) && branch.statements.length === 1 && ts.isThrowStatement(branch.statements[0]));
			if (!valid) this.error(predicate, SOUND_CODES.predicate, 'An assertion must throw whenever its asserted condition is false');
			return;
		}
		const target = this.types.type(this.checker.getTypeFromTypeNode(predicate.type));
		const proves = expression => {
			expression = unparen(expression);
			if (!ts.isBinaryExpression(expression)) return false;
			if ([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken].includes(expression.operatorToken.kind) &&
				ts.isTypeOfExpression(expression.left) && this.types.symbol(expression.left.expression) === this.types.symbol(parameter.name) &&
				ts.isStringLiteral(expression.right)) {
				const kind = expression.right.text;
				// typeof number includes native numeric representations.
				return ['string', 'boolean', 'bigint', 'symbol', 'undefined'].includes(kind) && target.kind === kind;
			}
			return expression.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword &&
				this.types.symbol(expression.left) === this.types.symbol(parameter.name) && target.classType &&
				this.types.symbol(expression.right) === target.symbol;
		};
		let valid = false;
		if (!predicate.assertsModifier) {
			if (!ts.isBlock(node.body)) valid = proves(node.body);
			else valid = node.body.statements.length === 1 && ts.isReturnStatement(node.body.statements[0]) && proves(node.body.statements[0].expression);
		} else if (ts.isBlock(node.body) && node.body.statements.length === 1) {
			const statement = node.body.statements[0], condition = ts.isIfStatement(statement) && unparen(statement.expression);
			const branch = ts.isIfStatement(statement) && statement.thenStatement;
			valid = condition && ts.isPrefixUnaryExpression(condition) && condition.operator === ts.SyntaxKind.ExclamationToken &&
				proves(condition.operand) && !statement.elseStatement &&
				(ts.isThrowStatement(branch) || ts.isBlock(branch) && branch.statements.length === 1 && ts.isThrowStatement(branch.statements[0]));
		}
		if (!valid) this.error(predicate, SOUND_CODES.predicate, 'The predicate body does not prove its asserted type; use a checked typeof/instanceof guard');
	}
	overloadReturns(implementation, overload) {
		const values = new Map();
		for (let index=0;index<implementation.parameters.length;index++) {
			const parameter=implementation.parameters[index], symbol=this.types.symbol(parameter.name);
			if(!symbol || this.assignments.get(symbol)?.length) continue;
			values.set(symbol,overload.parameters[index]?this.typeAt(overload.parameters[index]):{kind:'undefined'});
		}
		const domain = expression => {
			expression=unparen(expression);
			return ts.isIdentifier(expression) && values.has(this.types.symbol(expression)) ? values.get(this.types.symbol(expression)) : this.types.expression(expression);
		};
		const literal = value => value.kind==='undefined' ? 'undefined' : value.kind==='null' ? 'null' : value.literal!==undefined ? value.kind+':'+value.literal : undefined;
		const condition = expression => {
			expression=unparen(expression);
			if(!ts.isBinaryExpression(expression) || ![ts.SyntaxKind.EqualsEqualsEqualsToken,ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(expression.operatorToken.kind)) return undefined;
			const a=domain(expression.left),b=domain(expression.right),aa=a.kind==='union'?a.items:[a],bb=b.kind==='union'?b.items:[b];
			const results=aa.flatMap(x=>bb.map(y=>literal(x)!==undefined && literal(y)!==undefined ? literal(x)===literal(y) : x.kind!==y.kind && !['unknown','parameter','unresolved'].includes(x.kind) && !['unknown','parameter','unresolved'].includes(y.kind) ? false : undefined));
			if(results.some(item=>item===undefined) || !results.every(item=>item===results[0])) return undefined;
			return expression.operatorToken.kind===ts.SyntaxKind.EqualsEqualsEqualsToken?results[0]:!results[0];
		};
		// A pure identity implementation returns the exact argument type of
		// this overload. Defaults, writes, parameter patterns and additional
		// statements need their own proof before this substitution is safe.
		const required = parameter => ts.isIdentifier(parameter.name) && parameter.name.text !== 'this'
			&& !parameter.dotDotDotToken && !parameter.initializer && !parameter.questionToken;
		const directReturn = ts.isBlock(implementation.body) && implementation.body.statements.length === 1
			&& implementation.parameters.length === overload.parameters.length
			&& implementation.parameters.every(required) && overload.parameters.every(required)
			&& implementation.body.statements[0];
		const result = expression => {
			if (directReturn && ts.isReturnStatement(directReturn) && directReturn.expression === expression
				&& ts.isIdentifier(unparen(expression))) return domain(expression);
			expression=unparen(expression);
			if(ts.isConditionalExpression(expression)) { const selected=condition(expression.condition); return selected===undefined ? this.types.union([result(expression.whenTrue),result(expression.whenFalse)]) : result(selected?expression.whenTrue:expression.whenFalse); }
			return this.types.expression(expression);
		};
		const returns=[];
		const visit=node=>{if(isFunction(node) && node!==implementation)return;if(ts.isReturnStatement(node))returns.push(node.expression?result(node.expression):{kind:'undefined'});else ts.forEachChild(node,visit);};
		visit(implementation.body);
		return returns.length?this.types.union(returns):{kind:'undefined'};
	}
	checkFunction(node) {
		if (!node.name) return;
		const symbol = this.types.symbol(node.name), declarations = symbol?.declarations?.filter(isFunction) ?? [];
		const overloads = declarations.filter(item => !item.body), implementation = declarations.find(item => item.body);
		if (!overloads.length || node !== (implementation ?? overloads[0])) return;
		if (!implementation) {
			if (overloads.length > 1 && !this.types.intrinsic(symbol))
				this.error(node, SOUND_CODES.overload, 'External overloads need a verified native declaration contract');
			return;
		}
		for (const overload of overloads) {
			const signature=this.checker.getSignatureFromDeclaration(overload), implementationSignature=this.checker.getSignatureFromDeclaration(implementation);
			let target=signature && this.types.type(this.checker.getReturnTypeOfSignature(signature)), returned=this.overloadReturns(implementation,overload);
			if(hasModifier(implementation,ts.SyntaxKind.AsyncKeyword)) { target=this.types.promiseValue(target); returned=this.types.promiseValue(returned); }
			let issue=target && target.kind!=='void' ? this.types.assignable(returned,target) : undefined;
			if(!issue && implementationSignature.minArgumentCount>signature.minArgumentCount) issue='implementation requires arguments omitted by this overload';
			for(let index=0;!issue && index<Math.min(overload.parameters.length,implementation.parameters.length);index++) {
				const a=implementation.parameters[index],b=overload.parameters[index];
				if(a.dotDotDotToken || b.dotDotDotToken) { issue='overload rest parameters require a complete tuple proof'; break; }
				let accepted=this.typeAt(a);if(a.initializer)accepted=this.types.union([accepted,{kind:'undefined'}]);
				issue=this.types.assignable(this.typeAt(b),accepted);
			}
			if(issue)this.error(overload,SOUND_CODES.overload,'Overload return is not proven by the implementation: '+issue+'; use a generic signature or independently checked branches');
		}
	}
	// A class binding already exists while its static fields run, but its later
	// fields do not. TypeScript checks an ordinary constructor with the finished
	// class type, so a missing static value can otherwise enter a native slot.
	checkStaticConstruction(call) {
		const part = ts.findAncestor(call, node => isFunction(node) || ts.isClassElement(node));
		if (!part || !(ts.isClassStaticBlockDeclaration(part) || ts.isPropertyDeclaration(part) && hasModifier(part, ts.SyntaxKind.StaticKeyword))) return;
		const owner = part.parent, target = ts.skipOuterExpressions(call.expression);
		if (target.kind !== ts.SyntaxKind.ThisKeyword && this.types.symbol(target)?.valueDeclaration !== owner) return;
		const missing = this.checker.getUndefinedType();
		const check = (value, destination) => {
			const read = unparen(value);
			if (!ts.isPropertyAccessExpression(read) && !ts.isElementAccessExpression(read)) return;
			if (this.types.symbol(unparen(read.expression))?.valueDeclaration !== owner) return;
			const symbol = this.memberSymbol(read), field = symbol?.valueDeclaration;
			if (field?.parent !== owner || !ts.isPropertyDeclaration(field) || !hasModifier(field, ts.SyntaxKind.StaticKeyword) ||
				!field.initializer || field.pos < part.pos || this.checker.isTypeAssignableTo(missing, this.checker.getTypeAtLocation(destination))) return;
			// A derived constructor can still see the base's value until it writes its own.
			const base = owner.heritageClauses?.find(clause => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
			if (base && this.checker.getTypeAtLocation(base.expression).getProperty(symbol.name)) return;
			this.error(call, SOUND_CODES.initialization, 'This construction can read ' + read.getText() + ' before initialization. Move the static field above this construction or pass an initialized value');
		};
		for (const member of owner.members) {
			if (ts.isPropertyDeclaration(member) && !hasModifier(member, ts.SyntaxKind.StaticKeyword) && member.initializer)
				check(member.initializer, member.name);
			if (!ts.isConstructorDeclaration(member) || !member.body) continue;
			for (const [i, parameter] of member.parameters.entries()) {
				const arg = call.arguments?.[i];
				if (arg && ts.isSpreadElement(arg)) break;
				if (parameter.initializer && (!arg || this.checker.isTypeAssignableTo(missing, this.checker.getTypeAtLocation(arg))))
					check(parameter.initializer, parameter.name);
			}
			for (const statement of member.body.statements) {
				if (!ts.isExpressionStatement(statement)) break;
				const expression = unparen(statement.expression);
				if (isFieldStore(expression)) check(expression.right, expression.left);
			}
		}
	}
	checkClass(node) {
		const base = node.heritageClauses?.find(clause => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
		if (base) {
			// The runtime makes an Error, list or Map itself, so no constructor of a class can add to it.
			const builtin = this.checker.getSymbolAtLocation(unparen(base.expression)), trusted = this.types.trustedIntrinsics;
			const owned = new Set([...trusted.keys()].filter(item => item.name === 'Error').flatMap(item => item.declarations ?? []).map(item => item.getSourceFile()));
			if (builtin?.declarations?.some(item => ts.isVariableDeclaration(item) && owned.has(item.getSourceFile()))) {
				const isError = builtin.name === 'Error';
				this.error(base, SOUND_CODES.unsupported, `A class cannot extend the built-in ${builtin.name}. ${isError ? 'Give the class its own name and message fields. A throw accepts it' : `Keep the ${builtin.name} in a field of the class`}`);
				return;
			}
			const checkField = field => {
				const key = ts.isComputedPropertyName(field.name) ? this.checker.getTypeAtLocation(field.name.expression) : nameOf(field.name);
				const parent = this.checker.getTypeAtLocation(hasModifier(field, ts.SyntaxKind.StaticKeyword) ? base.expression : base);
				if (key !== undefined && mayWriteMethod(this.checker, parent, key))
					this.error(field.name, SOUND_CODES.prototype, 'A field cannot replace an inherited method; declare a method override');
			};
			for (const member of node.members) {
				if (ts.isPropertyDeclaration(member)) checkField(member);
				// The trusted body accepts a compiler-owned schema, which must
				// never be observable by an application-defined override.
				if (member.name && !hasModifier(member, ts.SyntaxKind.StaticKeyword) &&
					(nameOf(member.name) === 'json' || ts.isComputedPropertyName(member.name)) &&
					this.types.intrinsic(this.checker.getTypeAtLocation(base).getProperty('json'), 'http-json') &&
					(!ts.isComputedPropertyName(member.name) || !ts.isStringLiteralLike(member.name.expression) || member.name.expression.text === 'json'))
					this.error(member, SOUND_CODES.prototype, 'Request.json is an SDK decoding intrinsic; use a separate method name');
				if (ts.isConstructorDeclaration(member)) for (const parameter of member.parameters)
					if (ts.isParameterPropertyDeclaration(parameter, member)) checkField(parameter);
			}
		}
		if (node.name) {
			const source = this.typeAt(node.name);
			for (const heritage of node.heritageClauses ?? []) for (const target of heritage.types) {
				const base = this.typeAt(target), issue = this.types.assignable(source, base), declared = this.checker.getTypeAtLocation(target).symbol?.valueDeclaration;
				// Only typed code can read an i32 in the list of a base class directly.
				if (issue && !((!declared || ts.isInJSFile(declared)) && this.fitsInScript(node, source, base))) this.error(target, SOUND_CODES.assignment, 'Class heritage: ' + issue);
			}
		}
		const fields = node.members.filter(member => ts.isPropertyDeclaration(member) && !hasModifier(member, ts.SyntaxKind.StaticKeyword));
		const required = new Set(fields.filter(field => !field.questionToken).map(field => nameOf(field.name)));
		const initialized = new Set(fields.filter(field => field.initializer || field.questionToken).map(field => nameOf(field.name)));
		for (const field of fields) if (field.initializer && !ts.isArrowFunction(unparen(field.initializer))) walk(field.initializer, child => {
			if (child.kind === ts.SyntaxKind.ThisKeyword)
				this.error(child, SOUND_CODES.initialization, 'Instance field initializers cannot use this before all fields are initialized');
		});
		const constructor = node.members.find(ts.isConstructorDeclaration);
		if (!constructor?.body) return;
		for (const parameter of constructor.parameters) if (parameter.modifiers?.some(modifier =>
			[ts.SyntaxKind.PublicKeyword, ts.SyntaxKind.PrivateKeyword, ts.SyntaxKind.ProtectedKeyword, ts.SyntaxKind.ReadonlyKeyword].includes(modifier.kind))) initialized.add(nameOf(parameter.name));
		const incomplete = current => [...required].some(name => !current.has(name));
		const created = new Set(fields.filter(isCreatedField).map(field => nameOf(field.name)));
		const overrides = this.overrides ??= new ConstructorOverrides(this.checker, this.files, {
			memberSymbol: access => this.memberSymbol(access), writes: symbol => this.assignments.get(symbol),
			// A direct call of such a method has an error of its own.
			report: (access, message) => {
				if (!this.diagnostics.some(item => item.file === access.getSourceFile() && item.start === access.getStart())) this.error(access, SOUND_CODES.initialization, message);
			},
		});
		const check = (code, current) => {
			this.checkConstructorExpression(code, current, incomplete);
			overrides.check(code, node, current);
		};
		for (const parameter of constructor.parameters) {
			if (parameter.initializer) check(parameter.initializer, initialized);
		}
		const store = (expression, current) => {
			overrides.checkAccess(expression.left, node, current);
			// this.a = this.b = 0 writes b first.
			const chained = unparen(expression.right);
			if (isFieldStore(chained)) store(chained, current);
			else if(!(ts.isArrowFunction(chained) && this.memberSymbol(expression.left)?.valueDeclaration && ts.isPropertyDeclaration(this.memberSymbol(expression.left).valueDeclaration))) check(expression.right, current);
			for(const member of this.memberSymbol(expression.left)?.declarations ?? []) if(ts.isSetAccessorDeclaration(member) && member.body) check(member.body, current);
			current.add(expression.left.name.text);
		};
		const sequence = (statements, current) => {
			for (const statement of statements) {
				if (ts.isIfStatement(statement)) {
					check(statement.expression, current);
					const left = sequence(ts.isBlock(statement.thenStatement) ? statement.thenStatement.statements : [statement.thenStatement], new Set(current));
					const right = statement.elseStatement ? sequence(ts.isBlock(statement.elseStatement) ? statement.elseStatement.statements : [statement.elseStatement], new Set(current)) : current;
					// Every instance has one layout, so both branches create the fields in one order.
					const order = names => [...names].filter(name => created.has(name) && !current.has(name) && left.has(name) && right.has(name)).join();
					if (order(left) !== order(right)) this.error(statement, SOUND_CODES.initialization, 'Both branches must create the fields in the same order');
					current = new Set([...left].filter(name => right.has(name))); continue;
				}
				const expression = ts.isExpressionStatement(statement) ? statement.expression : undefined;
				if (expression && isFieldStore(expression)) store(expression, current);
				else check(statement, current);
			}
			return current;
		};
		const final = sequence(constructor.body.statements, initialized);
		if (incomplete(final)) this.error(constructor, SOUND_CODES.initialization, 'Constructor must initialize every field before publishing or using this');
	}
	checkConstructorExpression(node, initialized, incomplete, seen = new Set()) {
		if (seen.has(node)) return; seen.add(node);
		walk(node, child => {
			if (child.kind !== ts.SyntaxKind.ThisKeyword) return;
			// A grouping or type assertion around this cannot hide a publication.
			while (ts.isParenthesizedExpression(child.parent) || ts.isAsExpression(child.parent)
				|| ts.isNonNullExpression(child.parent) || ts.isSatisfiesExpression(child.parent)) child = child.parent;
			if(functionOwner(child)!==functionOwner(node)) this.error(child,SOUND_CODES.initialization,'A constructor callback may not capture this before derived construction completes; store the closure in an own data field without invoking it');
			if(ts.isVariableDeclaration(child.parent) || (ts.isReturnStatement(child.parent) || ts.isArrowFunction(child.parent) && child.parent.body===child) && !ts.isConstructorDeclaration(functionOwner(child)))this.error(child,SOUND_CODES.initialization,'Constructor initialization may not publish a receiver alias before derived construction completes');
			const access = child.parent, call = access?.parent;
			// A read of a data field that already has its value shows nothing else.
			const field = ts.isPropertyAccessExpression(access) && !(ts.isCallExpression(call) && call.expression === access) ? this.memberSymbol(access)?.valueDeclaration : undefined;
			const stored = field && ts.isPropertyDeclaration(field) && (initialized.has(nameOf(field.name)) || field.parent !== ts.findAncestor(child, ts.isClassLike));
			if (incomplete(initialized) && !stored) this.error(child, SOUND_CODES.initialization, 'Initialize every instance field before using or escaping this');
			if (ts.isCallExpression(access) && access.arguments.includes(child) || ts.isNewExpression(access) && access.arguments?.includes(child)) this.error(child,SOUND_CODES.initialization,'A constructor may not publish this to an unverified callback before derived construction completes');
			if (isWrite(access) && access.right === child && !(ts.isPropertyAccessExpression(access.left) && access.left.expression.kind===ts.SyntaxKind.ThisKeyword)) this.error(child,SOUND_CODES.initialization,'A constructor may not publish this before derived construction completes');
			if (ts.isPropertyAccessExpression(access) || ts.isElementAccessExpression(access)) {
				const symbol=this.memberSymbol(access);
				if(this.checker.getTypeAtLocation(access).getCallSignatures().length && !(ts.isCallExpression(call) && call.expression===access)) this.error(access,SOUND_CODES.initialization,'Constructor initialization may not publish a receiver callback before derived construction completes');
				for(const member of symbol?.declarations ?? []) if (ts.isGetAccessorDeclaration(member) && member.body) this.checkConstructorExpression(member.body,initialized,incomplete,seen);
			}
			if ((ts.isPropertyAccessExpression(access) || ts.isElementAccessExpression(access)) && ts.isCallExpression(call) && call.expression === access) {
				const declaration = this.memberSymbol(access)?.valueDeclaration;
				if (declaration && ts.isMethodDeclaration(declaration) && !hasModifier(declaration, ts.SyntaxKind.PrivateKeyword) && !ts.isPrivateIdentifier(declaration.name))
					this.error(call, SOUND_CODES.initialization, 'A constructor may not call an overridable method; use a private initialization helper');
				else if(declaration?.body) this.checkConstructorExpression(declaration.body,initialized,incomplete,seen);
				else if(declaration && ts.isPropertyDeclaration(declaration) && declaration.initializer && ts.isArrowFunction(unparen(declaration.initializer))) this.checkConstructorExpression(unparen(declaration.initializer).body,initialized,incomplete,seen);
			}
		});
	}
	memberSymbol(node) {
		if (ts.isPropertyAccessExpression(node)) return this.types.symbol(node.name);
		const keyType = node.argumentExpression && this.checker.getTypeAtLocation(node.argumentExpression);
		const name = keyType?.flags & (ts.TypeFlags.StringLiteral|ts.TypeFlags.NumberLiteral) ? String(keyType.value) : node.argumentExpression && (ts.isStringLiteral(node.argumentExpression)||ts.isNumericLiteral(node.argumentExpression)) ? node.argumentExpression.text : undefined;
		return name === undefined ? undefined : this.checker.getPropertyOfType(presentType(this.checker, node.expression), name);
	}
	// The runtime converts an object to "[object Object]" and calls no method of it.
	checkText(node) {
		const binary = ts.isBinaryExpression(node) && [ts.SyntaxKind.PlusToken, ts.SyntaxKind.PlusEqualsToken].includes(node.operatorToken.kind);
		const call = ts.isCallExpression(node) && node.expression, list = call && ts.isPropertyAccessExpression(call) && call.name.text === 'join' && this.isArray(call.expression);
		const values = ts.isTemplateExpression(node) ? node.templateSpans.map(span => span.expression) : binary ? [node.left, node.right] :
			list ? [call.expression] : call && ts.isIdentifier(call) && call.text === 'String' ? node.arguments : [];
		for (const value of values) {
			let type = this.checker.getTypeAtLocation(value);
			if (list) type = this.checker.getIndexInfosOfType(type).find(info => !(info.keyType.flags & ts.TypeFlags.String))?.type ?? type;
			const own = item => item.flags & ts.TypeFlags.Object && item.getProperties().some(member => (member.name === 'toString' || binary && member.name === 'valueOf' || member.name.startsWith('__@toPrimitive')) &&
				member.declarations?.some(declaration => !declaration.getSourceFile().isDeclarationFile));
			if ((type.isUnion() ? type.types : [type]).some(own)) this.error(value, SOUND_CODES.unsupported, 'Text of an object does not use its own conversion method; call the method directly');
		}
	}
	checkMethodExtraction(node) {
		if (this.writeTargets.has(node)) return;
		const symbol = this.memberSymbol(node), declaration = this.types.receiverDeclaration(symbol?.valueDeclaration ?? symbol?.declarations?.[0]);
		if (this.httpJson && symbol?.name === 'json') {
			// A structural alias can preserve the SDK signature on a different
			// receiver. A union can instead choose a non-SDK signature for the
			// real method. Neither may cross the hidden schema argument boundary.
			const call = ts.isCallExpression(node.parent) && node.parent.expression === node;
			const resolved = call && this.checker.getResolvedSignature(node.parent)?.declaration;
			if (resolved === this.httpJson || symbol.declarations?.includes(this.httpJson) ||
				this.checker.getNonNullableType(this.checker.getTypeAtLocation(node)).getCallSignatures().some(s => s.declaration === this.httpJson)) {
				const receiver = this.checker.getNonNullableType(this.checker.getTypeAtLocation(node.expression));
				const request = this.checker.getDeclaredTypeOfSymbol(this.types.symbol(this.httpJson.parent.name));
				if (!ts.isPropertyAccessExpression(node) || node.expression.kind === ts.SyntaxKind.SuperKeyword ||
					resolved !== this.httpJson || !this.checker.isTypeAssignableTo(receiver, request)) {
					this.error(node, SOUND_CODES.receiver, 'Call Request.json directly on an HTTP Request so the compiler can select the body schema');
					return;
				}
			}
		}
		if (!symbol && this.checker.getTypeAtLocation(node).getCallSignatures().length && !this.isArray(node.expression) && !(ts.isCallExpression(node.parent) && node.parent.expression===node)) this.error(node,SOUND_CODES.receiver,'Dynamic callable member extraction needs an arrow that preserves its receiver');
		if (!this.types.needsReceiver(declaration)) return;
		if (this.isFreshGuardRead(node)) return;
		const parent = node.parent;
		if (ts.isCallExpression(parent) && parent.expression === node) return;
		if (ts.isPropertyAccessExpression(parent) && ['call', 'apply', 'bind'].includes(parent.name.text) && ts.isCallExpression(parent.parent)) {
			const receiver = parent.parent.arguments[0], owner = declaration.parent, thisParameter=this.checker.getTypeAtLocation(node).getCallSignatures()[0]?.thisParameter;
			const expected = thisParameter ? this.types.type(this.checker.getTypeOfSymbolAtLocation(thisParameter,thisParameter.valueDeclaration ?? node)) : ts.isClassLike(owner) && owner.name ? hasModifier(declaration, ts.SyntaxKind.StaticKeyword) ? this.types.type(this.checker.getTypeOfSymbolAtLocation(this.types.symbol(owner.name), owner.name)) : this.typeAt(owner.name) : this.typeAt(owner);
			const stableReceiver = ts.isIdentifier(node.expression) && receiver && ts.isIdentifier(receiver) && this.types.symbol(node.expression) === this.types.symbol(receiver) && this.types.symbol(receiver)?.valueDeclaration?.parent?.flags & ts.NodeFlags.Const;
			const issue = !thisParameter && !declaration.body && !stableReceiver ? 'an interface method requires its original stable receiver' : receiver ? this.types.assignable(this.types.expression(receiver), expected) : 'a receiver is required';
			if (issue) this.error(parent.parent, SOUND_CODES.receiver, 'Invalid method receiver: ' + issue + '; wrap the original receiver call in an arrow');
			return;
		}
		this.error(node, SOUND_CODES.receiver, 'A this-using method cannot be extracted; wrap the call in an arrow that keeps its receiver');
	}
	isFreshGuardRead(node) {
		let current = node, parent = current.parent;
		while (parent && (ts.isParenthesizedExpression(parent) || ts.isTypeOfExpression(parent) || ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken)) { current = parent; parent = parent.parent; }
		if (!parent) return false;
		if(ts.isBinaryExpression(parent)&&[ts.SyntaxKind.AmpersandAmpersandToken,ts.SyntaxKind.BarBarToken].includes(parent.operatorToken.kind)&&parent.right===current){let condition=parent,container=condition.parent;while(container&&(ts.isParenthesizedExpression(container)||ts.isBinaryExpression(container)&&[ts.SyntaxKind.AmpersandAmpersandToken,ts.SyntaxKind.BarBarToken].includes(container.operatorToken.kind))){condition=container;container=container.parent;}if(container&&((ts.isIfStatement(container)||ts.isWhileStatement(container)||ts.isDoStatement(container))&&container.expression===condition||ts.isConditionalExpression(container)&&container.condition===condition))return true;}
		if ((ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) && parent.expression === current || ts.isConditionalExpression(parent) && parent.condition === current) return true;
		if (ts.isBinaryExpression(parent) && [ts.SyntaxKind.EqualsEqualsEqualsToken,ts.SyntaxKind.ExclamationEqualsEqualsToken,ts.SyntaxKind.EqualsEqualsToken,ts.SyntaxKind.ExclamationEqualsToken].includes(parent.operatorToken.kind)) { const other = parent.left === current ? parent.right : parent.left; return ts.isLiteralExpression(other) || [ts.SyntaxKind.NullKeyword,ts.SyntaxKind.TrueKeyword,ts.SyntaxKind.FalseKeyword].includes(other.kind) || ts.isIdentifier(other) && other.text === 'undefined'; }
		return ts.isBinaryExpression(parent) && [ts.SyntaxKind.AmpersandAmpersandToken,ts.SyntaxKind.BarBarToken,ts.SyntaxKind.QuestionQuestionToken].includes(parent.operatorToken.kind) && parent.left === current;
	}
	checkNarrowing(node) {
		if (this.isDeclarationName(node)) {
			if (ts.isBindingElement(node.parent) && node.parent.name === node && this.narrowing.outdatedPattern(node.parent))
				this.error(node, SOUND_CODES.narrowing, OUTDATED);
			return;
		}
		// In { source: local }, source names a property. A computed [source]
		// still reads a value and must keep its normal narrowing checks.
		if (ts.isIdentifier(node) && ts.isBindingElement(node.parent) && node.parent.propertyName === node) return;
		if(isWrite(node.parent)&&node.parent.operatorToken.kind===ts.SyntaxKind.EqualsToken&&node.parent.left===node || ts.isDeleteExpression(node.parent)&&node.parent.expression===node)return;
		for(let parent=node.parent;parent;parent=parent.parent) { if(ts.isHeritageClause(parent)) return; if(ts.isStatement(parent) || isFunction(parent)) break; }
		const read = declaredRead(this.checker, node), { symbol, declaration, type: declared } = read;
		const narrowed = this.checker.getTypeAtLocation(node), hidden = this.narrowing.hidden(node);
		if (hidden.size) return this.checkHidden(node, hidden);
		if (read.parts?.some(part => !this.narrowing.covers(narrowed, part))) this.checkHidden(node, this.narrowing.outdated(node, narrowed));
		if (!declared) return;
		const optionalNarrowed = !!(symbol?.flags & ts.SymbolFlags.Optional) && !(narrowed.flags & ts.TypeFlags.Undefined) && !(narrowed.isUnion() && narrowed.types.some(item=>item.flags & ts.TypeFlags.Undefined));
		if (declared === narrowed && !optionalNarrowed || !this.checker.isTypeAssignableTo(narrowed, declared)) return;
		let declaredDescription = this.types.type(declared);const narrowDescription = this.types.type(narrowed);
		if(symbol?.flags & ts.SymbolFlags.Optional)declaredDescription=this.types.union([declaredDescription,{kind:'undefined'}]);
		if(!this.types.assignable(declaredDescription,narrowDescription) && !this.types.assignable(narrowDescription,declaredDescription))return;
		if(ts.isVariableDeclaration(node.parent)&&node.parent.initializer===node&&node.parent.type&&!this.types.assignable(declaredDescription,this.types.type(this.checker.getTypeFromTypeNode(node.parent.type)))) {
			// The variable takes the declared type. Its own reads follow.
			return this.checkHidden(node, this.narrowing.outdated(node, narrowed));
		}
		const possibleNative=value=>value.kind==='unknown'||value.kind==='native'||value.kind==='parameter'&&possibleNative(value.constraint)||value.kind==='union'&&value.items.some(possibleNative);
		const ordinaryNumeric=narrowDescription.kind==='number'||narrowDescription.parts?.some(item=>item.kind==='number');
		if (ordinaryNumeric && possibleNative(declaredDescription)) {
			const parent = node.parent, explicit = ts.isCallExpression(parent) && parent.arguments.includes(node) &&
				this.types.intrinsic(parent.expression, 'number-conversion');
			if (!explicit) this.error(node, SOUND_CODES.narrowing, 'typeof number includes native numeric kinds; convert with Number(value) before using ordinary number');
		}
		if (symbol?.declarations?.some(ts.isGetAccessorDeclaration))
			this.error(node, SOUND_CODES.narrowing, 'Getter results cannot be narrowed across reads; bind the result to a const first');
		this.checkHidden(node, this.narrowing.outdated(node, narrowed));
	}
	// Types that TypeScript does not show for a value need a use that accepts them.
	checkHidden(node, types) {
		const lost = [...this.narrowing.settle(node, types)];
		if (lost.length) this.error(node, SOUND_CODES.narrowing, lost.every(type => type.flags & ts.TypeFlags.NumberLiteral && !type.value) ? ZERO : OUTDATED);
	}
	checkDirectTdz(node) {
		const declaration = this.types.symbol(node)?.valueDeclaration;
		if (declaration) this.checkClauseScope(node, declaration);
		if (!declaration || !ts.isVariableDeclaration(declaration) || isProjectedCatchBinding(declaration) ||
			!(declaration.parent.flags & ts.NodeFlags.BlockScoped)) return;
		if (node.getSourceFile() !== declaration.getSourceFile() || functionOwner(node) !== functionOwner(declaration)) return;
		if (node.getStart() < declaration.getEnd() && !this.insideNestedFunction(node, declaration))
			this.error(node, SOUND_CODES.initialization, 'Read before initialization; move this access after the declaration');
	}
	// A switch can enter a clause without passing the declaration in an
	// earlier one. TypeScript only reports direct reads.
	checkClauseScope(node, declaration) {
		if (ts.isBindingElement(declaration)) declaration = ts.walkUpBindingElementsAndPatterns(declaration);
		const variable = ts.isVariableDeclaration(declaration) && !isProjectedCatchBinding(declaration) && !!(declaration.parent.flags & ts.NodeFlags.BlockScoped);
		if (!variable && !ts.isClassDeclaration(declaration) && !ts.isEnumDeclaration(declaration)) return;
		const clause = variable ? declaration.parent.parent.parent : declaration.parent;
		if (clause && ts.isCaseOrDefaultClause(clause) && node.getSourceFile() === clause.getSourceFile() && node.getStart() > clause.getEnd())
			this.error(node, SOUND_CODES.initialization, 'This switch clause can run before the declaration; declare the name before the switch or in a block of its own clause');
	}
	insideNestedFunction(node, ancestor) {
		for (let parent = node.parent; parent && parent !== ancestor; parent = parent.parent) if (isFunction(parent)) return true;
		return false;
	}
	functionReads(fn) {
		const reads = new Set(), calls = [];
		const visit = node => {
			if (isFunction(node) && node !== fn) return;
			if (ts.isIdentifier(node) && !this.isDeclarationName(node)) {
				const declaration = this.types.symbol(node)?.valueDeclaration;
				if (declaration && ts.isVariableDeclaration(declaration) && declaration.parent.flags & ts.NodeFlags.BlockScoped && functionOwner(declaration) !== fn) reads.add(declaration);
			}
			if (ts.isCallExpression(node)) calls.push(this.checker.getResolvedSignature(node)?.declaration);
			ts.forEachChild(node, visit);
		};
		visit(fn.body);
		return { reads, calls };
	}
	checkCallTdz(call, declaration, seen) {
		// Another run of the function around the call has its own variables.
		if (declaration === functionOwner(call) || seen.has(declaration)) return;
		seen.add(declaration);
		const summary = this.functions.get(declaration);
		if (!summary) return;
		for (const variable of summary.reads) {
			if (variable.getSourceFile() === call.getSourceFile() && functionOwner(variable) === functionOwner(call) && call.getStart() < variable.getEnd())
				this.error(call, SOUND_CODES.initialization, 'This call reads ' + variable.name.getText() + ' before initialization; move the call after that declaration');
		}
		for (const callee of summary.calls) if (callee) this.checkCallTdz(call, callee, seen);
	}
}
