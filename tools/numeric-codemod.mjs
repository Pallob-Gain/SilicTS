// SilicTS N1 step 7a. Project license not selected.
// node tools/numeric-codemod.mjs --sdk
// Read only SDK TypeScript and generate the preview used by the internal checker.
// The binding catalog, source tree and CLI keep their current behavior.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { migrateExpression } from './numeric-sdk-expressions.mjs';
import { machinePrimitiveDeclarations } from '../compiler/numeric-declarations.mjs';

const root = path.resolve(import.meta.dirname, '..');
const source = path.join(root, 'sdk');
const output = path.join(root, 'out', 'n1');

// Reviewed SDK classification from the D8 study, keyed by declarations rather
// than offsets. A qualified name takes precedence. Do not guess a type for a
// new API or depend on an ignored copy of the study being present.
const rules = {
	audio: {
		int: 'volume timeoutMs write percent value checkedVolume decibels bytes audioWrite encodedWrite',
		u32: 'sampleRate bufferedBytes underruns stackFree rate', u8: 'channels levels checkedChannels',
		u64: 'encodedBytes decodedFrames playedFrames',
	},
	canvas: {
		f32: 'globalAlpha lineWidth miterLimit alpha maximum channel value x y cpx cpy cp1x cp1y cp2x cp2y width height a b c d e f g h angle radius startAngle endAngle radiusX radiusY rotation r',
		u16: 'constructor.width constructor.height __attach.width __attach.height CanvasElement.width CanvasElement.height',
		u32: 'rgb widget color', u8: 'ruleFlag op opcode flags',
	},
	'console.d.ts': { int: 'A' },
	'core.d.ts': { NativeNumeric: 'value' },
	display: { f32: 'percent', u16: 'getWidth getHeight width height', u8: 'cs dc reset address', u32: 'frequencyHz' },
	fs: { int: 'position write maximum fsWrite filePosition', i64: 'size mtimeMs' },
	hardware: {
		u8: 'pins clk cmd d0 d1 d2 d3 d4 d5 d6 d7 sck mosi miso cs port sda scl address mclk bclk ws dataOut dataIn enablePin number spiPorts i2cPorts i2sPorts uartPorts adcPins ledcChannels pcntUnits mcpwmGroups rmtTxChannels exposedPins tx rx backlightPin dc reset mode interrupt pin channel resolutionBits a b SerialBuffer.[] Uart.read value read',
		u32: 'offset size frequencyHz baudRate symbol filterNs resolutionHz',
		u16: 'cpuFrequenciesMHz width height readAdc Adc.read',
		int: 'length debounceMs readEncoder cycles readPulseCount duration0 duration1 PulseCounter.read QuadratureEncoder.read byteLength index',
		f32: 'duty readPwmDuty readMotorDuty readDuty initialDuty',
	},
	http: {
		int: 'port timeoutMs maxBytes remaining timeout code defaultPort bodyLength limit decimal index whitespace extensionToken extensionQuote chunkLength constructor.status left length hex status.code',
		i64: 'deadline', u16: 'tokenCode.code ResponseHead.status hex.code',
	},
	https: { int: 'port' },
	json: { f64: 'JsonValue', int: 'offset' },
	lib: {
		NativeNumeric: 'PropertyKey replacement BigIntConstructor.value DateConstructor.value stringify.value',
		int: 'length A assign index start end fromIndex indexOf findIndex keys entries push unshift deleteCount T race any size position endPosition count limit capturesAndOffset search radix bits getUTCFullYear getUTCMonth getUTCDate getUTCDay getUTCHours getUTCMinutes getUTCSeconds getUTCMilliseconds getTimezoneOffset year month day hours minutes seconds milliseconds lastIndex byteLength begin byteOffset',
		u16: 'charCodeAt codes',
		f32: 'NaN Infinity E LN2 LN10 LOG2E LOG10E PI SQRT1_2 SQRT2',
		f64: 'NumberConstructor parseInt parseFloat getTime valueOf parse UTC',
		i64: 'now',
	},
	net: {
		int: 'channel maxClients timeoutMs port maxBytes tcpWrite status httpWrite udpSend tlsWrite wsWrite',
		i64: 'epochMilliseconds', u16: 'AddressInfo.port remotePort',
	},
	'primitives.d.ts': { int: 'length BYTES_PER_ELEMENT index start end offset target keys entries byteOffset' },
	resources: { int: 'id byteLength offset maximum', u32: 'checksum' },
	sntp: { int: 'QueryOptions.port attempts timeoutMs value minimum maximum bounded', i64: 'query sync answer', u16: 'answer.port' },
	ssr: { N: 'Child value', int: 'index' },
	system: { i64: 'getMicroseconds deadline', int: 'timeoutMs remainingMilliseconds' },
	tcp: { int: 'port timeoutMs maxBytes' },
	thread: { int: 'value timeout milliseconds core priority timeoutMs capacity', N: 'SharedScalar' },
	'timers.d.ts': { int: 'delayMs', u32: 'setTimeout setInterval id requestAnimationFrame', f64: 'time' },
	tls: { int: 'port timeoutMs', i64: 'epochMilliseconds' },
	touch: { u8: 'address reset interrupt' },
	udp: { int: 'BindOptions.port Peer.port value minimum maxBytes', u16: 'Datagram.port' },
	'ui.d.ts': {
		NativeNumeric: 'StateScalar', int: 'N StateRepeat', u32: 'ColorValue',
		f32: 'flex fontSize padding gap width height value', u8: 'borderRadius borderWidth',
	},
	video: { u16: 'width height', u32: 'widget', int: 'bytes playMjpeg maximumFrames start findMarker' },
	web: { int: 'index' },
	websocket: {
		int: 'maxBytes timeoutMs maxMessageBytes port code pendingWrites inputAt headLength length controlLength value minimum maximum bounded remaining problem begin parse size validateUpgrade count available flags',
		u16: 'closeCode failureCode peerCode fail.code problem.code', i64: 'left deadline info', u8: 'opcode kind',
	},
	widgets: { int: 'maxLength selected minYear maxYear capacity', f32: 'points minimum maximum data value', u16: 'width height' },
	wifi: { int: 'channel maxClients timeoutMs' },
};
const lookup = new Map(Object.entries(rules).map(([group, kinds]) =>
	[group, new Map(Object.entries(kinds).flatMap(([kind, names]) => names.split(' ').map(name => [name, kind])))]));

