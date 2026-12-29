// SilicTS limit for records in registers. Project license not selected.
import ts from 'typescript';
import { compileAgain } from './direct-calls.mjs';
import { helperKey } from './module-owners.mjs';
import { RECORD_REP } from './numeric-bytecode.mjs';
import { OP } from './opcodes.mjs';
import { window } from './operands.mjs';

const recordKey = root => 'record ' + helperKey(root);

/** The name of a function, and the choice to give up the copies of its small `finally` blocks. */
export const functionKey = (compiler, fn) => {
	const declaration = compiler.callableQueue?.find(entry => entry.fn === fn)?.declaration;
	return declaration ? helperKey(declaration) : compiler.constants[fn.name];
};
export const cleanupKey = (compiler, fn) => 'cleanups ' + functionKey(compiler, fn);
/**
 * The choice that the classes and functions which this function creates or
 * calls no longer take variables that they only pass on in a direct call.
 */
export const passKey = (compiler, fn) => 'passes ' + functionKey(compiler, fn);
/** The choice to expand only the calls whose registers fit without sharing. */
export const expansionKey = (compiler, fn) => 'expansions ' + functionKey(compiler, fn);
/** The choice to load only those fields before a loop whose registers fit without sharing. */
export const loadsKey = (compiler, fn) => 'loads ' + functionKey(compiler, fn);
/** The choice to place no check of a call result in the function. Without a function, no other one has such a check either. */
export const resultsKey = (compiler, fn) => fn ? 'results ' + functionKey(compiler, fn) : 'all results';
/** The choice to call every callback of a function through its object. */
export const callbacksKey = (compiler, fn) => 'callbacks ' + functionKey(compiler, fn);

/** The choice to copy each result into its variable. The result can then share the register of an argument. */
export const aimsKey = (compiler, fn) => 'aims ' + functionKey(compiler, fn);
/** The choice to keep the records that only bytecode shows as new on the heap. */
export const fieldsKey = (compiler, fn) => 'fields ' + functionKey(compiler, fn);
/** The choice to keep the records that can meet this object literal without direct fields. They no longer need one window for all fields. */
export const literalKey = node => 'literal ' + helperKey(node);

/** The choice to ignore the classes that the container flow finds in this function, or in the code outside of all functions. */
export const classesKey = declaration => 'classes ' + (declaration ? helperKey(declaration) : '');
export function followedClasses(compiler, declaration) {
	// The code of field initializers belongs to no function of the source.
	const isFunction = !!declaration && ts.isFunctionLike(declaration) && !ts.isConstructorDeclaration(declaration);
	return [classesKey(declaration), ...isFunction ? [] : [classesKey()]].filter(key => compiler.followedClasses?.has(key));
}

/** The choice to run the constructor of a class. Otherwise its fields are the arguments of the construction. */
const constructorKey = declaration => 'constructor ' + helperKey(declaration);
export const runsConstructor = (compiler, declaration) =>
	!!compiler.closedHelpers?.has(constructorKey(declaration)) || !!compiler.closedCalls?.has(constructorKey(declaration));
/** Compiles the program again. The class then runs its constructor. */
export function runConstructor(compiler, declaration) {
	compiler.closedCalls.add(constructorKey(declaration));
	throw compileAgain(compiler, 'A construction needs the constructor of its class');
}

/** Notes that this construction of a class has this layout. */
export function noteLayout(compiler, node, layout) {
	const declaration = compiler.resolveSymbol(node.expression)?.valueDeclaration, { constants } = compiler;
	// The number of a constant can change later, but not the constant itself.
	const known = constants[compiler.constant(layout, node)], classes = compiler.classLayouts ??= new Map();
	if (declaration) classes.set(known, (classes.get(known) ?? new Set()).add(constructorKey(declaration)));
}

/**
 * The classes whose instances a function constructs from a window with all
 * fields, and the width of that window. An instance from elsewhere has a type
 * of its own, which can take a slot as well.
 */
export function windowsOfClasses(compiler, fn, reps = []) {
	const widths = new Map();
	const add = (layout, width) => {
		for (const key of compiler.classLayouts?.get(compiler.constants[layout]) ?? []) widths.set(key, Math.max(widths.get(key) ?? 0, width));
	};
	for (const [op, , layout, c] of fn.instructions) if (op === OP.STRUCT_NEW) add(layout, window(c).count);
	for (const rep of new Set(reps)) if (rep & RECORD_REP) add(rep & ~RECORD_REP, 2);
	return widths;
}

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

