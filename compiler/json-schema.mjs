// SilicTS typed JSON schema compiler. Project license not selected.
import ts from 'typescript';
import { numericRepresentation } from './numeric-representation.mjs';
import { fitsRecordBody, reserveLayout } from './records.mjs';
import { collectionElement, jsonProjection } from './json-projection.mjs';

const N = Object.freeze({
	NULL: 0, BOOL: 1, NUMBER: 2, STRING: 3, PRIMITIVE: 4, ARRAY: 5, OBJECT: 6, RECORD: 7,
	TEXT: 8, UNION: 9, DYNAMIC: 10, TUPLE: 11, BOOLEAN: 12, NUMERIC: 13, BASE64: 14, PLANNED_OBJECT: 15,
});
const MAX_NODES = 256, MAX_DEPTH = 32, MAX_BYTES = 65536;
// 0 is UVM40 binary64. Only an exact, required scalar may
// establish a register representation at the decoder boundary.
const scalarKind = leaf => leaf.tag === N.NUMBER ? 0 : leaf.tag === N.PRIMITIVE ? leaf.kind :
	leaf.tag === N.BOOL ? 'boolean' : undefined;
const scalarLeaf = node => [N.NULL, N.BOOL, N.NUMBER, N.STRING, N.PRIMITIVE, N.TEXT, N.BOOLEAN, N.NUMERIC].includes(node?.tag);
const collection = node => node?.tag === N.ARRAY || node?.tag === N.TUPLE;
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
	if (call.typeArguments?.length !== 1 || call.arguments.length < 1 || call.arguments.length > (resultForm ? 2 : 1) ||
		call.questionDotToken || call.arguments.some(ts.isSpreadElement))
		compiler.fail(call, 'Typed JSON decoding requires one explicit concrete type and a non-spread input');
	return buildJsonSchema(compiler, call.typeArguments[0], call.arguments[1]);
}

// UTF-8 order matches str::cmp on the target. Bound the table by both
// schema capacity and the maximum number of decoded keys.
function recordKeys(names) {
	if (!names.size || names.size > 256) return;
	const sorted = [];
	let length = 2;
	for (const name of names) {
		if (!name.isWellFormed()) return;
		const bytes = Buffer.from(name);
		length += bytes.length + 2;
		if (bytes.length > 4096 || length > MAX_BYTES) return;
		sorted.push(bytes);
	}
	const encoded = [names.size & 255, names.size >> 8];
	for (const bytes of sorted.sort(Buffer.compare))
		encoded.push(bytes.length & 255, bytes.length >> 8, ...bytes);
	return encoded;
}

