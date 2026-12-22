// SilicTS Node oracle for the source SDK and HTML lowering. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { lowerHtmlSource } from '../compiler/ssr.mjs';
import { app, heading, expected, props } from './ssr-fixtures.mjs';

async function oracle(component = app) {
	const directory = await mkdtemp(join(tmpdir(), 'silicts-ssr-'));
	const sources = {
		'ssr.mjs': "export { snapshotCopyCalls } from './native.mjs';\n" + (await readFile(new URL('../sdk/ssr/index.ts', import.meta.url), 'utf8')).replace("'./native'", "'./native.mjs'").replace('@silicts/system', './system.mjs'),
		'native.mjs': await readFile(new URL('./ssr-snapshot-reference.ts', import.meta.url), 'utf8'),
		'system.mjs': "import { performance } from 'node:perf_hooks'; export const timer = { getMicroseconds: () => performance.now() * 1000 };",
		'app.mjs': lowerHtmlSource(component, 'app.jsx', name => name.endsWith('heading.jsx') ? heading : undefined).replaceAll('@silicts/ssr', './ssr.mjs').replace("'./heading'", "'./heading.mjs'"),
		'heading.mjs': lowerHtmlSource(heading, 'heading.jsx', () => undefined).replaceAll('@silicts/ssr', './ssr.mjs'),
	};
	for (const [name, source] of Object.entries(sources)) await writeFile(join(directory, name), ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText);
	return { ...(await import(pathToFileURL(join(directory, 'ssr.mjs')).href)), ...(await import(pathToFileURL(join(directory, 'app.mjs')).href)) };
}

test('SSR Node oracle preserves escaping, fragments, components, lists, and exact pre whitespace', async () => {
	const { render, App } = await oracle(), chunks = [];
	await render(App, props, { write: async text => { chunks.push(text); } });
	assert.equal(chunks.join(''), expected);
	assert.ok(chunks.every(text => Buffer.byteLength(text) <= 1024));
});

test('SSR fast writers preserve receiver, ordering, backpressure and rejection', async () => {
	const { render, App } = await oracle(), chunks = [];
	let active = false, attempts = 0, fallback = 0;
	const writer = {
		marker: true,
		tryWrite(text) {
			assert.equal(this.marker, true);
			assert.equal(active, false, 'buffer writes must wait for the pending transport');
			assert.ok(text.length <= 256);
			if (++attempts % 3 === 1) return false;
			chunks.push(text); return true;
		},
		async write(text) {
			assert.equal(active, false);
			active = true; fallback++;
			await new Promise(resolve => setImmediate(resolve));
			chunks.push(text); active = false;
		},
	};
	await render(App, props, writer);
	assert.equal(chunks.join(''), expected);
	assert.ok(attempts > 0 && fallback > 1);
	await assert.rejects(render(App, props, {write: async () => {}, tryWrite: () => { throw new Error('buffer failed'); }}), /buffer failed/);
	await assert.rejects(render(App, props, {tryWrite: () => false, write: async () => { throw new Error('transport failed'); }}), /transport failed/);
	await assert.rejects(render(App, {...props, url:'javascript:bad'}, {write: async () => {}, tryWrite: () => true}), /SSR URL/);
});

