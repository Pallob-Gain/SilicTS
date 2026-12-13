// SilicTS mixed record and borrowed-reference device probe. Project license not selected.
class Readout {
	constructor(public id: number, public offset: number, public scale: number,
		public floor: number, public ceiling: number, public name: string,
		public unit: string, public history: number[]) {}
}
const data = new Readout(1, 2, 3, 0, 100, 'probe', 'C', [8]);
const alias = data;
function change() {
	alias.id++;
	alias.history[0]++;
	alias.unit = 'F';
}
function pick(first: boolean, second: boolean, left: number[], right: number[]) {
	let result = left;
	if (first) result = right;
	if (second) result = left;
	return result;
}
function relay(left: number[], right: number[]) {
	return pick(true, false, right, left);
}
const old = data.history;
change();
const same = relay(old, [42]);
same[0]++;
if (same !== data.history || same[0] !== 10 || data.id !== 2 ||
	data.offset * data.scale !== 6 || data.name !== 'probe' || data.unit !== 'F')
	throw new Error('Owner or payload mismatch');
console.log('RECORDS_OK', data.id, data.unit, same[0]);
