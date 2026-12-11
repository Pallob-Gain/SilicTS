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
type NestedSnapshot = number | NestedSnapshot[];
interface MarkerSnapshot { marker: number; }
async function checkSnapshot<T>(data: T, failure: string, check: (copy: T) => void): Promise<void> {
	let accepted = false;
	try {
		await renderFragment((copy: T) => {
			check(copy);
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
	await checkSnapshot(values, '', (copy: number[]): void => {
		if (copy === values || copy.length !== values.length) throw new Error('Snapshot array mismatch');
		for (let index = 0; index < values.length; index++) {
			if (copy[index] !== values[index]) throw new Error('Snapshot array contents mismatch');
		}
	});
	values.push(255); await checkSnapshot(values, 'value limit', (copy: number[]): void => {});
	let nested: NestedSnapshot = 0;
	for (let index = 0; index < 8; index++) nested = [nested];
	await checkSnapshot(nested, '', (copy: NestedSnapshot): void => {
		let depth = 0;
		while (typeof copy !== 'number') {
			if (copy.length !== 1) throw new Error('Snapshot nested array mismatch');
			copy = copy[0]; depth++;
		}
		if (depth !== 8 || copy !== 0) throw new Error('Snapshot depth mismatch');
	});
	await checkSnapshot<NestedSnapshot>([nested], 'nesting limit', (copy: NestedSnapshot): void => {});
	const record: Record<string, string | undefined> = Object.create(null);
	record.text = ${JSON.stringify('😀漢字 " quote, \\" slash quote, \\\\" quote, [,],{,},:, comma\n')};
	record.__proto__ = 'ordinary data';
	await checkSnapshot(record, '', (copy: Record<string, string | undefined>): void => {
		if (copy === record || copy.text !== record.text) throw new Error('Snapshot Unicode/escape mismatch');
		if (copy.__proto__ !== 'ordinary data') throw new Error('Snapshot prototype-named data mismatch');
		copy.text = 'changed copy';
		if (copy.text === record.text) throw new Error('Snapshot record alias leak');
	});
	const many: MarkerSnapshot[] = [];
	for (let index = 0; index < 300; index++) many.push({ marker: index });
	await checkSnapshot(many, 'value limit', (copy: MarkerSnapshot[]): void => {});
}
await checkSnapshots();
`;

export const exactSnapshotChecks = `
interface ExactSnapshotNested { value: u64; }
interface ExactSnapshot {
 unsigned: u64; signed: i64; fraction: f32; byte: u8;
 nested: ExactSnapshotNested; samples: u16[];
}
async function checkExactSnapshot(): Promise<void> {
 const data: ExactSnapshot = {
  unsigned: u64('18446744073709551615'), signed: i64('-9223372036854775808'),
  fraction: f32(1.1), byte: u8(255),
  nested: { value: u64('9007199254740993') }, samples: [u16(7), u16(65535)],
 };
 let writes = 0;
 await renderFragment((copy: ExactSnapshot) => async (writer: import('@silicts/ssr').Writer): Promise<void> => {
  if (copy === data || copy.nested === data.nested || copy.samples === data.samples) throw new Error('Exact snapshot alias leak');
  await writer.write('pause');
  if (copy.unsigned !== u64('18446744073709551615') || copy.signed !== i64('-9223372036854775808')) throw new Error('Snapshot integer width mismatch');
  if (copy.fraction !== f32(1.1) || copy.byte !== u8(255)) throw new Error('Snapshot native scalar mismatch');
  if (copy.nested.value !== u64('9007199254740993') || copy.samples[0] !== u16(7) || copy.samples[1] !== u16(65535)) throw new Error('Snapshot nested isolation mismatch');
 }, data, { write: async (text: string): Promise<void> => {
  writes++;
  data.unsigned = u64(0); data.signed = i64(0); data.fraction = f32(0); data.byte = u8(0);
  data.nested.value = u64(0); data.samples[0] = u16(0); data.samples[1] = u16(0);
  await Promise.resolve();
 } });
 if (writes !== 1 || data.unsigned !== u64(0)) throw new Error('Snapshot asynchronous mutation was not exercised');
}
await checkExactSnapshot();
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
${exactSnapshotChecks}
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