// The construction of a record on the heap passes the fields as arguments. Two
// constructions share a slot of that window when the types at it are the same.
function windowOf(compiler, root, size) {
	const type = compiler.checker.getTypeAtLocation(root.name ?? root), types = [];
	for (const field of compiler.checker.getPropertiesOfType(type)) {
		const value = compiler.checker.getTypeOfSymbolAtLocation(field, root);
		if (!value.getCallSignatures().length) types.push(compiler.checker.typeToString(compiler.checker.getBaseTypeOfLiteralType(value)));
	}
	return Array.from({ length: size }, (_, i) => i + ' ' + types[i]);
}

/** The records that a function keeps in registers. */
export function recordsInRegisters(compiler, fn) {
	const records = new Map();
	for (const { declaration, plan } of fn.localRecords ?? []) {
		const key = recordKey(declaration), known = records.get(key), size = plan.keys.length ?? plan.keys.size;
		if (known) known.size += size;
		else records.set(key, { key, size, uses: accesses(declaration, plan), window: windowOf(compiler, declaration, size) });
	}
	return [...records.values()];
}

// Each attempt compiles the whole program again. After TRIALS attempts for one
// function, only giving up everything is left. That can show further records,
// so it may run again until LIMIT.
const TRIALS = 8, LIMIT = 10;

const known = keys => [...keys].sort().join('\n');
/** Whether an attempt only gives up the expanded calls of a function. */
const isExpansion = trial => trial.length === 1 && trial[0][0].startsWith('expansions ');

/**
 * Finds what a program must give up so that every function fits its registers.
 * `retry` takes the error of an attempt. It selects helpers that receive a
 * closure, functions that share the code of each `finally` block and records
 * that stay on the heap for the next attempt. A choice remains only if the
 * function then needs fewer registers, because the construction of a record
 * on the heap also needs some. Expanded calls are the first choice and never
 * come back, so the attempts that follow are those of a program without them.
 * The last attempt gives up everything. That is the ordinary form of the
 * function.
 */
export class Crowding {
	refused = new Set();
	#functions = new Map();
	#constructors = new Set();
	#excess;

	/**
	 * Whether to compile again. Otherwise `error` is that of the best attempt.
	 * A program that still follows the classes of its receivers gives that up
	 * before its constructors run.
	 */
	retry(error) {
		return this.#give(error) || !error.followedClasses && this.#runConstructors();
	}

