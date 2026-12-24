// SilicTS limit for records in registers. Project license not selected.
import ts from 'typescript';
import { helperKey } from './module-owners.mjs';

const recordKey = root => 'record ' + helperKey(root);

/** Plans for local records in registers, without those that found no room. */
export class LocalRecords extends Map {
	constructor(compiler) { super(); this.refused = compiler.closedHelpers; }
	set(root, plan) { return this.refused?.has(recordKey(root)) ? this : super.set(root, plan); }
}

// How often the function reads or writes the fields. Each loop around an
// access counts as eight rounds.
function accesses(root, plan) {
	const body = ts.findAncestor(root, ts.isFunctionLike);
	let total = 0;
	for (const [access] of plan.sites) {
		let weight = 1;
		for (let at = access; at && at !== body; at = at.parent) if (ts.isIterationStatement(at, false)) weight *= 8;
		total += weight;
	}
	return total;
}

/**
 * Selects records of a function that needs too many registers. The least used
 * ones go first, until they cover the excess. Records with separate lifetimes
 * can share registers, so take at least a quarter of them each time.
 */
export function crowdedRecords(fn, excess) {
	const records = new Map();
	for (const { declaration, plan } of fn.localRecords ?? []) {
		const key = recordKey(declaration), known = records.get(key);
		if (known) known.size += plan.keys.length ?? plan.keys.size;
		else records.set(key, { key, size: plan.keys.length ?? plan.keys.size, uses: accesses(declaration, plan) });
	}
	const order = [...records.values()].sort((a, b) => a.uses - b.uses), selected = [];
	for (const { key, size } of order) {
		if (excess <= 0 && selected.length * 4 >= order.length) break;
		selected.push(key);
		// The object itself still needs one register.
		excess -= size - 1;
	}
	return selected;
}
