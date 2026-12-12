// SilicTS packed record layout hints. Project license not selected.
import ts from 'typescript';
export function recordLayout(compiler, node, allowMixed = false) {
	if (!node.properties.length || node.properties.length > 64) return;
	const fields = [], keys = new Set();
	let bytes = 0, numeric = 0, roots = 0;
	for (const field of node.properties) {
		if (!ts.isPropertyAssignment(field) && !ts.isShorthandPropertyAssignment(field)) return;
		if (!ts.isIdentifier(field.name) && !ts.isStringLiteral(field.name) && !ts.isNumericLiteral(field.name)) return;
		const key = field.name.text;
		if (!key || !key.isWellFormed() || key === '__proto__' || keys.has(key)) return;
		keys.add(key); bytes += Buffer.byteLength(key, 'utf8');
		if (bytes > 4096) return;
		const expression = ts.isPropertyAssignment(field) ? field.initializer : field.name;
		const type = compiler.checker.getTypeAtLocation(expression);
		const native = compiler.primitiveLanguage.kind(expression) || compiler.primitiveLanguage.context(expression);
		const kind = native || ((type.flags & ts.TypeFlags.NumberLike) ? 11 : (type.flags & ts.TypeFlags.BooleanLike) ? 12 : 0);
		if (!kind) {
			// Escaping records keep non-numeric payloads in separately
			// traced Value slots. Never infer a scalar from an assertion.
			if (!allowMixed || ++roots > 2 || type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return;
			fields.push([key, 13]);
		} else {
			const width = [0,1,1,2,2,4,4,8,8,4,8,8,1][kind];
			numeric = ((numeric + width - 1) & -width) + width;
			fields.push([key, kind]);
		}
	}
	// Keep small mixed payloads in a single allocation. Other objects
	// retain ordinary shapes and the existing checked field paths.
	if (roots && (fields.length - roots < 2 || numeric > 32)) return;
	return reserveLayout(compiler, fields, bytes);
}

export function reserveLayout(compiler, fields, bytes = fields.reduce((n, [key]) => n + Buffer.byteLength(key, 'utf8'), 0)) {
	if (bytes > 4096) return;
	// Use a portable upper bound for the 64-bit host layout metadata. Exhausting
	// this optional optimization budget keeps the ordinary object representation.
	const signature = JSON.stringify(fields);
	const layouts = compiler.recordLayouts ??= new Map();
	if (!layouts.has(signature)) {
		const storage = 32 + fields.length * 40 + bytes;
		const total = (compiler.recordLayoutBytes ?? 0) + storage;
		if (total > 65536) return;
		compiler.recordLayoutBytes = total; layouts.set(signature, storage);
	}
	return { recordLayout: fields };
}
