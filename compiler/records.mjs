// SilicTS packed record layout hints. Project license not selected.
import ts from 'typescript';
import { numericRepresentation } from './numeric-representation.mjs';
// Mirrors FixedField::place. Managed fields carry a root ordinal and do
// not consume numeric bytes. Never emit an unsupported mixed body even
// when a constructor adds fields after an inherited prefix.
export function fitsRecordBody(fields, minimumScalars = 1) {
	if (!fields.length || fields.length > 64) return false;
	let numeric = 0, roots = 0;
	for (const [, kind] of fields) {
		if (kind === 13) {
			roots++;
			continue;
		}
		const width = [0,1,1,2,2,4,4,8,8,4,8,8,1][kind];
		if (!width) return false;
		numeric = ((numeric + width - 1) & -width) + width;
	}
	return numeric <= 512 && (!roots || fields.length - roots >= minimumScalars);
}

// K10 is binary64 storage in UVM40. An expression's result kind can
// differ from its stored kind, e.g. assigning a computed i32 to a u8.
export function machineFieldKind(compiler, node, stored = true) {
	const { checker, machine } = compiler, { kinds, conversions } = machine.report;
	const type = checker.getTypeAtLocation(node);
	if (type.flags & ts.TypeFlags.BooleanLike) return 12;
	if (!checker.isTypeAssignableTo(type, checker.getNumberType())) return 0;
	let input = kinds.get(node);
	// Identity shorthand can omit a redundant conversion in the report.
	if (!input && ts.isShorthandPropertyAssignment(node.parent)) {
		const declaration = checker.getShorthandAssignmentValueSymbol(node.parent)?.valueDeclaration;
		if (declaration?.name) input = kinds.get(declaration.name);
	}
	const boundary = conversions.get(node);
	// A conditional arm carries a common conversion even for identical
	// input/output tags. No conversion runs in that case, so it is still
	// a proven scalar read. Widening and other boundary modes stay guarded.
	if (!input || boundary?.mode && !(boundary.mode === 'common' && boundary.to === input)) return 0;
	const kind = machine.kind(stored ? boundary?.to ?? input : input);
	return kind >= 0 ? kind || 10 : 0;
}

// A plain read has the kind of its field. An explicit conversion around it,
// such as f64(this.sum), runs later on the value that was read. The type of
// a?.sum also shows the undefined of a missing a, which no field holds.
export function machineReadKind(compiler, node) {
	const { checker, machine } = compiler, input = machine.report.kinds.get(node);
	let type = checker.getTypeAtLocation(node);
	if (ts.isOptionalChain(node)) type = checker.getNonNullableType(type);
	if (type.flags & ts.TypeFlags.BooleanLike) return 12;
	const kind = input && checker.isTypeAssignableTo(type, checker.getNumberType()) ? machine.kind(input) : -1;
	return kind >= 0 ? kind || 10 : 0;
}

export function recordLayout(compiler, node, allowMixed = false, shared = compiler.typedHeap?.sharedRecords) {
	const fields = recordFields(compiler, node, allowMixed, !!compiler.machine || shared?.has(node), false);
	return fields && reserveLayout(compiler, fields);
}

// Group proofs inspect candidates before spending the layout budget.
export function recordFields(compiler, node, allowMixed, shared = false, rootsOnly = shared && !!compiler.machine) {
	if (!node.properties.length || node.properties.length > 64) return;
	const fields = [], keys = new Set();
	let bytes = 0;
	for (const field of node.properties) {
		if (!ts.isPropertyAssignment(field) && !ts.isShorthandPropertyAssignment(field)) return;
		if (!ts.isIdentifier(field.name) && !ts.isStringLiteral(field.name) && !ts.isNumericLiteral(field.name)) return;
		const key = field.name.text;
		if (!key || !key.isWellFormed() || key === '__proto__' || keys.has(key)) return;
		keys.add(key); bytes += Buffer.byteLength(key, 'utf8');
		if (bytes > 4096) return;
		const expression = ts.isPropertyAssignment(field) ? field.initializer : field.name;
		const type = compiler.checker.getTypeAtLocation(expression);
		const kind = compiler.machine ? machineFieldKind(compiler, expression) :
			compiler.primitiveLanguage.kind(expression) || compiler.primitiveLanguage.context(expression) || (numericRepresentation(type).like ? 11 : (type.flags & ts.TypeFlags.BooleanLike) ? 12 : 0);
		if (!kind) {
			// Escaping records keep non-numeric payloads in separately
			// traced Value slots. Never infer a scalar from an assertion.
			if (!allowMixed || type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return;
			fields.push([key, 13]);
		} else fields.push([key, kind]);
	}
	// A proven owner can use checked root ordinals even without a
	// numeric prefix. Avoid spending layout budget on arbitrary bags of
	// references with no verified field operations.
	if (fitsRecordBody(fields, rootsOnly ? 0 : shared ? 1 : 2)) return fields;
}

export function reserveLayout(compiler, fields, bytes = fields.reduce((n, [key]) => n + Buffer.byteLength(key, 'utf8'), 0), classId = 0) {
	if (bytes > 4096) return;
	// Use a portable upper bound for the 64-bit host layout metadata. Exhausting
	// this optional optimization budget keeps the ordinary object representation.
	// Identical physical widths do not make sibling classes interchangeable.
	const signature = classId ? JSON.stringify([classId, fields]) : JSON.stringify(fields);
	const layouts = compiler.recordLayouts ??= new Map();
	if (!layouts.has(signature)) {
		const storage = 32 + fields.length * 40 + bytes;
		const total = (compiler.recordLayoutBytes ?? 0) + storage;
		if (total > 65536) return;
		compiler.recordLayoutBytes = total; layouts.set(signature, storage);
	}
	return classId ? { recordLayout: fields, classId } : { recordLayout: fields };
}

// Compare already validated flat plans. Preserve -0, field order, primitive
// widths and exact bits even when both inputs are annotated with the same type.
export function sameLiteralRecord(a, b) {
	return a?.values.length === b.values.length && a.values.every((left, i) => {
		const [key, kind] = a.layout.recordLayout[i], [name, type] = b.layout.recordLayout[i];
		const right = b.values[i];
		return key === name && kind === type && (Object.is(left, right) ||
			(left?.primitive !== undefined && left.primitive === right?.primitive && left.bits === right.bits));
	});
}
