// SilicTS closed machine mixed class families. Project license not selected.
import ts from 'typescript';
import { argumentLayouts } from './argument-layouts.mjs';
import { declaredClassMembers } from './direct-methods.mjs';

const K = ts.SyntaxKind;
const owner = node => ts.findAncestor(node, n => ts.isFunctionLike(n) || ts.isClassLike(n));

// Reuse the bidirectional private-call proof. Keep the object, prototype,
// alias lifetime, dynamic method selection and every call. Only substitute
// checked own-field access. In particular never cache across an observable
// mutation, an exceptional edge or a reentrant call.
export function machineFamilies(compiler, state) {
	const { classes, constructors, classUses, fields, uses, outer, keyOf, chainRead, field } = state;
	if (![...constructors.values()].some(shape => shape.some(([, k]) => k === 13))) return;

	// A private helper may synchronously lend the reference to an immediate
	// arrow argument. Prove the sole invocation and all actual arrows. Never
	// treat the callback's declared parameter type as evidence of a layout.
	function callback(call, target, direct, reads) {
		const param = compiler.resolveSymbol(call.expression)?.valueDeclaration;
		if (!param || !ts.isParameter(param) || !ts.isIdentifier(param.name) ||
			owner(call) !== param.parent || call.arguments.length !== 1 || call.arguments[0] !== target ||
			!ts.isExpressionStatement(call.parent) || chainRead(call)) return false;
		const refs = uses.get(compiler.resolveSymbol(param.name));
		if (refs?.length !== 1 || refs[0] !== call.expression) return false;
		const all = direct(param.parent);
		if (!all) return false;
		const index = param.parent.parameters.indexOf(param);
		for (const edge of all) {
			const fn = edge.arguments[index];
			if (!fn || !ts.isArrowFunction(fn) || fn.modifiers?.length || fn.parameters.length !== 1) return false;
			const arg = fn.parameters[0];
			if (!ts.isIdentifier(arg.name) || arg.initializer || arg.dotDotDotToken || arg.questionToken) return false;
			const symbol = compiler.resolveSymbol(arg.name);
			if (symbol?.valueDeclaration !== arg || compiler.asyncLanguage.captured.has(symbol)) return false;
			for (const ref of uses.get(symbol) ?? []) {
				const expression = outer(ref), use = expression.parent;
				if (owner(ref) !== fn || use.expression !== expression || !keyOf(use) || chainRead(use)) return false;
				reads.push({ use });
			}
		}
		return true;
	}

	function publish(origins, reads) {
		const hierarchy = new Map(), accesses = new Map();
		function lineage(decl) {
			if (!decl || hierarchy.size >= 64) return;
			if (hierarchy.has(decl)) return hierarchy.get(decl);
			hierarchy.set(decl, undefined);
			const record = classes.records.get(decl);
			if (!record?.plain || decl.modifiers?.length || !ts.isSourceFile(decl.parent)) return;
			const base = record.base && lineage(compiler.resolveSymbol(record.base)?.valueDeclaration);
			if (record.base && !base) return;
			const info = declaredClassMembers(decl, base?.info);
			if (!info) return;
			const parent = { info, base, shapes: [] };
			hierarchy.set(decl, parent);
			return parent;
		}
		for (const [site, shape] of origins) {
			const concrete = lineage(compiler.resolveSymbol(site.expression)?.valueDeclaration);
			if (!concrete || ![...shape.values()].includes(13)) return;
			for (let cls = concrete; cls; cls = cls.base) cls.shapes.push({ shape, concrete });
		}
		// An observed constructor or extra subclass could invoke methods on a
		// different receiver. Account for every value use of each class name.
		for (const decl of hierarchy.keys()) {
			for (const use of classUses.get(decl) ?? []) {
				const parent = use.parent;
				if (ts.isNewExpression(parent) && parent.expression === use && origins.has(parent)) continue;
				if (ts.isExpressionWithTypeArguments(parent) && parent.expression === use &&
					ts.isHeritageClause(parent.parent) && hierarchy.has(parent.parent.parent)) continue;
				if (ts.isBinaryExpression(parent) && parent.right === use && parent.operatorToken.kind === K.InstanceOfKeyword) continue;
				return;
			}
		}

		function access(node, receivers) {
			const key = keyOf(node);
			if (!key || chainRead(node)) return false;
			const target = outer(node), context = target.parent;
			const kind = receivers[0].shape.get(key);
			if (kind) {
				if (!receivers.every(({ shape }) => shape.get(key) === kind) || !field(node, key, kind)) return false;
				// Traced fields may still have an ordinary data body if a
				// constructor could not obtain its layout. Keep those checked.
				if (kind !== 13) accesses.set(node, { key, kind });
				return true;
			}
			if (ts.isAssignmentTarget(target) || ts.isDeleteExpression(context)) return false;
			const method = ts.isCallExpression(context) && context.expression === target;
			return receivers.every(({ concrete }) => {
				const slot = concrete.info.members.get(key);
				return method ? !!slot?.method : !!slot?.get;
			});
		}

		const receivers = [];
		for (const [decl, cls] of hierarchy) {
			if (!cls.base) receivers.push(...cls.shapes);
			for (const member of decl.members) {
				if (ts.isConstructorDeclaration(member) || ts.isPropertyDeclaration(member)) continue;
				if (!(ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member)) ||
					!member.body || member.modifiers?.some(m => m.kind === K.StaticKeyword || m.kind === K.AsyncKeyword) ||
					member.asteriskToken || member.parameters.some(p => !ts.isIdentifier(p.name) || p.initializer || p.dotDotDotToken)) return;
				const unsafe = node => {
					if (node.kind === K.ThisKeyword) return node.parent.expression !== node || !access(node.parent, cls.shapes);
					if (node.kind === K.SuperKeyword) {
						const ref = node.parent, key = keyOf(ref);
						return ref.expression !== node || !key || !cls.base?.info.members.get(key)?.method ||
							!ts.isCallExpression(ref.parent) || ref.parent.expression !== ref || chainRead(ref);
					}
					return ts.isFunctionLike(node) || ts.isClassLike(node) || ts.forEachChild(node, unsafe);
				};
				if (unsafe(member.body)) return;
			}
		}
		for (const { use } of reads) if (!access(use, receivers)) return;
		for (const [node, slot] of accesses) if (!fields.has(node)) fields.set(node, slot);
	}

	argumentLayouts(compiler, { ...state, machineGroup: { callback, publish } });
}
