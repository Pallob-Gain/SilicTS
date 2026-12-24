// SilicTS limit for records in registers. Project license not selected.
import ts from 'typescript';
import { helperKey } from './module-owners.mjs';

const recordKey = root => 'record ' + helperKey(root);

/** Whether a record stays on the heap because its function found no room for it. */
export const refusedRecord = (compiler, root) => !!compiler.closedHelpers?.has(recordKey(root));

/** Plans for local records in registers, without those that found no room. */
export class LocalRecords extends Map {
	constructor(compiler) { super(); this.compiler = compiler; }
	set(root, plan) { return refusedRecord(this.compiler, root) ? this : super.set(root, plan); }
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

// Records of one shape can use the same argument window for their construction.
function shapeOf(root, { keys }) {
	let node = root.initializer;
	while (node && ts.isParenthesizedExpression(node)) node = node.expression;
	if (node && ts.isNewExpression(node) && ts.isIdentifier(node.expression)) return 'new ' + node.expression.text;
	return [...keys instanceof Map ? keys.keys() : keys].join();
}

/** The records that a function keeps in registers. */
export function recordsInRegisters(fn) {
	const records = new Map();
	for (const { declaration, plan } of fn.localRecords ?? []) {
		const key = recordKey(declaration), known = records.get(key), size = plan.keys.length ?? plan.keys.size;
		if (known) known.size += size;
		else records.set(key, { key, size, uses: accesses(declaration, plan), shape: shapeOf(declaration, plan) });
	}
	return [...records.values()];
}

// Each attempt compiles the whole program again. After TRIALS attempts for one
// function, only giving up everything is left. That can show further records,
// so it may run again until LIMIT.
const TRIALS = 8, LIMIT = 10;

/**
 * Finds what a program must give up so that every function fits its registers.
 * `retry` takes the error of an attempt. It selects helpers that receive a
 * closure and records that stay on the heap for the next attempt. A choice
 * remains only if the function then needs fewer registers, because the
 * construction of a record on the heap also needs some. The last attempt
 * gives up everything. That is the ordinary form of the function.
 */
export class Crowding {
	refused = new Set();
	#functions = new Map();

	/** Whether to compile again. Otherwise `error` is that of the best attempt. */
	retry(error) {
		const { crowded } = error, states = this.#functions;
		// An error of another kind can only come from the choices on trial.
		if (!crowded && ![...states.values()].some(state => state.trial.length)) return false;
		const reports = new Map(crowded?.map(report => [report.key, report]));
		for (const [key, state] of states) {
			const report = reports.get(key), excess = crowded ? report?.excess ?? 0 : Infinity;
			if (excess < state.excess || !state.trial.length) {
				state.kept.push(...state.trial);
				Object.assign(state, { excess, error: report?.error });
			}
			state.trial = [];
		}
		for (const { key, excess, error, helpers, records } of reports.values()) {
			if (!states.has(key)) states.set(key, { excess, error, kept: [], trial: [], tried: new Set(), trials: 0, offers: new Map() });
			const { offers } = states.get(key);
			for (const helper of helpers) offers.set(helper, { key: helper });
			for (const record of records) offers.set(record.key, record);
		}
		for (const state of states.values()) if (state.excess > 0 && !this.#select(state)) {
			this.error = state.error;
			return false;
		}
		this.refused = new Set([...states.values()].flatMap(({ kept, trial }) => [...kept, ...trial]));
		return true;
	}

	#select(state) {
		const kept = new Set(state.kept), offers = [...state.offers.values()];
		let trial = offers.filter(({ key, size }) => !size && !state.tried.has(key));
		if (!trial.length && state.trials < TRIALS) trial = leastUseful(offers, state.tried, kept, state.excess);
		if (!trial.length) {
			trial = offers.filter(({ key }) => !kept.has(key));
			if (!trial.length || state.all === offers.length || state.trials >= LIMIT) return false;
			state.all = offers.length;
		}
		state.trials++;
		state.trial = trial.map(({ key }) => key);
		for (const key of state.trial) state.tried.add(key);
		return true;
	}
}

/** Records that free `excess` registers for the fewest accesses, one shape after the other. */
function leastUseful(offers, tried, kept, excess) {
	const shapes = new Map(), selected = [];
	for (const { key, size, uses, shape } of offers) {
		// The object itself still needs one register.
		if (!(size > 1)) continue;
		// The first record of a shape also needs the window for its construction.
		if (!shapes.has(shape)) shapes.set(shape, { records: [], window: size + 1 });
		const group = shapes.get(shape);
		if (kept.has(key)) group.window = 0;
		else if (!tried.has(key)) group.records.push({ key, uses, saved: size - 1 });
	}
	for (const { records } of shapes.values()) records.sort((left, right) => left.uses / left.saved - right.uses / right.saved);
	while (excess > 0) {
		let best;
		for (const group of shapes.values()) {
			let saved = -group.window, uses = 0, count = 0;
			for (const record of group.records) {
				if (saved >= excess) break;
				saved += record.saved; uses += record.uses; count++;
			}
			// The estimate is rough. Try at least one shape in each round.
			if (!count || saved <= 0 && selected.length) continue;
			const enough = saved >= excess;
			const better = !best || (enough !== best.enough ? enough : enough ? uses < best.uses : saved > best.saved);
			if (better) best = { group, saved, uses, count, enough };
		}
		if (!best) break;
		selected.push(...best.group.records.splice(0, best.count));
		best.group.window = 0;
		excess -= best.saved;
	}
	return selected;
}