function declarationNames(node) {
	const names = [];
	for (let parent = node.parent; parent; parent = parent.parent) {
		if (parent.name) names.push(parent.name.getText());
		else if (ts.isIndexSignatureDeclaration(parent)) names.push('[]');
		else if (ts.isConstructorDeclaration(parent)) names.push('constructor');
	}
	return names;
}

const elements = {
	Int8: 'i8', Uint8: 'u8', Uint8Clamped: 'u8', Int16: 'i16', Uint16: 'u16',
	Int32: 'i32', Uint32: 'u32', Float32: 'f32', Float64: 'f64',
};

// S16 and S17. Match the element in the method name or enclosing container.
// Offsets, callback indexes and byte counts are always signed int.
function binaryType(node, [name, owner, ...ancestors]) {
	const container = ancestors.at(-1) ?? owner ?? name;
	const array = container.match(/^(\w+)Array(?:Constructor)?$/);
	const element = array && elements[array[1]];
	if (element) {
		if (['length', 'BYTES_PER_ELEMENT', 'index', 'start', 'end', 'offset', 'byteOffset', 'target', 'keys'].includes(name)) return 'int';
		if (name === 'entries' && ts.isTupleTypeNode(node.parent) && node === node.parent.elements[0]) return 'int';
		return element;
	}
	if (container === 'DataView') {
		if (name === 'byteOffset') return 'int';
		return elements[(name === 'value' ? owner : name).replace(/^(get|set)/, '')];
	}
	if (container !== 'Buffer' && container !== 'BufferConstructor') return;
	if (name === 'fill' || owner === 'fill' && name === 'value' || owner === 'from' && name === 'value') return 'u8';
	if (name === 'value' || name.startsWith('read')) {
		const storage = (name === 'value' ? owner : name).replace(/^(read|write)/, '').replace(/(LE|BE)$/, '').replace('UInt', 'Uint');
		return storage === 'Float' ? 'f32' : storage === 'Double' ? 'f64' : elements[storage];
	}
	return 'int';
}

