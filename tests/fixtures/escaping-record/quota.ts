// SilicTS escaping record limits and prompt owner release. Project license not selected.
class RecordItem {
	constructor(public value: number, public label: string) {}
}
function make(n: number) { return new RecordItem(n, 'reading'); }
function pick(a: RecordItem, b: RecordItem, first: boolean) { return first ? a : b; }
function containers() {
	const rows: RecordItem[] = [];
	for (let i = 0; i < 2000; i++) {
		if (i % 256 === 0) console.log('row', i);
		const r = make(i);
		rows.push(pick(r, r, true));
	}
}
function released() {
	let older = make(-1);
	let newer = make(0);
	for (let i = 1; i <= 2000; i++) {
		older = newer;
		newer = pick(make(i), older, true);
	}
	console.log(older.value, newer.value);
}
function lengthLimit() {
	let text = 'x';
	for (;;) text = text + text;
}
function storageLimit() {
	const rows: string[] = [];
	for (let i = 0; i < 200; i++) {
		let text = 'x';
		for (let j = 0; j < 15; j++) text = text + text;
		if (i % 32 === 0) console.log('string', i);
		rows.push(text);
	}
}
