// SilicTS UVM38 typed JSON schema compiler. Project license not selected.
import ts from 'typescript';

const N = Object.freeze({
	NULL: 0, BOOL: 1, NUMBER: 2, STRING: 3, PRIMITIVE: 4, ARRAY: 5, OBJECT: 6, RECORD: 7,
	TEXT: 8, UNION: 9, DYNAMIC: 10, TUPLE: 11, BOOLEAN: 12, NUMERIC: 13, BASE64: 14,
});
const MAX_NODES = 256, MAX_DEPTH = 32, MAX_BYTES = 65536;
const token = [N.NULL, N.BOOL, N.NUMBER, N.STRING, N.NUMBER, N.ARRAY, N.OBJECT, N.OBJECT,
	N.STRING, N.UNION, N.DYNAMIC, N.ARRAY, N.BOOL, N.NUMBER, N.STRING];
const literal = node => [N.NULL, N.TEXT, N.BOOLEAN, N.NUMERIC].includes(node.tag);

// The decoder selects a union branch before building the value. Repeated
// token classes require distinct literals or a common required discriminator.
function checkUnion(ids, nodes, fail) {
	const groups = new Map();
	for (const id of ids) {
		const node = nodes[id], kind = token[node.tag];
		if (kind === N.DYNAMIC || kind === N.UNION) fail('unsupported nested JSON union');
		if (!groups.has(kind)) groups.set(kind, []);
		groups.get(kind).push(node);
	}
	const distinct = values => values.every(literal) && new Set(values.map(v => v.value)).size === values.length;
	for (const [kind, group] of groups) {
		if (group.length === 1 || distinct(group)) continue;
		if (kind !== N.OBJECT) fail('ambiguous JSON union for the same token kind');
		if (group.every(node => node.tag === N.OBJECT)) {
			const discriminants = group.map(node => new Map(node.fields.filter(f => !f.optional).map(f => [f.key, nodes[f.id]])));
			if ([...discriminants[0].keys()].some(key => distinct(discriminants.map(map => map.get(key) ?? {})))) continue;
		}
		fail('object unions need one shared required field with distinct literal values');
	}
}

function flags(compiler, options) {
	if (!options) return 0;
	while (ts.isParenthesizedExpression(options)) options = options.expression;
	if (ts.isObjectLiteralExpression(options)) {
		if (!options.properties.length) return 0;
		const [field] = options.properties;
		if (options.properties.length === 1 && ts.isPropertyAssignment(field) &&
			(ts.isIdentifier(field.name) || ts.isStringLiteral(field.name)) && field.name.text === 'unknownFields' &&
			ts.isStringLiteralLike(field.initializer) && ['strip', 'reject'].includes(field.initializer.text))
			return Number(field.initializer.text === 'reject');
	}
	compiler.fail(options, "decode options require a literal { unknownFields: 'strip' | 'reject' }");
}

// Only data objects can be created from JSON. In particular a class's public
// shape does not authorize fabricating a constructor, methods or private brand.
function plainObject(compiler, type, seen = new Set()) {
	if (seen.has(type)) return true;
	seen.add(type);
	if (type.isIntersection()) return type.types.every(item => plainObject(compiler, item, seen));
	if (!(type.flags & ts.TypeFlags.Object) || type.isClass() ||
		compiler.builtins.intrinsics.get(type.getSymbol())?.kind === 'native-type' ||
		type.getCallSignatures().length || type.getConstructSignatures().length) return false;
	if (type.objectFlags & ts.ObjectFlags.Mapped) {
		// keyof T can expose *no* fields before instantiation. Never silently
		// encode that as a closed empty object and strip all the input.
		compiler.checker.getPropertiesOfType(type);
		const keys = type.constraintType;
		const concrete = flags => flags & (ts.TypeFlags.String | ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral | ts.TypeFlags.Never);
		if (type.declaration?.nameType || !keys || !(keys.isUnion() ? keys.types : [keys]).every(key => concrete(key.flags))) return false;
	}
	return !type.getBaseTypes()?.some(base => !plainObject(compiler, base, seen));
}

