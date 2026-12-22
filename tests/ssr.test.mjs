// SilicTS streaming HTML compiler tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSource } from '../compiler/index.mjs';
import { lowerHtmlSource } from '../compiler/ssr.mjs';
import { app, heading, main, exactSnapshotChecks } from './ssr-fixtures.mjs';

test('opt-in HTML JSX compiles through ordinary modules and async functions', () => {
	const binary = compileSource(main, { fileName: 'out/ssr-test/main.ts', files: { 'app.jsx': app, 'heading.jsx': heading }, target: 'desktop' });
	assert.ok(binary.length > 0);
});

test('concrete native-number snapshot and asynchronous isolation checks compile', () => {
	const binary = compileSource("import { renderFragment } from '@silicts/ssr';\n" + exactSnapshotChecks, { fileName: 'out/ssr-exact-test/main.ts', target: 'desktop' });
	assert.ok(binary.length > 0);
});

test('HTML lowering rejects effects and unsafe markup before execution', () => {
	for (const [body, pattern] of [
		['return <button onClick="alert(1)">x</button>', /Attribute onClick/],
		['return <iframe srcdoc="x"/>', /Attribute srcdoc/],
		['return <div dangerouslySetInnerHTML="x"/>', /Attribute dangerouslySetInnerHTML/],
		['return <script>{props.title}</script>', /script/],
		['return <div style="color:red"/>', /Attribute style/],
		['return <img srcset="javascript:x"/>', /Attribute srcset/],
		['return <img>invalid</img>', /Void element/],
		['props.value++; return <p/>', /free of mutation|expression statements/],
		['console.log("effect"); return <p/>', /data-only|pure scalar/],
		['return <ul>{props.items.map(item => <li>{item}</li>)}</ul>', /use each/],
		['return App(props)', /Recursive/],
		['return <App/>', /Recursive/],
		['return <div {...props}/>', /Spread attributes/],
	]) {
		const source = `/** @jsxImportSource @silicts/ssr */\nexport function App(props) { ${body} }`;
		assert.throws(() => lowerHtmlSource(source, 'app.jsx', () => undefined), pattern, body);
	}
	assert.throws(() => lowerHtmlSource(`/** @jsxImportSource @silicts/ssr */\nimport { gpio } from '@silicts/hardware'; export function App(){return <p/>;}`, 'app.jsx', () => undefined), /request handler/);
});

test('external scripts require a literal same-origin path, defer and an empty body', () => {
	for (const element of ['<script src="/dashboard.js" defer></script>', '<script src={"/assets/dashboard.js"} defer={true} />']) {
		const lowered = lowerHtmlSource(`/** @jsxImportSource @silicts/ssr */\nexport function App() { return ${element}; }`, 'app.jsx', () => undefined);
		assert.match(lowered, /<script src=/);
		assert.doesNotMatch(lowered, /await __silicts_html_attribute/);
	}
	for (const element of [
		'<script src="/dashboard.js"></script>', '<script src="/dashboard.js" defer={false}></script>',
		'<script src={props.script} defer></script>', '<script src="https://example.test/app.js" defer></script>',
		'<script src="//example.test/app.js" defer></script>', '<script src="/../app.js" defer></script>',
		'<script src="/a/%2e%2e/app.js" defer></script>', '<script src="/app.js?mode=x" defer></script>',
		'<script src="/app.js#x" defer></script>', '<script src="/app.js" defer onLoad="run()"></script>',
		'<script src="/app.js" defer async></script>', '<script src="/app.js" src="/other.js" defer></script>',
		'<script src="/app.js" defer>alert(1)</script>', '<script src="/app.js" defer>{props.code}</script>',
		'<script {...props}></script>', '<script src="/app.js" defer={props.ready}></script>',
	]) assert.throws(() => lowerHtmlSource(`/** @jsxImportSource @silicts/ssr */\nexport function App(props) { return ${element}; }`, 'app.jsx', () => undefined), /script/);
});

test('large static HTML is split into bounded compiler functions', () => {
	const source = `/** @jsxImportSource @silicts/ssr */\nexport function App() { return <div>${'<p>Hello</p>'.repeat(200)}</div>; }`;
	assert.ok(compileSource(`import { render } from '@silicts/ssr'; import { App } from './app'; await render(App, {}, {write: async (text:string):Promise<void> => { console.log(text.length); }});`, {
		fileName: 'out/ssr-large/main.ts', files: { 'app.jsx': source }, target: 'desktop',
	}).length > 0);
});