	// If nothing else helps, the classes with the widest windows run their
	// constructors, and in the next round every class that a crowded function
	// constructs. All code of the program then finds their fields by name. The
	// other choices start again.
	#runConstructors() {
		const given = this.#constructors, before = given.size;
		for (const { excess, windows } of this.#functions.values()) {
			let missing = excess;
			for (const [key, width] of [...windows].sort(([, left], [, right]) => right - left)) {
				if (missing <= 0) break;
				given.add(key);
				if (!before) missing -= width - 1;
			}
		}
		this.#functions = new Map();
		this.refused = new Set(given);
		return given.size > before;
	}

	#give(error) {
		const { crowded } = error, states = this.#functions, trying = [...states.values()].filter(state => state.trial.length);
		// An error of another kind can only come from the choices on trial. It
		// says nothing about the other functions.
		if (!crowded && !trying.length) return false;
		const reports = new Map(crowded?.map(report => [report.key, report]));
		for (const [key, state] of crowded ? states : []) {
			const report = reports.get(key), excess = report?.excess ?? 0;
			if (excess < state.excess || !state.trial.length || isExpansion(state.trial)) {
				state.kept.push(...state.trial.flat());
				Object.assign(state, { excess, error: report?.error, trial: [] });
			}
		}
		for (const state of trying) if (state.trial.length) this.#reject(state, error.helper);
		for (const { key, excess, error, helpers, records, windows = [] } of reports.values()) {
			if (!states.has(key)) states.set(key, { excess, error, kept: [], trial: [], next: [], tried: new Set(), seen: new Set(), impossible: new Set(), trials: 0, offers: new Map(), windows: new Map() });
			const { offers, windows: widths } = states.get(key);
			for (const [name, width] of windows) widths.set(name, width);
			for (const helper of helpers) if (!offers.has(helper)) offers.set(helper, { key: helper });
			for (const record of records) offers.set(record.key, record);
		}
		for (const state of states.values()) if (state.excess > 0 && !this.#select(state)) {
			if (!(this.#excess <= state.excess)) [this.error, this.#excess] = [state.error, state.excess];
			return false;
		}
		// A record on the heap must not return to registers as a new object of the bytecode.
		this.refused = new Set([...this.#constructors, ...[...states].flatMap(([key, { kept, trial }]) => {
			const choices = [...kept, ...trial.flat()];
			return choices.some(choice => choice.startsWith('record ')) ? [...choices, 'fields ' + key] : choices;
		})]);
		return true;
	}

	// A trial is a list of groups. One of them can spoil it, so the next trial
	// omits the last group. `helper` cannot receive a closure. It says nothing
	// about the other choices.
	#reject(state, helper) {
		const { trial, tried, seen, impossible, offers } = state;
		state.trial = [];
		if (helper) {
			seen.delete(known([...state.kept, ...trial.flat()]));
			state.next = trial.filter(group => !group.includes(helper));
			if (offers.has(helper)) { tried.add(helper); impossible.add(helper); }
		} else if (trial.length > 1) state.next = trial.slice(0, -1);
		else for (const key of trial[0]) tried.add(key);
	}

	#select(state) {
		const { tried, seen } = state, kept = new Set(state.kept), offers = [...state.offers.values()];
		const fresh = trial => trial.length && !seen.has(known([...kept, ...trial.flat()]));
		let trial = state.next;
		state.next = [];
		while (!fresh(trial) && state.trials < TRIALS) {
			trial = offers.filter(({ key, size }) => !size && !tried.has(key) && !kept.has(key)).map(({ key }) => [key]);
			// The cheapest kind comes first: a copy, a load in the loop, a check
			// at each use, a new record, a call. All others give up more.
			for (const kind of [/^aims /, /^loads /, /^results /, /^literal /, /^fields /, /^(?:expansions|callbacks) /, /^classes /]) {
				const chosen = trial.filter(([key]) => kind.test(key));
				if (chosen.length) { trial = chosen; break; }
			}
			if (!trial.length) trial = leastUseful(offers, tried, kept, state.excess);
			if (!trial.length) break;
			// Such a set failed before, with another part of it on trial.
			if (!fresh(trial)) for (const key of trial.at(-1)) tried.add(key);
		}
		if (!fresh(trial)) {
			trial = offers.filter(({ key }) => !state.impossible.has(key) && !kept.has(key)).map(({ key }) => [key]);
			if (!fresh(trial) || state.trials >= LIMIT) return false;
		}
		seen.add(known([...kept, ...trial.flat()]));
		if (!isExpansion(trial)) state.trials++;
		state.trial = trial;
		return true;
	}
}

/** Groups of records that free `excess` registers for the fewest accesses. */
function leastUseful(offers, tried, kept, excess) {
	const groups = new Map(), slots = new Set(), selected = [];
	for (const { key, size, uses, window } of offers) {
		// The object itself still needs one register.
		if (!(size > 1)) continue;
		const shape = window.join();
		if (kept.has(key)) for (const slot of window) slots.add(slot);
		else if (!tried.has(key)) groups.set(shape, [...groups.get(shape) ?? [], { key, uses, window, saved: size - 1 }]);
	}
	for (const records of groups.values()) records.sort((left, right) => left.uses / left.saved - right.uses / right.saved);
	while (excess > 0) {
		let best;
		for (const records of groups.values()) {
			// The first record of a window also needs its new slots.
			let saved = -Number(!slots.size), uses = 0, count = 0;
			for (const slot of records[0]?.window ?? []) if (!slots.has(slot)) saved--;
			for (const record of records) {
				if (saved >= excess) break;
				saved += record.saved; uses += record.uses; count++;
			}
			// The estimate is rough. Try at least one group in each round.
			if (!count || saved <= 0 && selected.length) continue;
			const enough = saved >= excess;
			const better = !best || (enough !== best.enough ? enough : enough ? uses < best.uses : saved > best.saved);
			if (better) best = { records, saved, uses, count, enough };
		}
		if (!best) break;
		for (const slot of best.records[0].window) slots.add(slot);
		selected.push(best.records.splice(0, best.count).map(({ key }) => key));
		excess -= best.saved;
	}
	return selected;
}