test('SSR snapshot preflight preserves value/depth/UTF-8 limits before destination copying', async () => {
	const { renderFragment, snapshotCopyCalls } = await oracle();
	let received;
	const component = props => { received = props; return async () => {}; };
	const sink = { write: async () => {} };
	const accept = async data => { await renderFragment(component, data, sink); return received; };
	const reject = async (data, pattern) => {
		const calls = snapshotCopyCalls();
		await assert.rejects(renderFragment(component, data, sink), pattern);
		assert.equal(snapshotCopyCalls(), calls, 'request limits must reject before snapshot allocation');
	};
	for (const scalar of [null, true, false, 0, -2.5, 1e30, '😀漢字']) assert.deepEqual(await accept(scalar), scalar);
	assert.deepEqual(await accept(Array(255).fill(0)), Array(255).fill(0)); // Root also counts.
	await reject(Array(256).fill(0), /value limit/);
	await reject(Array(200).fill(1e100), /length limit/);
	assert.deepEqual(await accept(Object.fromEntries(Array.from({ length: 255 }, (_, i) => ['key' + i, i]))), Object.fromEntries(Array.from({ length: 255 }, (_, i) => ['key' + i, i])));
	await reject(Object.fromEntries(Array.from({ length: 256 }, (_, i) => ['key' + i, i])), /value limit/);
	// More containers than the VM supports: destination allocation must not begin.
	await reject(Array.from({ length: 1100 }, () => ({})), /value limit/);
	let nested = 0;
	for (let i = 0; i < 8; i++) nested = [nested];
	assert.deepEqual(await accept(nested), nested);
	await reject([nested], /nesting limit/);
	let empty = {};
	for (let i = 0; i < 8; i++) empty = { value: empty };
	assert.deepEqual(await accept(empty), empty);
	await reject({ value: empty }, /nesting limit/);
	const text = '😀'.repeat(4095) + 'ab'; // Quoted JSON is exactly 16,384 UTF-8 bytes.
	assert.equal(Buffer.byteLength(JSON.stringify(text)), 16384);
	assert.equal(await accept(text), text);
	await reject(text + 'c', /length limit/);
	const tricky = JSON.parse('{"__proto__":{"polluted":true},"constructor":"data"}');
	tricky.text = 'escaped " quote, \\" quote, \\\\" quote, [,],{,},:, comma, 😀漢字\n';
	assert.deepEqual(await accept(tricky), tricky);
	assert.equal(Object.hasOwn(received, '__proto__'), true);
	assert.equal({}.polluted, undefined);
});

test('SSR snapshots request props and obeys writer backpressure without a page tree', async () => {
	const { render, App } = await oracle(), data = structuredClone(props), chunks = [];
	let release, entered = false;
	const pending = render(App, data, { write: async text => {
		chunks.push(text);
		if (!entered) { entered = true; await new Promise(resolve => { release = resolve; }); }
	} });
	await Promise.resolve();
	assert.deepEqual(chunks, ['<!doctype html>']);
	data.title = 'changed while blocked'; data.items[0] = 'changed';
	release(); await pending;
	assert.equal(chunks.join(''), expected);
});

test('SSR URL validation rejects executable schemes and disguised controls', async () => {
	const { render, App } = await oracle();
	for (const url of ['javascript:alert(1)', 'JaVaScRiPt:x', 'data:text/html,x', 'vbscript:x', '\njavascript:x', 'java\tscript:x', '\\evil.test/x']) {
		await assert.rejects(render(App, { ...props, url }, { write: async () => {} }), /SSR URL/);
	}
	for (const url of ['/local', '../local?q=x:y', 'https://host/x', 'http://host/x', '#a:b']) await render(App, { ...props, url }, { write: async () => {} });
});

test('external deferred scripts remain static markup and dynamic Unicode streams intact', async () => {
	const { renderFragment, App } = await oracle(`/** @jsxImportSource @silicts/ssr */\nexport function App(props) { return <><script src="/dashboard.js" defer></script><p title={props.text}>{props.text}</p></>; }`);
	for (const text of ['short text 😀', 'a'.repeat(191) + '😀<&>\"\'', '😀<&>\"\''.repeat(300), 'x'.repeat(255) + '😀z'.repeat(200)]) {
		const chunks = [], escape = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
		await renderFragment(App, { text }, { write: async value => { chunks.push(value); } });
		assert.equal(chunks.join(''), '<script src="/dashboard.js" defer></script><p title="' + escape(text).replaceAll('"', '&quot;').replaceAll("'", '&#39;') + '">' + escape(text) + '</p>');
		assert.ok(chunks.every(value => value.length <= 256 && Buffer.byteLength(value) <= 1024));
		assert.ok(chunks.every(value => !/[\ud800-\udbff]$/.test(value) && !/^[\udc00-\udfff]/.test(value)));
	}
});

test('SSR lazy lists reject excessive work and keep output chunks bounded', async () => {
	const { each, renderFragment } = await oracle();
	assert.throws(() => each(Array.from({ length: 129 }, () => ''), text => text), /128/);
	let bytes = 0, max = 0;
	await renderFragment(() => each(Array.from({ length: 128 }, () => '😀<&'.repeat(400)), item => item), {}, {
		write: async text => { bytes += Buffer.byteLength(text); max = Math.max(max, Buffer.byteLength(text)); },
	});
	assert.ok(bytes > 65536);
	assert.ok(max <= 1024);
});

