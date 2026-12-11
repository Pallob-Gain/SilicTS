// SilicTS native buffer binding tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { bindLibrary, prepareNativeBuild } from '../tools/libraries.mjs';
import { declarations, discoverBindings, nativeType, wrappers } from '../tools/bindgen.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha256 = text => createHash('sha256').update(text).digest('hex');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
const llvm = timeout => ({ skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout });

function temporaryProject(prefix) {
	const output = path.join(root, 'out');
	fs.mkdirSync(output, { recursive: true });
	return fs.mkdtempSync(path.join(output, prefix));
}

function removeProject(directory) {
	assert.equal(path.dirname(path.resolve(directory)), path.join(root, 'out'));
	fs.rmSync(directory, { recursive: true, force: true });
}

// Manifests in the shapes `bind` produced before buffer folding existed.
const kinds = { u8: 1, i8: 2, u16: 3, i16: 4, u32: 5, i32: 6, u64: 7, i64: 8, f32: 9, f64: 10 };
const exact = (name, type, cType) => kinds[type] ? { name, type, cType, primitive: kinds[type] } : { name, type, cType };
const returns = (type, cType) => { const { name, ...rest } = exact('', type, cType); return rest; };
const fn = (name, parameters, result, method = false, cName = name) => ({ name, cName, parameters, result, method });
const integer = (name, min, max, cType) => ({ name, type: 'number', min, max, integer: true, cType });
function existingManifests() {
	const free = { format: 'uvm-native-binding-v1', id: 'golden-exact', module: '@silicts-libs/golden-exact', language: 'c++', header: 'fixture/include/library.h', abiVersion: 2, exports: [
		fn('add', [exact('left', 'f64', 'double'), exact('right', 'f64', 'double')], returns('f64', 'double')),
		fn('textLength', [exact('value', 'string', 'const char *')], returns('i32', 'int32_t')),
		fn('isPositive', [exact('value', 'f64', 'double')], returns('boolean', 'bool')),
		fn('byteValue', [exact('value', 'u8', 'uint8_t')], returns('u8', 'uint8_t')),
		fn('loopTest', [exact('count', 'i32', 'int32_t')], returns('i32', 'int32_t')),
		fn('add64', [exact('left', 'u64', 'uint64_t'), exact('right', 'u64', 'uint64_t')], returns('u64', 'uint64_t')),
		fn('signed64', [exact('value', 'i64', 'int64_t')], returns('i64', 'int64_t')),
		fn('step32', [exact('value', 'f32', 'float'), exact('increment', 'f32', 'float')], returns('f32', 'float')),
		fn('bits32', [exact('value', 'f32', 'float')], returns('u32', 'uint32_t')),
		fn('echo16', [exact('value', 'i16', 'int16_t'), exact('other', 'u16', 'uint16_t'), exact('small', 'i8', 'int8_t')], returns('i16', 'int16_t')),
		fn('flag', [exact('enabled', 'boolean', 'bool'), exact('scale', 'number', 'double')], returns('number', 'double'), false, 'demo::flag'),
		fn('reset', [], returns('void', 'void')),
	] };
	const methods = { format: 'uvm-native-binding-v1', id: 'golden-class', module: '@silicts-libs/golden-class', language: 'c++', header: 'fixture\\include\\counter.h', abiVersion: 2, className: 'demo::Counter', exports: [
		fn('increment', [exact('amount', 'i64', 'int64_t')], returns('i64', 'int64_t'), true),
		fn('label', [exact('text', 'string', 'const char *'), exact('enabled', 'boolean', 'bool')], returns('boolean', 'bool'), true),
		fn('dispose', [], returns('void', 'void'), true),
	] };
	const c = { format: 'uvm-native-binding-v1', id: 'golden-c', module: '@silicts-libs/golden-c', language: 'c', header: 'fixture/c.h', abiVersion: 2, exports: [
		fn('mix', [exact('left', 'u32', 'uint32_t'), exact('right', 'f64', 'double')], returns('f64', 'double')),
	] };
	const legacy = { format: 'uvm-native-binding-v1', id: 'golden-legacy', module: '@silicts-libs/golden-legacy', language: 'c++', header: 'fixture/legacy.h', className: 'State', exports: [
		fn('increment', [integer('amount', -2147483648, 2147483647, 'int32_t')], { type: 'number', min: -2147483648, max: 2147483647, integer: true, cType: 'int32_t' }, true),
		fn('length', [{ name: 'text', type: 'string', cType: 'const char *' }], { type: 'number', min: -2147483648, max: 2147483647, integer: true, cType: 'int32_t' }, true),
		fn('positive', [{ name: 'value', type: 'number', cType: 'double' }], { type: 'boolean', cType: 'bool' }, true),
		fn('byte', [integer('value', 0, 255, 'uint8_t')], { type: 'number', min: 0, max: 255, integer: true, cType: 'uint8_t' }, true),
		fn('dispose', [], { type: 'void', cType: 'void' }, true),
	] };
	const legacyC = { format: 'uvm-native-binding-v1', id: 'golden-legacy-c', module: '@silicts-libs/golden-legacy-c', language: 'c', header: 'fixture/legacy-c.h', abiVersion: 1, exports: [
		fn('scale', [{ name: 'value', type: 'number', cType: 'float' }, integer('shift', 0, 65535, 'uint16_t')], { type: 'number', cType: 'double' }),
	] };
	return { free, methods, c, legacy, legacyC };
}

