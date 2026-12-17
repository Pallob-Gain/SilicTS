// SilicTS SDK numeric framing regressions. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

// Exercise real SDK parsers with a deterministic clock and no live sockets.
// Expose private helpers in this in-memory copy only.
function load(name, imports, extra = '') {
	const source = readFileSync(new URL('../sdk/' + name + '.ts', import.meta.url), 'utf8');
	const js = ts.transpileModule(source + '\n' + extra, {
		compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
	}).outputText;
	const exports = {};
	// TypeScript erases the machine types. These two SDK helpers operate
	// within JS safe integers. Model the positive integer quotient at the
	// i32 deadline boundary and check the widened SNTP operands.
	function exact(value) {
		assert.ok(Number.isSafeInteger(value));
		return value;
	}
	function deadlineMs(value) {
		assert.ok(value >= 0 && value <= 0x7fffffff);
		return Math.trunc(value);
	}
	new Function('require', 'exports', 'i32', 'i64', js)(id => imports[id] ?? assert.fail(id), exports, deadlineMs, exact);
	return exports;
}

const now = 4294967297;
const system = { timer: { getMicroseconds: () => now } };
const deadline = load('system/deadline', { './index': system });
const clock = { '../system/index': system, '../system/deadline': deadline };

test('monotonic deadlines round positive microseconds up and saturate at INT32_MAX', () => {
	for (const [us, ms] of [
		[-1, 0], [0, 0], [1, 1], [999, 1], [1000, 1], [1001, 2],
		[2147483646000, 2147483646], [2147483646001, 2147483647],
		[2147483647000, 2147483647], [2147483647001, 2147483647],
	]) assert.equal(deadline.remainingMilliseconds(now + us), ms, String(us));
});

test('HTTP checks decimal lengths, hex chunks and cumulative bytes before overflow', () => {
	const { decimal, chunkLength, ClientStreamResponse } = load('http/client-core',
		{ ...clock, './encoding': load('http/encoding', {}) }, 'export { decimal, chunkLength };');
	for (const invalid of ['', '+2', '1e3', '3.0', '0x10', '00000000001'])
		assert.throws(() => decimal(invalid), /Invalid HTTP Content-Length/);
	assert.equal(decimal('0000000001'), 1);
	assert.equal(decimal('2147483647'), 2147483647);
	for (const large of ['2147483648', '9999999999'])
		assert.throws(() => decimal(large), /exceeds 2 GiB/);
	assert.equal(chunkLength('7fffffff;flag'), 2147483647);
	for (const large of ['80000000', 'ffffffff', '000000000'])
		assert.throws(() => chunkLength(large), /chunk length exceeds/);
	const body = new ClientStreamResponse();
	body.consume(2147483647);
	assert.throws(() => body.consume(1), /body exceeds/);
	assert.equal(body.total, 2147483647);
});

test('SNTP converts both sides of the 2036 rollover and floors the 32-bit fraction', () => {
	const { answer } = load('sntp/index', { ...clock, '../udp/index': {}, '../net/index': {}, '../net/native': {} },
		'export { answer };');
	const request = Buffer.alloc(48), data = Buffer.alloc(48);
	data[0] = 0x24;
	data[1] = 2;
	const packet = { address: '127.0.0.1', port: 123, truncated: false, data };
	for (const seconds of [1577836800, 2085978495, 2085978496, 4102444799]) {
		data.writeUInt32BE((seconds + 2208988800) % 4294967296, 40);
		for (const fraction of [0, 4294967, 4294968, 0x40000000, 0xffffffff]) {
			data.writeUInt32BE(fraction, 44);
			const expected = seconds * 1000 + Number(BigInt(fraction) * 1000n >> 32n);
			assert.equal(answer(packet, request, packet.address, packet.port), expected);
		}
	}
});