// Descriptor IDs can be shared by several keys. Union the selected
// ordinals, then propagate full-value requirements downwards in reverse
// schema order. A subtree that escapes can never see a narrowed sibling.
function nestedProjection(nodes, schema, kept) {
	const root = nodes.length - 1, requests = new Map(), full = new Set();
	let scalar = kept.immutable, leaf;
	const sites = [], dataSites = [];
	function request(id) {
		if (!requests.has(id)) requests.set(id, new Set());
		return requests.get(id);
	}
	for (const { path, plain } of kept.paths) {
		let frontier = new Set([root]), branched = false;
		scalar &&= plain && path.length > 1;
		for (const { key, access } of path) {
			const next = new Set();
			const readField = id => {
				const fields = nodes[id].fields;
				const index = fields?.findIndex(field => field.key === key) ?? -1;
				if (index < 0) { scalar = false; full.add(id); return; }
				const selected = request(id);
				selected.add(index);
				if (!branched && access) dataSites.push({ id, access });
				scalar &&= selected.size === 1 && !fields[index].optional;
				next.add(fields[index].id);
			};
			for (const id of frontier) {
				const node = nodes[id];
				if (node.tag === N.RECORD) {
					scalar = false;
					if (access && ts.isElementAccessExpression(access) &&
						!ts.isStringLiteralLike(access.argumentExpression)) { full.add(id); continue; }
					request(id).add(key);
					// The entire value of each observed key can escape.
					full.add(node.id);
				} else if (node.tag === N.UNION) {
					// The discriminator still selects a full schema at runtime.
					// Union the observations in each object branch independently.
					// Never replace a nullable or tagged receiver with a scalar.
					branched = true;
					scalar = false;
					request(id);
					for (const child of node.ids) readField(child);
				} else if (collection(node)) {
					// Preserve every index and bound. A length read observes
					// only the container, never any individual element.
					scalar = false;
					const child = collectionElement(node, key);
					if (child === undefined && key !== 'length') { full.add(id); continue; }
					request(id);
					if (child !== undefined) next.add(child);
				} else readField(id);
			}
			frontier = next;
		}
		for (const id of frontier) full.add(id);
		scalar &&= frontier.size === 1 &&
			[N.BOOL, N.NUMBER, N.STRING, N.PRIMITIVE].includes(nodes[frontier.values().next().value].tag);
		if (scalar) {
			leaf = nodes[frontier.values().next().value];
			for (let i = path.length - 1; i >= 0; --i) sites.push(path[i].access);
		}
	}
	for (let id = root; id >= 0; --id) {
		if (!full.has(id) && requests.has(id)) continue;
		requests.delete(id);
		const node = nodes[id];
		for (const field of node.fields ?? []) full.add(field.id);
		for (const child of node.ids ?? []) full.add(child);
		if (node.id !== undefined) full.add(node.id);
	}
	// Children precede parents. Omit a redundant all-ones mask unless
	// an intermediate object must route the decoder to a deeper mask.
	const bitmap = new Array(Math.ceil(nodes.length / 8)).fill(0), masks = [];
	let count = 0, open = false;
	for (let id = 0; id <= root; ++id) {
		const selected = requests.get(id);
		if (!selected) continue;
		const node = nodes[id];
		if (node.tag === N.RECORD) {
			const keys = recordKeys(selected);
			if (!keys || schema.jsonSchema.length + bitmap.length + masks.length + keys.length > MAX_BYTES) return;
			masks.push(...keys);
			bitmap[id >> 3] |= 1 << (id & 7);
			count++;
			open = true;
			continue;
		}
		if (collection(node) || node.tag === N.UNION) {
			// A container bit carries reachability only. The child masks
			// describe the common shape across every occurrence of an item.
			const children = node.ids ?? [node.id];
			if (children.some(child => bitmap[child >> 3] & (1 << (child & 7)))) {
				bitmap[id >> 3] |= 1 << (id & 7);
				count++;
			}
			continue;
		}
		const fields = node.fields;
		if (!scalar && selected.size === fields.length &&
			!fields.some(f => bitmap[f.id >> 3] & (1 << (f.id & 7)))) continue;
		bitmap[id >> 3] |= 1 << (id & 7);
		const mask = new Array(Math.ceil(fields.length / 8)).fill(0);
		for (const index of selected) mask[index >> 3] |= 1 << (index & 7);
		masks.push(...mask);
		count++;
	}
	if (count < 2 || scalar && count !== kept.paths[0].path.length || !(bitmap[root >> 3] & (1 << (root & 7))) ||
		schema.jsonSchema.length + bitmap.length + masks.length > MAX_BYTES) return;
	const bytes = schema.jsonSchema.slice();
	bytes[0] = open ? 6 : scalar ? 5 : 4;
	bytes.splice(4, 0, ...bitmap);
	bytes.push(...masks);
	return { schema: { jsonSchema: bytes }, sites: scalar ? sites : undefined,
		kind: scalar ? scalarKind(leaf) : undefined,
		// Fully retained children may escape and acquire accessors.
		dataSites: scalar ? undefined : dataSites
			.filter(({ id }) => bitmap[id >> 3] & (1 << (id & 7))).map(({ access }) => access) };
}

// Project only after the literal fast path. Keep all nodes and actions so
// dropped fields are validated by the very same schema as a full decode.
export function projectJsonSchema(compiler, call, { schema, nodes }) {
	const root = nodes.at(-1);
	// Open records may retain a finite set of literal keys. Keep their
	// regular indexed reads, including a missing-key result. The decoder
	// still checks every key, value, duplicate and length limit.
	if (root.tag === N.RECORD) {
		if (constantJsonText(compiler, call.arguments[0]) !== undefined) return;
		const kept = jsonProjection(compiler, call, nodes, collection, scalarLeaf, { open: true });
		const keys = kept && recordKeys(kept);
		const bitmap = new Array(Math.ceil(nodes.length / 8)).fill(0);
		if (!keys || schema.jsonSchema.length + bitmap.length + keys.length > MAX_BYTES) return;
		bitmap[bitmap.length - 1] = 1 << ((nodes.length - 1) & 7);
		const bytes = schema.jsonSchema.slice();
		bytes[0] = 6;
		bytes.splice(4, 0, ...bitmap);
		bytes.push(...keys);
		return { schema: { jsonSchema: bytes } };
	}
	if (root.tag === N.UNION && root.ids.some(id => nodes[id].fields?.length)) {
		if (constantJsonText(compiler, call.arguments[0]) !== undefined) return;
		const fields = root.ids.flatMap(id => nodes[id].fields ?? []);
		const kept = jsonProjection(compiler, call, nodes, collection, scalarLeaf, { fields });
		if (kept?.paths) return nestedProjection(nodes, schema, kept);
		return;
	}
	// Each mask spans the checked object width, up to 256 fields. The
	// decoder reserves its compact direct plan for the first 64-field tier.
	if (root.tag !== N.OBJECT || !root.fields.length) return;
	const fields = root.fields, size = Math.ceil(fields.length / 8);
	if (schema.jsonSchema.length + size > MAX_BYTES || constantJsonText(compiler, call.arguments[0]) !== undefined) return;
	const kept = jsonProjection(compiler, call, nodes, collection, scalarLeaf);
	if (!kept) return;
	if (kept.paths) {
		const nested = nestedProjection(nodes, schema, kept);
		if (nested) return nested;
	}
	const selected = kept.sites && fields.find(field => kept.has(field.key));
	const scalar = selected && !selected.optional &&
		[N.BOOL, N.NUMBER, N.STRING, N.PRIMITIVE].includes(nodes[selected.id].tag);
	if (!scalar && kept.size === fields.length) return;
	const mask = new Array(size).fill(0);
	for (const [index, field] of fields.entries())
		if (kept.has(field.key)) mask[index >> 3] |= 1 << (index & 7);
	const bytes = schema.jsonSchema.slice();
	bytes[0] = scalar ? 3 : 2;
	bytes.push(...mask);
	return { schema: { jsonSchema: bytes }, sites: scalar ? kept.sites : undefined,
		kind: scalar ? scalarKind(nodes[selected.id]) : undefined,
		dataSites: scalar ? undefined : kept.dataSites };
}

