// SilicTS numeric migration. Project license not selected.
// The migration tool also accepts already-migrated declarations.
const kinds = ['u8', 'u16', 'u32', 'u64', 'i8', 'i16', 'i32', 'i64', 'f32', 'f64', 'usize', 'isize'];

// Keep the literal payload so a generic instantiation that loses its alias
// still carries a recoverable kind. Separate optional keys allow ordinary
// TypeScript assignment. The SilicTS checker owns writable-container safety.
export function machinePrimitiveDeclarations(original) {
	if (original.includes('__silictsNumericKind_u8') && original.includes('type int = i32;')) return original;
	const start = original.indexOf('// Optional brands');
	const end = original.indexOf('/** The concrete native element kinds');
	if (start < 0 || end <= start || kinds.some(kind => !original.includes('type ' + kind + ' = number &')))
		throw new Error('Expected the pre-migration primitives declaration file');
	const lines = ['// Each primitive has its own optional brand for the TypeScript editor.'];
	for (const kind of kinds) {
		const key = '__silictsNumericKind_' + kind;
		lines.push('declare const ' + key + ': unique symbol;',
			`type ${kind} = number & { readonly [${key}]?: '${kind}' };`);
	}
	lines.push('type int = i32;', 'type uint = u32;');
	for (const kind of [...kinds, 'int', 'uint']) {
		const float = kind === 'f32' || kind === 'f64';
		lines.push('',
			float ? '/** Round once to the destination precision. */' : '/** Checked conversion to an exact integer. */',
			`declare function ${kind}(value: NativeNumeric | bigint | string): ${kind};`,
			`declare namespace ${kind} {`,
			`\tconst MAX: ${kind};`);
		if (float) {
			lines.push(`\tconst MIN_POSITIVE: ${kind};`, `\tconst EPSILON: ${kind};`,
				`\tfunction parse(text: string): ${kind} | undefined;`);
		} else {
			lines.push(`\tconst MIN: ${kind};`,
				`\tfunction trunc(value: NativeNumeric | bigint): ${kind};`,
				`\tfunction wrap(value: NativeNumeric | bigint): ${kind};`,
				`\tfunction saturate(value: NativeNumeric | bigint): ${kind};`,
				`\tfunction tryFrom(value: NativeNumeric | bigint): ${kind} | undefined;`,
				`\tfunction parse(text: string, radix?: int): ${kind} | undefined;`);
		}
		lines.push('}');
	}
	return original.slice(0, start) + lines.join(original.includes('\r\n') ? '\r\n' : '\n') +
		(original.includes('\r\n') ? '\r\n\r\n' : '\n\n') + original.slice(end);
}