export function jsonSchema(compiler, call, resultForm) {
	if (compiler.packageVersion !== 38) compiler.fail(call, 'Typed JSON decoding requires UVM38');
	if (call.typeArguments?.length !== 1 || call.arguments.length < 1 || call.arguments.length > (resultForm ? 2 : 1) ||
		call.questionDotToken || call.arguments.some(ts.isSpreadElement))
		compiler.fail(call, 'Typed JSON decoding requires one explicit concrete type and a non-spread input');
	return buildJsonSchema(compiler, call.typeArguments[0], call.arguments[1]);
}

// Request.json has no explicit input argument. Its only parameter slot
// transports the schema across the asynchronous body read.
export function requestSchema(compiler, call, declaration) {
	if (compiler.packageVersion !== 38 || call.arguments.length > 1 || call.arguments.some(ts.isSpreadElement))
		compiler.fail(call, 'Request.json requires UVM38 and at most one literal options object');
	return buildJsonSchema(compiler, call.typeArguments?.[0] ?? declaration.typeParameters[0].default, call.arguments[0]);
}

function buildJsonSchema(compiler, source, options) {
	const { checker, builtins, primitiveLanguage } = compiler;
	const mode = flags(compiler, options);
	const nodes = [], memo = new Map(), descriptors = new Map(), active = new Set();
	const json = [...builtins.intrinsics].find(([, entry]) => entry.kind === 'json-value')?.[0];
	const dynamic = json && checker.getDeclaredTypeOfSymbol(json);
	function defined(type) {
		if (!type.isUnion() || !type.types.some(item => item.flags & ts.TypeFlags.Undefined)) return type;
		const parts = type.types.filter(item => !(item.flags & ts.TypeFlags.Undefined));
		if (dynamic && parts.length === dynamic.types.length && parts.every(item => dynamic.types.includes(item))) return dynamic;
		return checker.getUnionType(parts);
	}

	function add(type, path, depth) {
		const fail = message => compiler.fail(source, 'JSON schema at ' + path + ': ' + message);
		if (depth > MAX_DEPTH) fail('nesting exceeds 32 nodes');
		const old = memo.get(type);
		if (old !== undefined) {
			if (depth - 1 + nodes[old].height > MAX_DEPTH) fail('nesting exceeds 32 nodes');
			return old;
		}
		if (active.has(type)) fail('recursive schemas are unsupported; use the SDK JsonValue for dynamic subtrees');
		active.add(type);
		let height = 1;
		const child = (next, suffix) => {
			const id = add(next, path + suffix, depth + 1);
			height = Math.max(height, nodes[id].height + 1);
			return id;
		};
		const checkCount = count => { if (count > MAX_NODES) fail('more than 256 members'); };
		const unsupported = () => fail('expected a concrete JSON data type, received ' + checker.typeToString(type));
		const F = ts.TypeFlags, f = type.flags;
		let node;
		if (type === dynamic) node = { tag: N.DYNAMIC };
		else if (builtins.intrinsics.get(type.getSymbol())?.jsonBase64) node = { tag: N.BASE64 };
		else if (f & F.Null) node = { tag: N.NULL };
		else if (f & F.Boolean) node = { tag: N.BOOL };
		else if (f & F.Number) node = { tag: N.NUMBER };
		else if (f & F.String) node = { tag: N.STRING };
		else if (f & F.StringLiteral) node = { tag: N.TEXT, value: type.value };
		else if (f & F.BooleanLiteral) node = { tag: N.BOOLEAN, value: type.intrinsicName === 'true' };
		else if (f & F.NumberLiteral && Number.isFinite(type.value)) node = { tag: N.NUMERIC, value: type.value };
		else if (primitiveLanguage.trusted(type.aliasSymbol) && primitiveLanguage.nameKind(type.aliasSymbol.name))
			node = { tag: N.PRIMITIVE, kind: primitiveLanguage.nameKind(type.aliasSymbol.name) };
		else if (type.isUnion()) {
			checkCount(type.types.length);
			const ids = type.types.map((item, i) => child(item, '|' + i));
			checkUnion(ids, nodes, fail);
			node = { tag: N.UNION, ids };
		} else if (checker.isTupleType(type)) {
			const items = checker.getTypeArguments(type);
			checkCount(items.length);
			if (type.target.elementFlags.some(flag => flag !== ts.ElementFlags.Required)) fail('only fixed required tuples are supported');
			node = { tag: N.TUPLE, ids: items.map((item, i) => child(item, '[' + i + ']')) };
		} else if (checker.isArrayType(type)) {
			node = { tag: N.ARRAY, id: child(checker.getTypeArguments(type)[0], '[]') };
		} else {
			if (!plainObject(compiler, type)) unsupported();
			const keys = checker.getPropertiesOfType(type), indices = checker.getIndexInfosOfType(type);
			if (indices.length) {
				if (keys.length || indices.length !== 1 || !(indices[0].keyType.flags & F.String))
					fail('use a standalone string index signature or Record<string, T>');
				node = { tag: N.RECORD, id: child(defined(indices[0].type), '[key]') };
			} else {
				checkCount(keys.length);
				const fields = keys.map(field => {
					const key = field.name, optional = !!(field.flags & ts.SymbolFlags.Optional);
					if (!(field.flags & ts.SymbolFlags.Property) || field.flags & ts.SymbolFlags.Accessor ||
						field.escapedName.startsWith('__@') || field.declarations?.some(d => d.name && ts.isPrivateIdentifier(d.name)))
						fail('unsupported non-data field ' + key);
					const value = checker.getTypeOfSymbolAtLocation(field, source);
					return { key, optional, id: child(optional ? defined(value) : value, '.' + key) };
				});
				node = { tag: N.OBJECT, fields };
			}
		}
		active.delete(type);
		// Identical anonymous types can have different checker identities.
		// Compare only compiler descriptors with resolved child IDs. Preserve
		// field order, optionality, tuple positions and union selection order.
		// This host-only key never enters the package or the generated code.
		const signature = node.fields || node.ids || node.id !== undefined ? JSON.stringify(node) : undefined;
		let id = descriptors.get(signature);
		if (id === undefined) {
			if (nodes.length >= MAX_NODES) fail('schema exceeds 256 nodes');
			id = nodes.push({ ...node, height }) - 1;
			if (signature !== undefined) descriptors.set(signature, id);
		}
		memo.set(type, id);
		return id;
	}
	add(checker.getTypeFromTypeNode(source), '$', 1);
	return { jsonSchema: Array.from(encode(nodes, mode, message => compiler.fail(source, message))) };
}