// Request.json has no explicit input argument. Its only parameter slot
// transports the schema across the asynchronous body read.
export function requestSchema(compiler, call, declaration) {
	if (call.arguments.length > 1 || call.arguments.some(ts.isSpreadElement))
		compiler.fail(call, 'Request.json accepts at most one literal options object');
	return buildJsonSchema(compiler, call.typeArguments?.[0] ?? declaration.typeParameters[0].default, call.arguments[0]).schema;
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
		else if (numericRepresentation(type).exact) node = { tag: N.NUMBER };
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
	const schema = { jsonSchema: Array.from(encode(nodes, mode, message => compiler.fail(source, message))) };
	return { schema, nodes, kind: scalarKind(nodes.at(-1)) };
}

// Only choose valid, flat, closed records. Keep the original decimal
// token and member order, which JSON.parse + Object.keys would lose for
// 64-bit integers and numeric-looking names. Unsupported inputs, including
// duplicates, must still run the original parser and its ordered failures.
const member = /[ \t\n\r]*"([^"\\\x00-\x1f]+)"[ \t\n\r]*:[ \t\n\r]*("[^"\\\x00-\x1f]*"|true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)[ \t\n\r]*([,}])/y;

function primitiveToken(kind, token, value) {
	if (kind <= 8) {
		// Unsigned "-0" and integer-looking floats are rejected by the
		// device's exact decimal reader. Never wrap an invalid external value.
		const signed = !(kind & 1);
		if (!/^-?\d{1,20}$/.test(token) || (!signed && token[0] === '-')) return;
		const width = 8 << ((kind - 1) >> 1);
		const integer = BigInt(token);
		if ((signed ? BigInt.asIntN : BigInt.asUintN)(width, integer) !== integer) return;
		return BigInt.asUintN(width, integer).toString();
	}
	// Decimal -> f64 -> f32 need not match a direct decimal -> f32
	// conversion. Restrict f32 to an exact final narrowing.
	const bytes = Buffer.alloc(8);
	if (kind === 9) {
		if (Math.fround(value) !== value) return;
		bytes.writeFloatLE(value);
		return String(bytes.readUInt32LE());
	}
	if (kind === 10) {
		bytes.writeDoubleLE(value);
		return String(bytes.readBigUInt64LE());
	}
}

// Follow lexical const bindings, never an asserted literal type. Object
// reads need the module pass's exact read-site proof (no escapes, getters
// or writers). A module binding may still be in its temporal dead zone.
// The caller evaluates the original expression before constructing a value.
function constantJsonText(compiler, node) {
	for (let depth = 0; depth <= 32; depth++) {
		if (ts.isStringLiteralLike(node)) return node.text;
		const property = compiler.modulePropertyReads?.get(node);
		if (typeof property === 'string') return property;
		if (ts.isParenthesizedExpression(node)) {
			node = node.expression;
			continue;
		}
		if (!ts.isIdentifier(node)) return;
		const symbol = compiler.resolveSymbol(node), decl = symbol?.valueDeclaration;
		if (!decl || symbol.declarations?.length !== 1 || !ts.isVariableDeclaration(decl) ||
			!ts.isIdentifier(decl.name) || !decl.initializer || !ts.isVariableDeclarationList(decl.parent) ||
			!(decl.parent.flags & ts.NodeFlags.Const) || !ts.isVariableStatement(decl.parent.parent) ||
			decl.getSourceFile() !== node.getSourceFile() || decl.end > node.pos) return;
		node = decl.initializer;
	}
}

