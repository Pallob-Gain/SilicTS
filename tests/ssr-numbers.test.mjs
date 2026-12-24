// SilicTS numeric children and attributes of typed HTML components. Project license not selected.
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

// For each type: a value and the texts of v, v + 1, v * 2 and v / 2.
const kinds = {
	int: ['7', '7', '8', '14', '3'], u8: ['250', '250', '251', '500', '125'], i64: ['9007199254740993', '9007199254740993', '9007199254740994', '18014398509481986', '4503599627370496'],
	u64: ['18446744073709551614', '18446744073709551614', '18446744073709551615', '18446744073709551612', '9223372036854775807'],
	f32: ['2.5', '2.5', '3.5', '5', '1.25'], f64: ['0.1', '0.1', '1.1', '0.2', '0.05'],
};
const children = ([, v, next, twice, half]) => [
	['{props.v}', v], ['{props.v + 1}', next], ['{props.v * 2}', twice], ['{props.v / 2}', half], ['{-props.v + props.v * 2}', v],
	['{props.on ? props.v * 2 : null}', twice], ['{props.on && props.v + 1}', next], ['{props.none ?? props.v / 2}', half], ['{props.on ? props.v : 0}', v],
	['{`${props.v * 2}`}', twice], ['{String(props.v + 1)}', next], ["{'n' + props.v}", 'n' + v], ['{props.l[0]! + 1}', next], ['{props.l.length * 2}', '4'], ['{halve(props.v)}', half], ["{props.v && 'yes'}", 'yes'], ["{(props.v - props.v) && 'yes'}", '0'], ['{(props.v - props.v) && <b>1</b>}', '0'],
	['{each(props.l, (x, i) => i * 2)}', '02'], ['{each(props.l, x => <b>{x * 2}</b>)}', `<b>${twice}</b><b>2</b>`],
	['<Item v={props.v} />', `<i>${v}</i>`], ['<Box>{props.v * 2}</Box>', `<em>${twice}</em>`], ['<a title={props.v * 2}></a>', `<a title="${twice}"></a>`],
];
test('a numeric child or attribute of every kind has the text of its value', t => {
	const pages = {}, names = Object.keys(kinds), expected = [];
	for (const kind of names) {
		const parts = children(kinds[kind]);
		pages[`${kind}.tsx`] = `/** @jsxImportSource @silicts/ssr */
import { each } from '@silicts/ssr';
import type { Template } from '@silicts/ssr';
export interface Props { v: ${kind}; on: boolean; none?: ${kind}; l: ${kind}[] }
function halve(x: ${kind}) { return x / 2; }
function Item(p: { v: ${kind} }) { return <i>{p.v}</i>; }
function Box(p: { children: Template }) { return <em>{p.children}</em>; }
export function Page(props: Props) { return <>${parts.map(([source]) => `<s>${source}</s>`).join('')}</>; }`;
		expected.push(...parts.map(([source, text]) => `${kind} ${source} ${text}`));
	}
	return compareTyped(t, {
		files: pages,
		source: `import { renderFragment } from '@silicts/ssr';
${names.map(kind => `import { Page as Page_${kind} } from './${kind}';`).join('\n')}
const sources: string[] = ${JSON.stringify(children(kinds.int).map(([source]) => source))};
class Text { text = ''; async write(chunk: string): Promise<void> { this.text += chunk; } }
function show(kind: string, text: string): void { text.split('</s>').slice(0, -1).forEach((part, i) => console.log(kind + ' ' + sources[i]! + ' ' + part.slice(3))); }
async function main(): Promise<void> {
${names.map(kind => `	{ const to = new Text(); await renderFragment(Page_${kind}, { v: ${kinds[kind][0]}, on: true, l: [${kinds[kind][0]}, 1] }, to); show('${kind}', to.text); }`).join('\n')}
}
main().catch((error: Error) => console.log(error.message));`,
	}, expected, () => {});
});