test('coalesced literal markup preserves attribute escaping and HTML scalar semantics', async () => {
	const value = '"\'&<>';
	const source = `/** @jsxImportSource @silicts/ssr */
export function App() { return <section className="a&amp;&quot;&apos;&lt;&gt;" data-count={-2} aria-hidden={false}><input disabled checked={false} required={true} value={${JSON.stringify(value)}}/><label htmlFor="field">{'<ok>'}{17}{true}{null}</label><a href="https://example.test/x?q=1&amp;n=2">go</a></section>; }`;
	const { App, renderFragment } = await oracle(source), chunks = [];
	await renderFragment(App, {}, {write: async chunk => { chunks.push(chunk); }});
	assert.equal(chunks.join(''), '<section class="a&amp;&quot;&#39;&lt;&gt;" data-count="-2" aria-hidden="false"><input disabled required value="&quot;&#39;&amp;&lt;&gt;"><label for="field">&lt;ok&gt;17</label><a href="https://example.test/x?q=1&amp;n=2">go</a></section>');
	assert.ok(chunks.length <= 2, 'literal attributes should not produce separate writer calls');
});

test('a static page larger than 64 KiB streams bounded constants with Unicode and backpressure', async () => {
	const markup = '😀&amp;'.repeat(10000);
	const { App, renderFragment } = await oracle(`/** @jsxImportSource @silicts/ssr */\nexport function App() { return <main>${markup}</main>; }`);
	const chunks = []; let release;
	const pending = renderFragment(App, {}, {write: async chunk => {
		chunks.push(chunk);
		if (chunks.length === 1) await new Promise(resolve => { release = resolve; });
	}});
	await Promise.resolve();
	assert.equal(chunks.length, 1);
	release(); await pending;
	assert.equal(chunks.join(''), '<main>' + markup + '</main>');
	assert.ok(Buffer.byteLength(chunks.join('')) > 65536);
	assert.ok(chunks.every(chunk => chunk.length <= 256 && Buffer.byteLength(chunk) <= 1024));
	assert.ok(chunks.every(chunk => !/[\ud800-\udbff]$/.test(chunk) && !/^[\udc00-\udfff]/.test(chunk)));
});

test('SSR snapshot v2 preserves scalar values, optional data, descriptors and isolation', async () => {
	const { renderFragment } = await oracle();
	let received;
	const component = props => { received = props; return async () => {}; };
	const accept = async value => { await renderFragment(component, value, { write: async () => {} }); return received; };
	for (const scalar of [undefined, NaN, Infinity, -Infinity, -0]) assert.ok(Object.is(await accept(scalar), scalar));
	const record = Object.create(null);
	Object.defineProperty(record, 'hidden', {value: {n: -0}, enumerable: false, writable: false});
	record.optional = undefined;
	record.values = [NaN, undefined, , Infinity];
	const copied = await accept(record);
	assert.equal(Object.getPrototypeOf(copied), null);
	assert.ok(Object.hasOwn(copied, 'optional'));
	assert.equal(copied.optional, undefined);
	assert.ok(Object.is(copied.hidden.n, -0));
	assert.equal(Object.getOwnPropertyDescriptor(copied, 'hidden').enumerable, false);
	assert.equal(Object.getOwnPropertyDescriptor(copied, 'hidden').writable, false);
	assert.equal(2 in copied.values, false);
	assert.equal(1 in copied.values, true);
	assert.ok(Number.isNaN(copied.values[0]));
	record.hidden.n = 3;
	assert.ok(Object.is(copied.hidden.n, -0));
});