export function literalJsonRecord(compiler, call, nodes) {
	if (call.arguments.length !== 1 ||
		call.questionDotToken || call.expression.questionDotToken) return;
	const text = constantJsonText(compiler, call.arguments[0]);
	if (text === undefined) return;
	// A 4 KiB input, one container and at most 31 members are strictly
	// inside every relevant input, depth, decoded value and key budget.
	if (text[0] !== '{' || text.length > 4096 || !text.isWellFormed() || Buffer.byteLength(text) > 4096) return;
	const root = nodes?.at(-1);
	if (nodes && (root.tag !== N.OBJECT || root.fields.length > 31 || root.fields.some(f => f.optional))) return;
	const fields = [], values = [], seen = new Set();
	let offset = 1;
	for (;;) {
		member.lastIndex = offset;
		const match = member.exec(text);
		if (!match || fields.length >= 31) return;
		offset = member.lastIndex;
		const [, key, token, delimiter] = match;
		if (seen.has(key) || key === '__proto__') return;
		seen.add(key);
		const field = root?.fields.find(f => f.key === key);
		if (root && !field) return;
		const expected = field && nodes[field.id];
		let value = JSON.parse(token);
		const tag = value === null ? N.NULL : typeof value === 'boolean' ? N.BOOL :
			typeof value === 'number' ? N.NUMBER : N.STRING;
		if (tag === N.NUMBER && !Number.isFinite(value)) return;
		let kind = tag === N.NUMBER ? 11 : tag === N.BOOL ? 12 : 13;
		if (expected?.tag === N.PRIMITIVE && tag === N.NUMBER) {
			kind = expected.kind;
			const bits = primitiveToken(kind, token, value);
			if (bits === undefined) return;
			value = { primitive: kind, bits };
		} else if (expected && expected.tag !== tag) return;

		fields.push([key, kind]);
		values.push(value);
		if (delimiter === '}') break;
	}
	if (offset !== text.length || (root && fields.length !== root.fields.length) ||
		!fitsRecordBody(fields, 2)) return;
	const layout = reserveLayout(compiler, fields);
	if (layout) return { layout, values };
}


// Each object field has room for a sorted ordinal because the schema never
// exceeds 256 nodes. Compare UTF-8 bytes, matching Rust str order even for
// non-BMP names. An unknown key is never accepted on a hash alone.
function planObject(fields, nodes) {
	const optionalLeaf = fields.some(f => f.optional);
	const flat = fields.length <= 64 && (optionalLeaf || fields.some(f => nodes[f.id].tag === N.STRING)) &&
		fields.every(({ key, id }) => !/[\x00-\x1f"\\]/u.test(key) &&
			[N.NUMBER, N.STRING, N.BOOL, N.PRIMITIVE].includes(nodes[id].tag));
	// Install the verified required prefix as one shape. Missing optional
	// fields never acquire slots. All-required numeric records stay packed.
	const direct = fields.length >= 2 && fields.length <= 64 &&
		!fields[0].optional && !fields[1].optional &&
		fields.some(f => f.optional || ![N.NUMBER, N.BOOL, N.PRIMITIVE, N.BOOLEAN, N.NUMERIC].includes(nodes[f.id].tag));
	if (!flat && !direct && fields.length < 8) return;
	const order = fields.map(({ key }, index) => ({ index, bytes: Buffer.from(key) }))
		.sort((a, b) => Buffer.compare(a.bytes, b.bytes));
	// Use the four spare bits of a flat action for bounded lookahead.
	// Skip absent optionals only after matching the actual required key.
	// Decode runs of required numbers with one action dispatch per run.
	const plans = fields.map(({ key, id, optional }, i) => ({
		key, id, ordinal: order[i].index,
		action: flat ? (nodes[id].tag === N.BOOL ? 5 : nodes[id].tag) | (optional ? 0x80 : 0) : Number(optional),
	}));
	if (flat && fields.length >= 8) {
		for (let i = 0; i < fields.length; i++) {
			const optional = fields[i].optional;
			if (!optional && plans[i].action !== N.NUMBER) continue;
			let end = i + 1;
			if (optional) {
				while (end < fields.length && fields[end].optional) end++;
				if (end < fields.length && end - i <= 15) plans[i].action |= (end - i) << 3;
			} else {
				while (end < fields.length && end - i < 16 && plans[end].action === N.NUMBER) end++;
				plans[i].action |= (end - i - 1) << 3;
				i = end - 1;
			}
		}
	}
	return plans;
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
		const plan = node.tag === N.OBJECT ? planObject(node.fields, nodes) : undefined;
		if (plan) {
			u8(N.PLANNED_OBJECT);
			u16(plan.length);
			for (const { key, id, ordinal, action } of plan) {
				string(key, 4096); u8(id); u8(ordinal); u8(action);
			}
			continue;
		}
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