// Child IDs precede their parent. The final node is the root.
function encode(nodes, mode, fail) {
	const bytes = Buffer.allocUnsafe(MAX_BYTES);
	let offset = 0;
	function reserve(size) {
		if (offset + size > MAX_BYTES) fail('JSON schema exceeds 65536 bytes');
		offset += size;
		return offset - size;
	}
	const u8 = n => bytes.writeUInt8(n, reserve(1));
	const u16 = n => bytes.writeUInt16LE(n, reserve(2));
	function string(value, max) {
		if (!value.isWellFormed()) fail('JSON schema contains an unpaired surrogate');
		const length = Buffer.byteLength(value);
		if (length > max) fail('JSON schema string exceeds ' + max + ' UTF-8 bytes');
		u16(length);
		bytes.write(value, reserve(length), length, 'utf8');
	}
	u8(1); u8(mode); u16(nodes.length);
	for (const node of nodes) {
		u8(node.tag);
		switch (node.tag) {
			case N.PRIMITIVE: u8(node.kind); break;
			case N.ARRAY: case N.RECORD: u16(node.id); break;
			case N.OBJECT:
				u16(node.fields.length);
				for (const { key, id, optional } of node.fields) { string(key, 4096); u16(id); u8(Number(optional)); }
				break;
			case N.TEXT: string(node.value, 65535); break;
			case N.UNION: case N.TUPLE:
				u16(node.ids.length);
				for (const id of node.ids) u16(id);
				break;
			case N.BOOLEAN: u8(Number(node.value)); break;
			case N.NUMERIC: bytes.writeDoubleLE(node.value, reserve(8)); break;
		}
	}
	return bytes.subarray(0, offset);
}
