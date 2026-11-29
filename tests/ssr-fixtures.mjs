// SilicTS request-time HTML conformance. Project license not selected.
export const app = `/** @jsxImportSource @silicts/ssr */
import { each } from '@silicts/ssr';
import { Heading } from './heading';
/** @param {{title:string, active:boolean, items:string[], url:string}} props */
export function App(props) {
	return <html><head><title>{props.title}</title><link rel="stylesheet" href="/app.css" /><script src="/app.js" defer></script></head><body><Heading title={props.title}/><pre> first\n  second &amp; &lt; </pre><input disabled={props.active} value={props.title}/><a href={props.url}>Link</a>{props.active ? <b>On</b> : <i>Off</i>}<ul>{each(props.items, (item, index) => <li data-index={index}>{item}</li>)}</ul>{null}{false}{0}</body></html>;
}`;
export const heading = `/** @jsxImportSource @silicts/ssr */
/** @param {{title:string}} props */
export function Heading(props) { return <><h1 className="title">{props.title}</h1><hr /></>; }`;
export const props = { title: '<Lamp & "shade">', active: true, items: ['A&B', '<C>'], url: '/settings?x=1&y=2' };
export const expected = '<!doctype html><html><head><title>&lt;Lamp &amp; "shade"&gt;</title><link rel="stylesheet" href="/app.css"><script src="/app.js" defer></script></head><body><h1 class="title">&lt;Lamp &amp; "shade"&gt;</h1><hr><pre> first\n  second &amp; &lt; </pre><input disabled value="&lt;Lamp &amp; &quot;shade&quot;&gt;"><a href="/settings?x=1&amp;y=2">Link</a><b>On</b><ul><li data-index="0">A&amp;B</li><li data-index="1">&lt;C&gt;</li></ul>0</body></html>';
export const snapshotChecks = `
async function checkSnapshot(data: any, failure: string): Promise<void> {
	let accepted = false;
	try {
		await renderFragment((copy: any) => {
			if (Array.isArray(copy)) {
				if (copy.length !== data.length) throw new Error('Snapshot array mismatch');
			} else if (copy !== null && typeof copy === 'object') {
				if (Object.getPrototypeOf(copy) !== null) throw new Error('Snapshot prototype mismatch');
				if (copy.text !== data.text) throw new Error('Snapshot Unicode/escape mismatch');
			}
			return async (): Promise<void> => {};
		}, data, { write: async (text: string): Promise<void> => {} });
		accepted = true;
	} catch (error) {
		if (failure === '' || !(error instanceof Error) || !error.message.includes(failure)) throw error;
	}
	if (accepted !== (failure === '')) throw new Error('Snapshot limit mismatch');
}
async function checkSnapshots(): Promise<void> {
	const values: number[] = [];
	for (let index = 0; index < 255; index++) values.push(index);
	await checkSnapshot(values, '');
	values.push(255); await checkSnapshot(values, 'value limit');
	let nested: any = 0;
	for (let index = 0; index < 8; index++) nested = [nested];
	await checkSnapshot(nested, ''); await checkSnapshot([nested], 'nesting limit');
	const record = Object.create(null);
	record.text = ${JSON.stringify('😀漢字 " quote, \\" slash quote, \\\\" quote, [,],{,},:, comma\n')};
	record.__proto__ = 'ordinary data';
	await checkSnapshot(record, '');
	const many: object[] = [];
	for (let index = 0; index < 300; index++) many.push({});
	await checkSnapshot(many, 'value limit');
}
await checkSnapshots();
`;
const unicodeCases = ['short text 😀', 'a'.repeat(191) + '😀<&>"\'', '😀<&>"\''.repeat(100), 'x'.repeat(255) + '😀z'.repeat(20)];
const escapedText = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export const escapeChecks = `
async function checkEscape(text: string, expectedText: string, expectedAttribute: string): Promise<void> {
	const chunks: string[] = [];
	const writer = { write: async (chunk: string): Promise<void> => {
		if (chunk.length > 256) throw new Error('Oversized SSR chunk');
		chunks.push(chunk);
	} };
	await child(writer, text);
	if (chunks.join('') !== expectedText) throw new Error('Dynamic Unicode text escaping mismatch');
	chunks.length = 0;
	await attribute(writer, 'title', text, false, false);
	if (chunks.join('') !== expectedAttribute) throw new Error('Dynamic Unicode attribute escaping mismatch');
}
${unicodeCases.map(text => `await checkEscape(${JSON.stringify(text)}, ${JSON.stringify(escapedText(text))}, ${JSON.stringify(' title="' + escapedText(text).replaceAll('"', '&quot;').replaceAll("'", '&#39;') + '"')});`).join('\n')}
`;
export const main = `import { render, renderFragment, child, attribute } from '@silicts/ssr';
import { App } from './app';
const chunks: string[] = [];
const writer = { write: async (text: string): Promise<void> => { chunks.push(text); } };
await render(App, ${JSON.stringify(props)}, writer);
console.log(chunks.join(''));
${snapshotChecks}
${escapeChecks}
`;

export const fastWriterChecks = `
async function checkFastWriter(): Promise<void> {
	const output: string[] = [];
	let attempts = 0, fallback = 0, active = false;
	const writer = {
		tryWrite(text: string): boolean {
			if (active) throw new Error('SSR advanced while fallback write was pending');
			if (text.length > 256) throw new Error('Oversized fast SSR chunk');
			attempts++;
			if (attempts % 3 === 1) return false;
			output.push(text); return true;
		},
		write: async (text: string): Promise<void> => {
			if (active) throw new Error('Overlapping SSR fallback writes');
			active = true; fallback++;
			await Promise.resolve();
			output.push(text); active = false;
		}
	};
	await render(App, ${JSON.stringify(props)}, writer);
	if (output.join('') !== ${JSON.stringify(expected)}) throw new Error('Fast SSR output differs');
	if (attempts === 0 || fallback < 2) throw new Error('SSR fast/fallback paths were not exercised');
	output.length = 0;
	await child(writer, ${JSON.stringify(unicodeCases[2])});
	if (output.join('') !== ${JSON.stringify(escapedText(unicodeCases[2]))}) throw new Error('Fast escaped Unicode mismatch');
	let rejected = false;
	try { await attribute(writer, 'href', 'javascript:alert(1)', false, true); }
	catch (error) { rejected = true; }
	if (!rejected) throw new Error('Fast writer bypassed URL validation');
}
await checkFastWriter();
`;