// A constrained TypeScript generic infers the literal 0 for state(0), which
// would prohibit even state.value = 1. Widen unbranded literals for editors
// while preserving an explicit machine kind. Only the source checker knows
// the original spelling (e.g. 0 vs 0.0) and target-dependent literal ranges.
const numericResults = [
	'type __silictsNumericValue<T extends NativeNumeric> = T extends NativeNumeric',
	'\t? keyof T extends keyof Number ? NativeNumeric extends T ? f64 : `${T}` extends `${bigint}` ? int : f32 : T',
	'\t: never;',
	'type __silictsSign<T extends NativeNumeric> = typeof __silictsNumericKind_f32 extends keyof T ? f32',
	'\t: typeof __silictsNumericKind_f64 extends keyof T ? f64',
	'\t: keyof T extends keyof Number ? f64 : int;',
	// Preserve explicit double precision in both SDK projections. A projected f64
	// has no brand, but accepts every machine scalar, unlike a literal.
	'type __silictsMathKind<T extends NativeNumeric> = T extends NativeNumeric',
	"\t? keyof T extends keyof Number ? NativeNumeric extends T ? 'f64' : 'literal'",
	'\t: NonNullable<T[Exclude<keyof T, keyof Number>]> : never;',
	// The editor infers from the arguments. The compiler also sees an explicit f64 destination.
	"type __silictsReal<K> = 'f64' extends K ? f64 : f32;",
	// S4.4 preserves equal narrow kinds. Only the two pointer-sensitive
	// pairs remain unions until the checker knows the compiled target.
	'type __silictsCommon<T extends NativeNumeric, K = __silictsMathKind<T>> =',
	"\t'f64' extends K ? f64 : 'f32' extends K ? f32 :",
	"\t'f32' extends __silictsMathKind<__silictsNumericValue<T>> ? f32 :",
	"\t'u64' extends K ? u64 : 'usize' extends K ? 'i64' extends K ? i64 | usize : usize :",
	"\t'i64' extends K ? i64 : 'isize' extends K ? 'u32' extends K ? u32 | isize : isize :",
	"\t'u32' extends K ? u32 : [K] extends ['u8'] ? u8 : [K] extends ['i8'] ? i8 :",
	"\t[K] extends ['u16'] ? u16 : [K] extends ['i16'] ? i16 : int;",
	'',
];

// S10. TypeScript cannot choose an overload by numeric kind. Expose the
// argument kind through generics, using the distinct brand keys where a
// result changes kind. The checker decides promotions and contextual f32.
function mathSignature(name) {
	const unary = name + '<T extends NativeNumeric>(value: T): ';
	switch (name) {
		case 'abs': case 'floor': case 'ceil': case 'round': case 'trunc':
			return unary + '__silictsNumericValue<T>;';
		case 'sign':
			return unary + '__silictsSign<__silictsNumericValue<T>>;';
		case 'sqrt': case 'sin': case 'cos': case 'tan': case 'log': case 'exp':
			return unary + '__silictsReal<__silictsMathKind<T>>;';
		case 'pow':
			return 'pow<A extends NativeNumeric, B extends NativeNumeric>(base: A, exponent: B): __silictsReal<__silictsMathKind<A> | __silictsMathKind<B>>;';
		case 'clz32': return 'clz32(value: u32): int;';
		case 'imul': return 'imul(left: i32, right: i32): int;';
		case 'min': case 'max':
			return name + '<T extends [NativeNumeric, ...NativeNumeric[]]>(...values: T): __silictsCommon<T[int]>;';
		default: throw new Error('Unclassified Math method ' + name);
	}
}