test('wrappers and declarations without buffer forms keep their previous bytes', () => {
	// SHA-256 of the generator output before buffer folding; any byte change here alters existing builds.
	const expected = {
		free: ['473d3eb226f75b2463bb2006a709195037a8adaa790803fade98f0a5edf0e3af', '1b0faa03298d969a43a657ca3327efe5ec10e360047240cbe68e087a74e07fbd'],
		methods: ['ac44ea08d4340d858e4d3bfa9e161aab06fa726f8b69f34a456ceff8f043b602', 'b122dab80bb638eeb8eb42c3eac933f5deabc624c1c84bdd402d3471778726ac'],
		c: ['9799f3c0d926c588d2c54ca2febcad31a6ec9d2d0a94d2e842e4f8402e559eaa', 'c6b64d6c94906547ad29dbf193c3b7d0a7bd905c01c99f1f071a5dce32a241c8'],
		legacy: ['c06edf6b055084dac264b55b86783c546e9ce75c90ceb808a932ee9b4313445d', 'fdeff35e09135c44acf2ef6c917a0f40cf9dde33e71d5eef64d67acb60632b62'],
		legacyC: ['7a8086a33852d2bc252f4011e265c8717f3df022bfc732634f6bdb901abdbcbf', 'b402b5e5e4a518837c99b973bb9457e8e0151826ff6bbb9de34c6938752a6a40'],
	};
	for (const [key, manifest] of Object.entries(existingManifests())) {
		const source = wrappers(manifest).source;
		assert.deepEqual([sha256(source), sha256(declarations(manifest))], expected[key], key);
		assert.doesNotMatch(source, /#include <vector>|thread_local|Native buffer/, key);
	}
});

test('ABI2 owned results and byte pointers are classified with explicit rejection reasons', () => {
	const abi2 = { abiVersion: 2 };
	assert.deepEqual(nativeType('std::vector<uint8_t>', 'std::vector<unsigned char>', true, abi2), { type: 'buffer', cType: 'std::vector<uint8_t>' });
	assert.deepEqual(nativeType('Bytes', 'std::vector<unsigned char, std::allocator<unsigned char> >', true, abi2), { type: 'buffer', cType: 'std::vector<uint8_t>' });
	assert.deepEqual(nativeType('std::string', 'std::string', true, abi2), { type: 'string', cType: 'std::string' });
	assert.deepEqual(nativeType('const std::__cxx11::basic_string<char>', undefined, true, abi2), { type: 'string', cType: 'std::string' });
	assert.throws(() => nativeType('std::vector<uint8_t>', 'std::vector<uint8_t>', true), /owned buffer results require ABI 2/);
	assert.throws(() => nativeType('std::string', 'std::string', true, { abiVersion: 1 }), /owned string results require ABI 2/);
	assert.throws(() => nativeType('std::string', 'std::string', false, abi2), /unsupported C\/C\+\+ type std::string$/);
	assert.throws(() => nativeType('std::vector<int>', 'std::vector<int>', true, abi2), /unsupported/);
	assert.throws(() => nativeType('const uint8_t *'), /unsupported.*byte buffers require ABI 2/);
	assert.throws(() => nativeType('const uint8_t *', 'const uint8_t *', false, abi2), /immediately followed by its unsigned length/);
	assert.throws(() => nativeType('const uint8_t *', 'const uint8_t *', true, abi2), /returned pointers require an explicit ownership recipe/);
	assert.throws(() => nativeType('uint8_t *', 'uint8_t *', false, abi2), /unsupported.*mutable pointers/);
	assert.throws(() => nativeType('void *'), /unsupported/);
	assert.deepEqual(nativeType('const char *', 'const char *', false, abi2), { type: 'string', cType: 'const char *' });
});

test('buffer wrappers check borrowed bytes, length types and bounded owned results', () => {
	const buffer = (name, cType, lengthName, lengthCType) => ({ name, type: 'buffer', cType, lengthName, lengthCType });
	const manifest = { id: 'bytes-demo', header: 'bytes.h', abiVersion: 2, className: 'Codec', exports: [
		fn('pack', [buffer('data', 'const uint8_t *', 'length', 'size_t'), exact('seed', 'u32', 'uint32_t')], { type: 'buffer', cType: 'std::vector<uint8_t>' }, true),
		fn('describe', [buffer('data', 'const void *', 'count', 'uint8_t')], { type: 'string', cType: 'std::string' }, true),
	] };
	const { source } = wrappers(manifest);
	assert.match(source, /#include <type_traits>\n#include <vector>\n#include "bytes.h"\n/);
	assert.match(source, /if\(call->arguments\[0\]\.kind!=4\)return fail\(call,"Native argument type mismatch"\);\nif\(call->arguments\[0\]\.len&&!call->arguments\[0\]\.data\)return fail\(call,"Invalid native buffer"\);\n/);
	assert.ok(source.includes('if(static_cast<size_t>(static_cast<uint8_t>(call->arguments[0].len))!=call->arguments[0].len)return fail(call,"Native buffer length exceeds its C type");'));
	assert.ok(source.includes('state->object.pack(reinterpret_cast<const uint8_t *>(call->arguments[0].data),static_cast<size_t>(call->arguments[0].len),argument_1)'));
	assert.ok(source.includes('state->object.describe(reinterpret_cast<const void *>(call->arguments[0].data),static_cast<uint8_t>(call->arguments[0].len))'));
	assert.ok(source.includes('static thread_local std::vector<uint8_t> result_storage;'));
	assert.ok(source.includes('if(result_storage.size()>65536){std::string().swap(result_storage);return fail(call,"Native string result exceeds 65536 bytes");}'));
	assert.ok(source.includes('call->result={4,0,reinterpret_cast<const uint8_t*>(result_storage.data()),result_storage.size()};'));
	assert.ok(source.includes('call->result={3,0,reinterpret_cast<const uint8_t*>(result_storage.data()),result_storage.size()};'));
	const tampered = (parameter, result = { type: 'void', cType: 'void' }) => () => wrappers({ ...manifest, className: undefined, exports: [fn('bad', [parameter], result)] });
	assert.throws(tampered(buffer('data', 'uint8_t *', 'length', 'size_t')), /Invalid native buffer parameter/);
	assert.throws(tampered(buffer('data', 'const uint8_t *', 'length', 'size_t);abort(')), /Invalid native buffer parameter/);
	assert.throws(tampered({ name: 'data', type: 'buffer', cType: 'const uint8_t *' }), /dedicated wrapper recipe/);
	assert.throws(tampered(exact('value', 'u8', 'uint8_t'), { type: 'buffer', cType: 'const uint8_t *' }), /ownership recipe/);
	assert.throws(() => wrappers({ ...manifest, abiVersion: undefined, className: undefined, exports: [fn('pack', [buffer('data', 'const uint8_t *', 'length', 'size_t')], { type: 'void', cType: 'void' })] }), /dedicated wrapper recipe/);
	assert.match(declarations(manifest), /^import type \{ SerialBuffer \} from "@silicts\/hardware";\nexport declare function pack\(data: SerialBuffer \| ArrayBuffer \| ArrayBufferView, seed: u32\): SerialBuffer;\nexport declare function describe\(data: SerialBuffer \| ArrayBuffer \| ArrayBufferView\): string;\n$/m);
});

test('existing headers discover the same exports and identities', llvm(60000), () => {
	assert.ok(clang, missing);
	const directory = temporaryProject('native-buffer-identity-');
	try {
		const header = path.join(directory, 'existing.h');
		fs.writeFileSync(header, `// SilicTS native binding identity fixture. Project license not selected.
#pragma once
#include <stddef.h>
#include <stdint.h>
double add(double left, double right);
int32_t textLength(const char* value);
bool isPositive(double value);
uint8_t byteValue(uint8_t value);
const char* borrowedText();
int32_t loopTest(int32_t count);
uint64_t add64(uint64_t left, uint64_t right);
int64_t signed64(int64_t value);
float step32(float value, float increment);
uint32_t bits32(float value);
unsigned short narrow(unsigned short value, signed char other, short third);
void reset();
uint32_t measure(const char* text, uint32_t length);
uint32_t raw(const uint8_t* data);
size_t count(size_t value);
long wide(long value, unsigned long other);
int unnamed(int, unsigned int);
namespace demo {
int32_t scaled(int32_t value, float factor);
class Counter {
	int32_t total = 0;
public:
	int32_t increment(int32_t amount);
	bool label(const char* text, bool enabled);
	uint64_t wideTotal();
	void dispose();
};
}
`);
		// SHA-256 of discovered exports before buffer folding. Export ids hash these symbol objects.
		const expected = {
			'free/1': ['43cc2df56a7725c6364e217bdd0adbb82c621053619766589a4da79caf186e3e', 'borrowedText,add64,signed64,raw,count,wide'],
			'free/2': ['b071ec876e9dea39455e02569e8de660d4af881ccdcf7af55e0ea60513361428', 'borrowedText,raw'],
			'demo::Counter/1': ['71c6bd80d0dbc248a44893f12e83513ce89c94312cd1c171d1d90e4832bda599', 'wideTotal'],
			'demo::Counter/2': ['0d9acf9189c1a5ece7761dd8e70e34d2f81ba846cf080c193cb81eb63983c1ee', ''],
		};
		for (const className of [undefined, 'demo::Counter']) for (const abiVersion of [1, 2]) {
			const found = discoverBindings(header, { clang, className, numeric: { abiVersion, wordBits: 64, longBits: 32 } });
			const key = `${className ?? 'free'}/${abiVersion}`;
			assert.deepEqual([sha256(JSON.stringify(found.exports)), found.rejected.map(item => item.name).join(',')], expected[key], key);
		}
	} finally { removeProject(directory); }
});

const header = `// SilicTS native buffer test fixture. Project license not selected.
#pragma once
#include <stddef.h>
#include <stdint.h>
#include <string>
#include <vector>
typedef const uint8_t* bytes_t;
uint32_t sum(const uint8_t* data, size_t length);
std::vector<uint8_t> reversed(const uint8_t* data, uint32_t length);
std::string hex(const uint8_t* data, size_t length);
std::vector<uint8_t> repeat(uint8_t value, uint32_t count);
std::string letters(uint32_t count);
uint32_t span(const void* data, uint8_t length);
int32_t first(bytes_t data, std::size_t length, int32_t fallback);
uint32_t dangling(const uint8_t* data);
uint32_t signedLength(const uint8_t* data, int length);
void mutate(uint8_t* data, size_t length);
`;
const implementation = `// SilicTS native buffer test fixture. Project license not selected.
#include "buffers.h"
#include <algorithm>
uint32_t sum(const uint8_t* data, size_t length) { uint32_t total = 0; for (size_t i = 0; i < length; i++) total += data[i]; return total; }
std::vector<uint8_t> reversed(const uint8_t* data, uint32_t length) { std::vector<uint8_t> bytes(data, data + length); std::reverse(bytes.begin(), bytes.end()); return bytes; }
std::string hex(const uint8_t* data, size_t length) {
	static const char digits[] = "0123456789abcdef";
	std::string text;
	for (size_t i = 0; i < length; i++) { text.push_back(digits[data[i] >> 4]); text.push_back(digits[data[i] & 15]); }
	return text;
}
std::vector<uint8_t> repeat(uint8_t value, uint32_t count) { return std::vector<uint8_t>(count, value); }
std::string letters(uint32_t count) { return std::string(count, 'a'); }
uint32_t span(const void* data, uint8_t length) { return data ? length : 0; }
int32_t first(bytes_t data, std::size_t length, int32_t fallback) { return length ? data[0] : fallback; }
uint32_t dangling(const uint8_t* data) { return data[0]; }
uint32_t signedLength(const uint8_t* data, int length) { return length > 0 ? data[0] : 0; }
void mutate(uint8_t* data, size_t length) { if (length) data[0] = 0; }
`;

function bufferProject() {
	const directory = temporaryProject('native-buffers-');
	fs.writeFileSync(path.join(directory, 'buffers.h'), header);
	fs.writeFileSync(path.join(directory, 'buffers.cpp'), implementation);
	return directory;
}

test('bind folds const byte pointers with their lengths and owned vector/string results', llvm(120000), async () => {
	assert.ok(clang, missing);
	const directory = bufferProject();
	try {
		const options = { header: 'buffers.h', sources: ['buffers.cpp'], name: 'buffers', clang };
		const manifest = await bindLibrary(directory, options);
		const saved = JSON.parse(fs.readFileSync(path.join(manifest.directory, 'binding.json'), 'utf8'));
		const shape = name => { const symbol = saved.exports.find(item => item.name === name); return { parameters: symbol.parameters, result: symbol.result }; };
		const folded = (cType, lengthName, lengthCType, name = 'data') => ({ name, type: 'buffer', cType, lengthName, lengthCType });
		assert.deepEqual(saved.exports.map(symbol => symbol.name), ['sum', 'reversed', 'hex', 'repeat', 'letters', 'span', 'first']);
		assert.deepEqual(shape('sum'), { parameters: [folded('const uint8_t *', 'length', 'size_t')], result: { type: 'u32', cType: 'uint32_t', primitive: 5 } });
		assert.deepEqual(shape('reversed'), { parameters: [folded('const uint8_t *', 'length', 'uint32_t')], result: { type: 'buffer', cType: 'std::vector<uint8_t>' } });
		assert.deepEqual(shape('hex'), { parameters: [folded('const uint8_t *', 'length', 'size_t')], result: { type: 'string', cType: 'std::string' } });
		assert.deepEqual(shape('letters'), { parameters: [exact('count', 'u32', 'uint32_t')], result: { type: 'string', cType: 'std::string' } });
		assert.deepEqual(shape('span'), { parameters: [folded('const void *', 'length', 'uint8_t')], result: { type: 'u32', cType: 'uint32_t', primitive: 5 } });
		assert.deepEqual(shape('first'), { parameters: [folded('const uint8_t *', 'length', 'std::size_t'), exact('fallback', 'i32', 'int32_t')], result: { type: 'i32', cType: 'int32_t', primitive: 6 } });
		const reasons = Object.fromEntries(saved.rejected.map(item => [item.name, item.reason]));
		assert.deepEqual(Object.keys(reasons).sort(), ['dangling', 'mutate', 'signedLength']);
		assert.match(reasons.dangling, /byte pointer parameter data must be immediately followed by an unsigned length parameter/);
		assert.match(reasons.signedLength, /byte pointer parameter data must be immediately followed by an unsigned length parameter/);
		assert.match(reasons.mutate, /mutable pointers/);
		const types = fs.readFileSync(path.join(manifest.directory, 'index.d.ts'), 'utf8');
		assert.match(types, /^import type \{ SerialBuffer \} from "@silicts\/hardware";$/m);
		assert.match(types, /^export declare function sum\(data: SerialBuffer \| ArrayBuffer \| ArrayBufferView\): u32;$/m);
		assert.match(types, /^export declare function reversed\(data: SerialBuffer \| ArrayBuffer \| ArrayBufferView\): SerialBuffer;$/m);
		assert.match(types, /^export declare function hex\(data: SerialBuffer \| ArrayBuffer \| ArrayBufferView\): string;$/m);
		assert.match(types, /^export declare function first\(data: SerialBuffer \| ArrayBuffer \| ArrayBufferView, fallback: i32\): i32;$/m);
		assert.doesNotMatch(types, /length/);

		// Folded lengths are checked per target by the wrapper, so size_t lengths do not block a shared binding.
		const shared = await bindLibrary(directory, { ...options, targets: ['host', 'esp32s3'] });
		assert.deepEqual(new Set(shared.targets), new Set(['host', 'esp32s3']));
		assert.deepEqual(shared.exports.map(symbol => symbol.id), manifest.exports.map(symbol => symbol.id));
		const prepared = await prepareNativeBuild(directory, { target: 'esp32s3', directory: path.join(directory, 'firmware'), usedImports: shared.exports.map(symbol => symbol.id) });
		assert.deepEqual(prepared.sources, [path.join(shared.directory, 'wrapper.cpp'), path.join(directory, 'buffers.cpp')]);

		// ABI1 never folds; every buffer form stays rejected with the reason it needs ABI2.
		const legacy = discoverBindings(path.join(directory, 'buffers.h'), { clang, numeric: { abiVersion: 1 } });
		assert.deepEqual(legacy.exports.map(symbol => symbol.name), []);
		const legacyReasons = Object.fromEntries(legacy.rejected.map(item => [item.name, item.reason]));
		assert.match(legacyReasons.sum, /pointer\/length byte buffers require ABI 2/);
		assert.match(legacyReasons.letters, /owned string results require ABI 2/);
		assert.match(legacyReasons.repeat, /owned buffer results require ABI 2/);
	} finally { removeProject(directory); }
});

test('rebinding keeps older exports, qualifies scoped length typedefs and renames reserved parameter names', llvm(120000), async () => {
	assert.ok(clang, missing);
	const directory = temporaryProject('native-scoped-');
	try {
		fs.writeFileSync(path.join(directory, 'scoped.h'), `// SilicTS scoped binding fixture. Project license not selected.
#pragma once
#include <cstddef>
#include <cstdint>
#include <vector>
namespace codec {
typedef uint16_t length_t;
uint32_t sum(const uint8_t* data, length_t length);
struct Box {
	using size_type = std::size_t;
	uint32_t count(const uint8_t* data, size_type length);
};
}
int32_t pick(int32_t value);
std::vector<uint8_t> pick(const uint8_t* data, size_t length);
int32_t shift(int32_t in, int32_t function);
`);
		fs.writeFileSync(path.join(directory, 'scoped.cpp'), `// SilicTS scoped binding fixture. Project license not selected.
#include "scoped.h"
uint32_t codec::sum(const uint8_t* data, length_t length) { uint32_t total = 0; for (length_t i = 0; i < length; i++) total += data[i]; return total; }
uint32_t codec::Box::count(const uint8_t*, size_type length) { return static_cast<uint32_t>(length); }
int32_t pick(int32_t value) { return value; }
std::vector<uint8_t> pick(const uint8_t* data, size_t length) { return std::vector<uint8_t>(data, data + length); }
int32_t shift(int32_t in, int32_t function) { return in << function; }
`);
		const found = discoverBindings(path.join(directory, 'scoped.h'), { clang, numeric: { abiVersion: 2 } });
		assert.deepEqual(found.exports.map(symbol => symbol.name), ['sum', 'pick', 'shift']);
		const sum = found.exports.find(symbol => symbol.name === 'sum');
		assert.equal(sum.parameters[0].lengthCType, 'codec::length_t');
		// The overload a header bound before buffer forms keeps its export; the newer form is rejected.
		assert.deepEqual(found.exports.find(symbol => symbol.name === 'pick').parameters.map(p => p.type), ['i32']);
		assert.deepEqual(found.rejected.map(item => item.name), ['pick']);
		assert.match(found.rejected[0].reason, /overload of an existing binding requires an explicit selected-signature recipe/);
		assert.deepEqual(found.exports.find(symbol => symbol.name === 'shift').parameters.map(p => p.name), ['argument0', 'argument1']);
		const method = discoverBindings(path.join(directory, 'scoped.h'), { clang, className: 'codec::Box', numeric: { abiVersion: 2 } });
		assert.equal(method.exports[0].parameters[0].lengthCType, 'codec::Box::size_type');

		// The generated wrapper compiles with the qualified length type.
		const manifest = await bindLibrary(directory, { header: 'scoped.h', sources: ['scoped.cpp'], name: 'scoped', clang });
		assert.match(fs.readFileSync(path.join(manifest.directory, 'index.d.ts'), 'utf8'), /^export declare function shift\(argument0: i32, argument1: i32\): i32;$/m);
		const prepared = await prepareNativeBuild(directory, { target: 'host', directory: path.join(directory, 'host'), clang, usedImports: manifest.exports.map(symbol => symbol.id) });
		assert.equal(prepared.objects.length, 2);

		// Newer forms never push the older exports past the 64-export limit.
		const many = Array.from({ length: 64 }, (_, index) => `int32_t value${index}(int32_t input);`).join('\n');
		fs.writeFileSync(path.join(directory, 'many.h'), `#pragma once\n#include <cstddef>\n#include <cstdint>\n${many}\nuint32_t total(const uint8_t* data, size_t length);\n`);
		const capped = discoverBindings(path.join(directory, 'many.h'), { clang, numeric: { abiVersion: 2 } });
		assert.equal(capped.exports.length, 64);
		assert.ok(!capped.exports.some(symbol => symbol.name === 'total'));
		assert.match(capped.rejected.find(item => item.name === 'total').reason, /more than 64 exports/);
	} finally { removeProject(directory); }
});

test('host AOT calls pass borrowed buffers and copy bounded owned results', llvm(600000), async () => {
	assert.ok(clang, missing);
	const directory = bufferProject();
	try {
		const manifest = await bindLibrary(directory, { header: 'buffers.h', sources: ['buffers.cpp'], name: 'buffers', clang });
		assert.equal(manifest.abiVersion, 2);
		const executable = name => path.join(directory, process.platform === 'win32' ? `${name}.exe` : `${name}.native`);
		const compile = (name, source) => {
			const input = path.join(directory, `${name}.uvm`);
			fs.writeFileSync(input, compileSource(source, { fileName: path.join(directory, `${name}.ts`), target: 'desktop' }));
			return input;
		};
		const input = compile('main', `import {sum,reversed,hex,repeat,letters,span,first} from '@silicts-libs/buffers';
const bytes=Buffer.from([1,2,3,250]);
const storage=new ArrayBuffer(6);
const view=new Uint8Array(storage,1,3);
view[0]=10;view[1]=20;view[2]=30;
console.log('sum',sum(bytes),sum(view),sum(storage),sum(Buffer.alloc(0)),sum(new ArrayBuffer(0)));
const back=reversed(bytes);
console.log('reversed',back.length,back[0],back[3],back.toString('hex'),reversed(Buffer.alloc(0)).length);
console.log('hex',hex(bytes),hex(view),hex(new Uint8Array(0)).length);
console.log('serial input',sum(back),hex(back));
console.log('first',first(view,-1),first(Buffer.alloc(0),-1));
console.log('span',span(Buffer.alloc(255,1)));
const large=repeat(7,65536);
console.log('boundary',large.length,large[65535],letters(65536).length,repeat(1,0).length,letters(0).length);`);
		const app = await buildAot({ input, output: executable('main'), clang, projectRoot: directory }, { quiet: true });
		const result = spawnSync(app.output, [], { input: 'reset\nquit\n', encoding: 'latin1', windowsHide: true, timeout: 20000 });
		assert.equal(result.status, 0, result.stderr);
		const expected = ['sum 256 60 60 0 0', 'reversed 4 250 1 fa030201 0', 'hex 010203fa 0a141e 0', 'serial input 256 fa030201',
			'first 10 -1', 'span 255', 'boundary 65536 7 65536 0 0'];
		const snapshots = decodeOutput(result.stdout);
		assert.equal(snapshots.length, 2);
		for (const snapshot of snapshots) {
			assert.equal(snapshot.faulted, false, JSON.stringify(snapshot.failure));
			assert.deepEqual(snapshot.logs, expected);
		}

		// Oversized results and lengths that do not fit their C type are fatal native errors, not catchable throws.
		for (const [name, call, message] of [
			['oversize-buffer', 'repeat(7,65537).length', /Native buffer result exceeds 65536 bytes/],
			['oversize-string', 'letters(65537).length', /Native string result exceeds 65536 bytes/],
			['length-type', 'span(Buffer.alloc(256))', /Native buffer length exceeds its C type/],
		]) {
			const failing = compile(name, `import {repeat,letters,span} from '@silicts-libs/buffers';
try { console.log('value', ${call}); } catch (error) { console.log('caught'); } finally { console.log('finally'); }`);
			const built = await buildAot({ input: failing, output: executable(name), clang, projectRoot: directory }, { quiet: true, build: false });
			const run = spawnSync(built.output, [], { input: 'quit\n', encoding: 'latin1', windowsHide: true, timeout: 20000 });
			const [panic] = decodeOutput(run.stdout);
			assert.equal(panic.faulted, true, name);
			assert.match(panic.failure.message, message, name);
			assert.deepEqual(panic.logs.filter(line => /value|caught|finally/.test(line)), [], name);
		}
	} finally { removeProject(directory); }
});