test('literal HTML attributes and adjacent markup are emitted as coalesced constants', () => {
	const source = `/** @jsxImportSource @silicts/ssr */
export function App() { return <main className="dashboard"><a href="/settings?a=1&amp;b=2">Home</a><input disabled checked={false} value={'<&"'}/><p data-count={-2}>{'hello'}{17}{null}{false}</p></main>; }`;
	const lowered = lowerHtmlSource(source, 'app.jsx', () => undefined);
	assert.doesNotMatch(lowered, /__silicts_html_(attribute|child)\(/);
	assert.equal((lowered.match(/await __silicts_html_writer\.write\(/g) ?? []).length, 1);
	assert.match(lowered, /&lt;&amp;&quot;/);
	assert.match(lowered, /disabled/);
	assert.doesNotMatch(lowered, / checked/);
});

test('unsafe literal URLs and invalid literal Boolean attributes fail before compilation', () => {
	for (const value of ['javascript:alert(1)', 'JaVaScRiPt:x', 'data:text/html,x', '\njavascript:x', 'java\tscript:x', '\\evil.test/x']) {
		const source = `/** @jsxImportSource @silicts/ssr */\nexport function App() { return <a href={${JSON.stringify(value)}}>x</a>; }`;
		assert.throws(() => lowerHtmlSource(source, 'app.jsx', () => undefined), /URL/);
	}
	assert.throws(() => lowerHtmlSource(`/** @jsxImportSource @silicts/ssr */\nexport function App() { return <input disabled="false"/>; }`, 'app.jsx', () => undefined), /Boolean attribute/);
	const dynamic = lowerHtmlSource(`/** @jsxImportSource @silicts/ssr */\nexport function App(props) { return <a title={props.title} href={props.url}>x</a>; }`, 'app.jsx', () => undefined);
	assert.match(dynamic, /const \w+ = __silicts_html_scalarAttribute\(__silicts_html_writer, \w+, "title", props\.title, false\)/);
	assert.match(dynamic, /__silicts_html_attribute\(__silicts_html_writer, "href", props.url/);
	assert.ok(dynamic.indexOf('scalarAttribute("title"') < dynamic.indexOf('"href", props.url'));
});

test('a numeric literal in one branch of a typed component value still compiles', () => {
	const module = markup => `/** @jsxImportSource @silicts/ssr */
export interface Props { ok: boolean; text: string | undefined; count: i32; }
const LIMIT = 12;
export function App(props: Props) { return ${markup}; }`;
	const main = `import { renderFragment } from '@silicts/ssr'; import { App } from './app'; import type { Props } from './app';
const props: Props = { ok: true, text: 'x', count: 2 };
await renderFragment(App, props, { write: async (text: string): Promise<void> => { console.log(text); } });`;
	for (const value of ["props.ok ? 1 : 'x'", 'props.ok && 5', 'props.ok ? null : 3', 'props.text || 0', "props.ok ? -1.5 : 'x'",
		"props.ok ? LIMIT : 'x'", "(props.ok && 5) || 'x'", "props.ok ? props.count : 'x'"]) {
		for (const markup of [`<p>a{${value}}b</p>`, `<input data-x={${value}} name="n"/>`]) {
			assert.match(lowerHtmlSource(module(markup), 'app.tsx', () => undefined), /const \w+ = __silicts_html_scalar(Attribute)?\(/, markup);
			assert.doesNotThrow(() => compileSource(main, { fileName: 'out/ssr-literals/main.ts', files: { 'app.tsx': module(markup) }, target: 'desktop' }), markup);
		}
	}
	// The value itself is still checked, and an object is no child.
	assert.throws(() => compileSource(main, { fileName: 'out/ssr-literals/main.ts', files: { 'app.tsx': module('<p>a{props}b</p>') }, target: 'desktop' }), /Props/);
});

test('only expressions that cannot throw join a chunk ahead of earlier output', () => {
	const lower = expression => lowerHtmlSource(`/** @jsxImportSource @silicts/ssr */\nexport function App(props) { return <p>before {${expression}} after</p>; }`, 'app.jsx', () => undefined);
	for (const expression of ['props.name', 'props.a.b + 1', '`${props.a}: ${props.b}`', "props.on ? 'on' : props.count", 'props.a ?? 0', 'String(props.n)', '-props.n', '!props.on && props.name']) {
		const lowered = lower(expression);
		assert.match(lowered, /__silicts_html_scalar\(/, expression);
		assert.doesNotMatch(lowered, /__silicts_html_child\(/, expression);
	}
	for (const expression of ['props.items[0]', 'props.a / props.b', 'props.a % 3', 'props.name.trim()', 'Math.round(props.n)', 'props.name!', 'App2(props)', '<b>x</b>', 'props.on ? <b>x</b> : null', 'String(props.items[1])']) {
		const lowered = lowerHtmlSource(`/** @jsxImportSource @silicts/ssr */\nfunction App2(props: { name: string }) { return <i>{props.name}</i>; }\nexport function App(props) { return <p>before {${expression}} after</p>; }`, 'app.tsx', () => undefined);
		const app = lowered.slice(lowered.indexOf('function App('));
		assert.doesNotMatch(app.replace(/<b>.*/s, ''), /__silicts_html_scalar\(/, expression);
		// The static prefix is handed over before the expression runs.
		assert.ok(app.indexOf('tryWrite("<p>before ")') < app.indexOf('__silicts_html_child('), expression);
	}
});