function reason(group, name, kind) {
	if (kind === 'i64') {
		if (name === 'size') return 'File sizes may exceed 4 GiB';
		if (name === 'deadline' || name === 'getMicroseconds') return 'Monotonic microseconds exceed 32 bits';
		if (name === 'left' || name === 'info') return 'WebSocket frame length before validation';
		return 'Unix time in milliseconds exceeds 32 bits';
	}
	if (kind === 'f64') {
		if (group === 'json') return 'Unschematized JSON numeric value (S14)';
		if (group === 'timers.d.ts') return 'Animation-frame timestamp with fractional milliseconds (S15)';
		if (['getTime', 'valueOf', 'parse', 'UTC'].includes(name)) return 'Invalid dates must retain NaN (S15)';
		if (['NumberConstructor', 'parseFloat', 'parseInt'].includes(name)) return 'Text conversion retains binary64 precision and NaN (S13)';
		return 'Explicit binary64 SDK value (S9, S10)';
	}
	if (kind === 'u64') return 'Exact cumulative audio frame or byte count';
	if (kind === 'u32' && group === 'timers.d.ts') return 'Opaque timer identifier (S15)';
	if (kind === 'NativeNumeric') return 'Accept every machine numeric kind';
	if (kind === 'N') return 'Preserve the numeric kind supplied by the caller';
	return 'SDK classification for ' + group + '.' + name;
}

