// SilicTS trust-source selection in compiled SDK calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSource } from '../compiler/index.mjs';

const explicit = 'silicts.tls.connect';
const bundled = 'silicts.tls.connectDefault';
const tls = "import { connect } from '@silicts/tls';";

function imports(source) {
	const binary = compileSource(source, { target: 'uvm-esp32s3-reference' });
	return (binary.toString('latin1').match(/silicts\.tls\.connect(?:Default)?/g) ?? []).sort();
}

test('explicit CA strings, including invalid and empty strings, only link explicit trust', () => {
	assert.deepEqual(imports(`${tls}
		const ca = 'private CA';
		connect({ host: 'a.local', port: 443, ca });
		connect({ host: 'b.local', port: 443, ca: '' });
	`), [explicit]);
});

test('HTTPS, streamed HTTPS and WSS can all forward explicit trust without linking public roots', () => {
	assert.deepEqual(imports(`
		import { request } from '@silicts/https/client';
		import { requestStream } from '@silicts/https/stream';
		import { connect as wss } from '@silicts/websocket/client';
		request({ host: 'a.local', ca: 'A' });
		requestStream({ host: 'b.local', ca: 'B' });
		wss({ host: 'c.local', ca: 'C' });
	`), [explicit]);
});

test('all secure entry points use the same default trust binding when ca is omitted', () => {
	for (const [path, method] of [['tls', 'connect'], ['https/client', 'request'], ['https/stream', 'requestStream'], ['websocket/client', 'connect']]) {
		const source = `import { ${method} } from '@silicts/${path}'; ${method}({ host: 'public.example', port: 443 });`;
		assert.ok(imports(source).includes(bundled), path);
	}
	assert.ok(imports(`${tls} connect({ host: 'public.example', port: 443, ca: undefined });`).includes(bundled));
});

test('one omitted CA through a wrapper keeps both native trust choices', () => {
	assert.deepEqual(imports(`${tls}
		import { request } from '@silicts/https/client';
		connect({ host: 'a.local', port: 443, ca: 'A' });
		request({ host: 'b.local', ca: 'B' });
		request({ host: 'public.example' });
	`), [explicit, bundled]);
});

test('options mutated through an alias cannot prove a CA is present', () => {
	assert.deepEqual(imports(`${tls}
		import type { ConnectOptions } from '@silicts/tls';
		const options: ConnectOptions = { host: 'a.local', port: 443, ca: 'A' };
		const alias = options;
		alias.ca = undefined;
		connect(options);
	`), [explicit, bundled]);
});

test('indirect TLS calls prevent a direct caller from selecting trust for the entire program', () => {
	assert.deepEqual(imports(`${tls}
		const other = connect;
		connect({ host: 'a.local', port: 443, ca: 'A' });
		other({ host: 'public.example', port: 443 });
	`), [explicit, bundled]);
});
