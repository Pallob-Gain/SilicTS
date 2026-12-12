// SilicTS packed record layout hints. Project license not selected.
import ts from 'typescript';
export function recordLayout(compiler, node) {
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
		const native = compiler.primitiveLanguage.kind(expression) || compiler.primitiveLanguage.context(expression);
		const kind = native || ((type.flags & ts.TypeFlags.NumberLike) ? 11 : (type.flags & ts.TypeFlags.BooleanLike) ? 12 : 0);
		if (!kind) return;
		fields.push([key, kind]);
	}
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