function migrate(file, text, report) {
	const group = file.split('/')[0];
	const src = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
	const edits = [];
	function edit(start, end, replacement, reason) {
		const { line, character } = src.getLineAndCharacterOfPosition(start);
		const old = text.slice(start, end);
		report.push({ file: 'sdk/' + file, line: line + 1, column: character + 1, old, replacement, reason, needsReview: false });
		edits.push({ start, end, replacement });
	}
	function replace(node, replacement, reason) {
		edit(node.getStart(), node.end, replacement, reason);
	}
	let primitiveEnd = 0;
	if (file === 'primitives.d.ts') {
		const endMarker = '/** The concrete native element kinds';
		const start = text.indexOf('// Optional brands');
		primitiveEnd = text.indexOf(endMarker);
		const generated = machinePrimitiveDeclarations(text);
		edit(start, primitiveEnd, generated.slice(start, generated.indexOf(endMarker)), 'Per-kind TypeScript brands and conversion namespaces (N1 step 3)');
	}
	// NativeNumeric is a constraint, never the type of a stored value.
	// Preserve the incoming kind through text rendering and through each
	// shared-data leaf. Use the TypeScript float default only when no kind is supplied.
	function domainTypes(node) {
		const ssr = file === 'ssr/index.ts';
		const name = node.name?.text;
		if (ts.isTypeAliasDeclaration(node) && (ssr ? name === 'Child' : name === 'SharedScalar' || name === 'SharedValue'))
			edit(node.name.end, node.name.end, '<N extends NativeNumeric = f32>', 'One numeric kind per stored domain');
		if (ssr && ts.isFunctionDeclaration(node)) {
			if (name === 'each')
				edit(node.typeParameters.end, node.typeParameters.end, ', N extends NativeNumeric = f32', 'Preserve numeric component output');
			if (name === 'child' || name === 'attribute')
				edit(node.name.end, node.name.end, '<N extends NativeNumeric>', 'Format numeric inputs at their own width');
		}
		if (!ts.isTypeReferenceNode(node)) return;
		const ref = node.typeName.text;
		if (ssr && ref === 'Child')
			edit(node.end, node.end, '<N>', 'Preserve numeric child output');
		if (ssr) return;
		if (ref === 'NativeNumeric' && ts.isTypeReferenceNode(node.parent) && node.parent.typeName.text === 'PackedArray')
			replace(node, 'N', 'Retain the packed element kind');
		if (ref === 'SharedScalar' || ref === 'SharedValue') {
			const infer = ts.isConditionalTypeNode(node.parent) && node.parent.extendsType === node;
			edit(node.end, node.end, infer ? '<infer N>' : '<N>', 'Preserve the numeric kind independently per shared leaf');
		}
	}
	function visit(node) {
		if (node.end <= primitiveEnd) return;
		if (migrateExpression(file, node, lookup.get(group), edit, replace)) return;
		if (file === 'ssr/index.ts' || file === 'thread/types.ts') domainTypes(node);
		if (file === 'canvas/index.ts' && ts.isParameter(node) && node.parent.name?.text === 'emit' &&
			!node.type && node.initializer && ts.isNumericLiteral(node.initializer)) {
			const kind = lookup.get('canvas').get(node.name.text);
			if (!kind) throw new Error('Missing Canvas command type for ' + node.name.text);
			edit(node.name.end, node.name.end, ': ' + kind, 'Match the native Canvas command argument despite a zero default');
		}
		if (file === 'audio/index.ts' && ts.isPropertyDeclaration(node) && node.name.text === 'channels' && !node.type)
			edit(node.name.end, node.name.end, ': u8', 'Match the declared AudioDevice channel count storage');
		// Both views and buffers expose byteLength and slice. Without a brand
		// TypeScript infers new Uint8Array(view) as a shared backing overload.
		if (group === 'lib' && ts.isInterfaceDeclaration(node) && node.name.text === 'ArrayBuffer') {
			const newline = text.includes('\r\n') ? '\r\n' : '\n';
			edit(node.getStart(), node.getStart(), 'declare const __silictsArrayBuffer: unique symbol;' + newline, 'Distinguish native buffers from typed views');
			edit(node.members.pos, node.members.pos, newline + '\treadonly [__silictsArrayBuffer]: true;', 'Prevent aliasing a view through the buffer overload');
		}
		if (ts.isMethodSignature(node) && node.name?.text === 'at' && ts.isInterfaceDeclaration(node.parent)) {
			const type = node.parent.name.text, methods = [];
			if (type === 'Array' || type === 'ReadonlyArray' || type === 'PackedArray' ||
				Object.hasOwn(elements, type.replace(/Array$/, '')) && type.endsWith('Array')) {
				const element = elements[type.slice(0, -5)] ?? 'T';
				if (type !== 'Array' && type !== 'ReadonlyArray') {
					methods.push(`includes(value: ${element}, fromIndex?: int): boolean;`);
					methods.push(`indexOf(value: ${element}, fromIndex?: int): int;`);
				}
				methods.push(`lastIndexOf(value: ${element}, fromIndex?: int): int;`);
				const newline = text.includes('\r\n') ? '\r\n\t' : '\n\t';
				edit(node.end, node.end, newline + methods.join(newline), 'Exact numeric search with an optional signed index (S8.2)');
			}
		}
		if (group === 'lib' && ts.isInterfaceDeclaration(node) && node.name.text === 'Math')
			edit(node.getStart(), node.getStart(), numericResults.join(text.includes('\r\n') ? '\r\n' : '\n'), 'Widen inferred literals without losing explicit kinds');
		if (group === 'lib' && ts.isMethodSignature(node) && node.parent.name?.text === 'Math')
			return replace(node, mathSignature(node.name.text), 'Kind-preserving Math signature (S10)');
		if ((file === 'core.d.ts' || file === 'ui.d.ts') && ts.isFunctionDeclaration(node) && node.name.text === 'state') {
			if (node.parameters[0].type.kind === ts.SyntaxKind.NumberKeyword)
				return replace(node, '', 'Merge into the generic numeric state overload');
			if (node.typeParameters)
				return replace(node, 'export function state<T extends NativeNumeric>(value: T): State<__silictsNumericValue<T>>;', 'Preserve numeric state width and allow updates to literal initializers');
		}
		if (node.kind !== ts.SyntaxKind.NumberKeyword) return ts.forEachChild(node, visit);
		const names = declarationNames(node);
		const [name, parent] = names;
		if (group === 'ui.d.ts') {
			if (ts.isUnionTypeNode(node.parent) && node.parent.types.some(t => t.getText() === 'NativeNumeric'))
				return replace(node.parent, node.parent.types.filter(t => t !== node).map(t => t.getText()).join(' | '), 'Keep the existing numeric union member');
			if (name === 'StateValueOf')
				return replace(node, node === node.parent.extendsType ? 'NativeNumeric' : '__silictsNumericValue<T>', 'Preserve the numeric type in grouped state');
		}
		if (group === 'lib' || group === 'buffer.d.ts') {
			const kind = binaryType(node, names);
			if (kind) return replace(node, kind, 'Element width follows its storage, lengths and offsets are signed (S16, S17)');
		}
		const table = lookup.get(group);
		const kind = table?.get(parent + '.' + name) ?? table?.get(name);
		if (!kind) throw new Error(file + ': unclassified SDK number in ' + names.reverse().join('.'));
		replace(node, kind, reason(group, name, kind));
	}
	visit(src);
	let cursor = 0, result = '';
	for (const { start, end, replacement } of edits.sort((a, b) => a.start - b.start)) {
		if (start < cursor) throw new Error('Overlapping edits in ' + file);
		result += text.slice(cursor, start) + replacement;
		cursor = end;
	}
	return result + text.slice(cursor);
}

