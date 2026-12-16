// SilicTS mixed record identity and mutation. Project license not selected.
class Reading {
	constructor(public value: number, public label: string) {}
	get scaled(): number {
		console.log('get scaled ' + this.label);
		return this.value * 2;
	}
	describe(): string { return this.label + '=' + this.value; }
	bump(by: number): number { this.value += by; return this.value; }
}
class Calibrated extends Reading {
	constructor(value: number, label: string, public offset: number) { super(value, label); }
	override describe(): string { return super.describe() + '+' + this.offset; }
	override bump(by: number): number { return super.bump(by + this.offset); }
}

function make(value: number, label: string, calibrated: boolean): Reading {
	return calibrated ? new Calibrated(value, label, 1) : new Reading(value, label);
}
function pick(left: Reading, right: Reading, first: boolean): Reading {
	return first ? left : right;
}
function risky(target: Reading, limit: number): Reading {
	try {
		target.bump(3);
		if (target.value > limit) throw new Error('over ' + target.label);
		return target;
	} finally {
		console.log('finally ' + target.describe());
	}
}
function run(round: number): string {
	let input = make(round, 'a' + round, (round & 1) === 1);
	const alias = input;
	const other = make(round + 10, 'b' + round, false);
	input = pick(input, other, round < 2);
	const label = input.label;
	let caught = 'none';
	try {
		risky(alias, round + 3);
	} catch (error) {
		caught = error instanceof Error ? error.message : 'other';
		alias.bump(1);
	}
	return label + ' ' + alias.describe() + ' ' + alias.scaled + ' ' + (alias === input) + ' ' + caught;
}
function mutation(): string {
	const record = make(5, 'm', false);
	const view = pick(record, make(0, 'z', false), true);
	const before = view.value;
	record.value = 42;
	return before + ' ' + view.value;
}
function visit(target: Reading, callback: (r: Reading) => void): number {
	const before = target.value;
	callback(target);
	return before * 100 + target.value;
}
function reentrant(): number {
	const record = make(2, 'r', true);
	return visit(record, r => { r.bump(5); });
}
for (let round = 0; round < 4; round++) console.log(run(round));
console.log(mutation());
console.log(reentrant());