test('SSR snapshot v2 rejects unsupported props without invoking getters or toJSON', async () => {
	const { renderFragment } = await oracle();
	const component = () => async () => {};
	let calls = 0;
	class Props { value = 1; }
	const array = [1]; array.extra = 'unsupported';
	for (const value of [
		new Props(), new Date(), new Uint8Array(1), new (class extends Array {})(1), Object.freeze([1]), 1n, Symbol('s'),
		{ callback: () => {} }, { get value() { calls++; return 1; } },
		{ toJSON() { calls++; return {}; } }, { [Symbol('key')]: 1 }, array,
		Object.create({ inherited: 1 }),
	]) await assert.rejects(renderFragment(component, value, {write: async () => {}}), /SSR props/);
	assert.equal(calls, 0);
});

test('joined chunks keep every byte across the size limit and split no character', async () => {
	const component = `/** @jsxImportSource @silicts/ssr */
export function App(props) { return <main id={props.id} data-n={props.n} hidden={props.off} disabled={props.on}>{props.text}-static text-{props.n}{props.none}{props.on}<b title={props.text}>{props.more}</b>{props.text}{'tail'}</main>; }`;
	const { App, renderFragment } = await oracle(component);
	const escape = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
	const quoted = value => escape(value).replaceAll('"', '&quot;').replaceAll("'", '&#39;');
	const samples = ['', 'x', 'a&b', '"q"', "it's", '\u{1f600}<', 'é'.repeat(90)];
	for (let length = 180; length <= 262; length += 3) samples.push('y'.repeat(length), 'z'.repeat(length) + '\u{1f600}', '\u{1f600}'.repeat(length >> 1));
	for (const text of samples) for (const more of ['m', '>', 'w'.repeat(200)]) {
		const chunks = [], data = { id: 'main', n: -7.5, off: false, on: true, text, more, none: null };
		await renderFragment(App, data, { write: async value => { chunks.push(value); } });
		const n = String(data.n);
		assert.equal(chunks.join(''), `<main id="main" data-n="${n}" disabled>${escape(text)}-static text-${n}<b title="${quoted(text)}">${escape(more)}</b>${escape(text)}tail</main>`);
		assert.ok(chunks.every(value => value.length > 0 && value.length <= 256 && Buffer.byteLength(value) <= 1024));
		assert.ok(chunks.every(value => !/[\ud800-\udbff]$/.test(value) && !/^[\udc00-\udfff]/.test(value)));
	}
	// Eleven dynamic values need two functions, and each hands over one chunk.
	const chunks = [];
	await renderFragment(App, { id: 'a', n: 1, off: false, on: false, text: 'short', more: 'text', none: undefined }, { write: async value => { chunks.push(value); } });
	assert.equal(chunks.length, 2);
});

test('joined chunks precede a failing value and stop at a failed or pending writer', async () => {
	const component = `/** @jsxImportSource @silicts/ssr */
export function App(props) { return <main><p title={props.name}>Hello {props.name}</p><a href={props.url}>{props.name}</a><i>{props.items[0].toUpperCase()}</i>{props.name}</main>; }`;
	const { App, renderFragment } = await oracle(component);
	const start = '<main><p title="Ann">Hello Ann</p><a', name = 'Ann';
	for (const tryWrite of [undefined, () => false, function (text) { this.chunks.push(text); return true; }]) {
		const writer = { chunks: [], tryWrite, async write(text) { this.chunks.push(text); } };
		await assert.rejects(renderFragment(App, { name, url: 'javascript:bad', items: ['x'] }, writer), /SSR URL/);
		assert.equal(writer.chunks.join(''), start);
		writer.chunks.length = 0;
		await assert.rejects(renderFragment(App, { name, url: '/ok', items: [] }, writer));
		assert.equal(writer.chunks.join(''), start + ' href="/ok">Ann</a><i>');
	}
	let release;
	const chunks = [];
	const pending = renderFragment(App, { name, url: '/ok', items: ['x'] }, { write: async text => {
		chunks.push(text);
		if (chunks.length === 1) await new Promise(resolve => { release = resolve; });
	} });
	for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(chunks, [start], 'a slow transport stops rendering');
	release();
	await pending;
	assert.equal(chunks.join(''), start + ' href="/ok">Ann</a><i>X</i>Ann</main>');
	let calls = 0;
	await assert.rejects(renderFragment(App, { name, url: '/ok', items: ['x'] }, { write: async () => { calls++; throw new Error('closed'); } }), /closed/);
	assert.equal(calls, 1);
});