export function previewSdk() {
	const migrated = fs.readFileSync(path.join(source, 'primitives.d.ts'), 'utf8').includes('type int = i32;');
	const files = new Map(), report = [];
	function walk(relative) {
		const directory = path.join(source, relative);
		for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
			const file = path.posix.join(relative, entry.name);
			if (entry.isDirectory()) walk(file);
			else if (entry.isFile() && /\.tsx?$/.test(file)) {
				const text = fs.readFileSync(path.join(source, file), 'utf8');
				files.set(file, migrated ? text : migrate(file, text, report));
			}
		}
	}
	walk('');
	return { files, report };
}

// The only output is the ignored preview tree. Refuse redirects into the
// tracked SDK, and leave already identical files untouched on a repeat run.
export function writeSdkPreview() {
	const { files, report } = previewSdk();
	let changed = 0;
	function write(file, text) {
		const parts = file.split('/');
		const name = parts.pop();
		let directory = root;
		for (const part of ['out', 'n1', ...parts]) {
			directory = path.join(directory, part);
			if (!fs.existsSync(directory)) fs.mkdirSync(directory);
			if (!fs.lstatSync(directory).isDirectory()) throw new Error('Expected plain directory ' + directory);
		}
		const target = path.join(directory, name);
		const existing = fs.lstatSync(target, { throwIfNoEntry: false });
		if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new Error('Expected unlinked file ' + target);
		if (existing && fs.readFileSync(target, 'utf8') === text) return;
		fs.writeFileSync(target, text);
		changed++;
	}
	for (const [file, text] of files) write('sdk/' + file, text);
	write('sdk-changes.json', JSON.stringify(report, null, '\t') + '\n');
	return { directory: path.join(output, 'sdk'), files: files.size, edits: report.length, changed };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	if (process.argv.length !== 3 || process.argv[2] !== '--sdk') throw new Error('Usage: node tools/numeric-codemod.mjs --sdk');
	console.log(writeSdkPreview());
}
