// SilicTS new records and short lists in registers. Project license not selected.
import { OP, REP, writes } from './opcodes.mjs';
import { MACHINE_PACKAGE_VERSION, machineResult } from './numeric-bytecode.mjs';
import { VALUE } from './library.mjs';
import { constantRep, registerRepresentations, stateRepresentations } from './types.mjs';
import { ControlFlow, ValueWebs } from './value-webs.mjs';
import { fieldsKey } from './crowded-records.mjs';
import { provenTypes } from './absent-operands.mjs';
import { reads } from './operands.mjs';
import { removeCopies } from './scalar-copies.mjs';
import { replaceCode } from './checked-operands.mjs';

const MAX_ITEMS = 8, MAX_NAMES = 64, MAX_PLACES = 30;
// Work limits for one function. A function above them keeps its records.
const ROUNDS = 8, REGISTER_LIMIT = 4096, SEARCH_LIMIT = 64, POINT_LIMIT = 4_000_000, CHAIN_LIMIT = 8;

// What a name can hold: a record or list, null or undefined.
const PRESENT = 1, NULL = 2, UNSET = 4, ABSENT = NULL | UNSET, ANY = PRESENT | ABSENT;
// What is known about a Boolean register: its value, or `place << 3 | contents`
// if it is true exactly for these contents of a place.
const TRUE = -1, FALSE = -2;
// The panic of an UNWRAP (runtime/src/typed/panic.rs).
const UNWRAP_PANIC = 1;
/** The register of a place that is true while it holds null or undefined. */
const MISSING = Symbol('missing');

const absence = value => value === null ? NULL : value === undefined ? UNSET : 0;
/** The contents that a TAG_TEST accepts. No other tag names a record. */
const tested = mask => (mask >> REP.NULL & 1 ? NULL : 0) | (mask >> REP.UNDEFINED & 1 ? UNSET : 0);
/** The type of a field or element of this kind. Kind 13 holds any value. */
const kindRep = kind => kind === 13 ? undefined : kind === 12 ? REP.BOOL : kind >= 10 ? REP.NUMBER : REP.U8 + kind - 1;
const isManaged = rep => rep === undefined || rep === REP.DYN || rep === REP.STRING || rep > REP.F64;

/** A value that a register of this type can hold before its first store. */
function emptyValue(rep) {
	if (rep === REP.NUMBER) return 0;
	if (rep === REP.BOOL) return false;
	if (rep === REP.STRING) return '';
	return rep >= REP.U8 && rep < REP.F64 ? { primitive: rep - REP.U8 + 1, bits: '0' } : undefined;
}

/** The new record or list of an instruction: its kind and the registers of its values. */
function creation([op, , selector, c], constants) {
	const base = c & 0xffff, count = c >>> 16;
	if (op === OP.STRUCT_NEW) {
		const layout = constants[selector]?.recordLayout;
		if (!Array.isArray(layout) || count !== layout.length + 1) return;
		return { prototype: base, values: new Map(layout.map(([key, kind], i) => [key, { register: base + 1 + i, kind }])) };
	}
	if (op !== OP.VALUE_OP) return;
	if (selector === VALUE.ARRAY && count <= MAX_ITEMS)
		return { element: 13, values: new Map(Array.from({ length: count }, (_, i) => [i, { register: base + i, kind: 13 }])) };
	if (selector === VALUE.NUMBER_LIST && !count) return { element: 10, values: new Map() };
	if (selector === VALUE.PRIMITIVE_LIST && count === 1) return { zero: base, values: new Map() };
}

/** Whether registers can stand for a record or list in this use. */
function isPlainUse([op, a, selector, c], register) {
	switch (op) {
		case OP.MOVE: return !c;
		case OP.AWAIT: case OP.FIELD_GET: case OP.TAG_TEST: case OP.UNWRAP: case OP.EQ: return true;
		case OP.FIELD_SET: return a !== register;
		case OP.SEQ_GET: return c !== register;
		case OP.SEQ_SET: return selector !== register && c !== register;
		case OP.SEQ_OP: return c === 0 || c >>> 16 === 1 && (c & 0xffff) - 1 !== register;
		case OP.VALUE_OP: return (c & 0xffff) === register &&
			[VALUE.GET, VALUE.SET, VALUE.PUSH, VALUE.TRUTHY, VALUE.NULLISH].includes(selector);
		default: return false;
	}
}

/** The types of the registers. The proof of the whole program runs only if a function alone does not show enough. */
class Types {
	#program;
	#local = new Map();
	isFailed = false;

	constructor(compiler, arities, handlers) { Object.assign(this, { compiler, arities, handlers }); }
	of(fn) {
		if (this.#program) return this.#program[fn.id];
		const { constants } = this.compiler, known = this.#local.get(fn);
		if (known?.code === fn.instructions) return known.reps;
		this.states ??= stateRepresentations(this.compiler);
		const reps = [...registerRepresentations(fn, constants, this.arities.get(fn.id) ?? 0, this.handlers.get(fn.id) ?? [], undefined, undefined, MACHINE_PACKAGE_VERSION, this.states)];
		this.#local.set(fn, { code: fn.instructions, reps });
		return reps;
	}
	/** Whether the whole program can show more. */
	prove() {
		if (this.#program || this.isFailed) return false;
		try {
			this.#program = provenTypes(this.compiler, {}, { handlers: id => this.handlers.get(id) ?? [] }).registers.map(reps => [...reps]);
			return true;
		} catch {
			// The allocation reports the same error with its place.
			this.isFailed = true;
			return false;
		}
	}
	/** Keep the types of new registers. */
	add(fn, reps) {
		if (this.#program) Object.assign(this.#program[fn.id], reps);
	}
}

/** What the places hold at one point of a function. */
class Contents {
	constructor(count) {
		this.values = new Uint8Array(count);
		// The length of a list, or -1.
		this.sizes = new Int8Array(count);
		// The other places of the group that can hold the same object, one bit each.
		this.shared = new Int32Array(count);
		this.facts = new Map();
	}
	clone() {
		const copy = Object.create(Contents.prototype);
		return Object.assign(copy, { values: this.values.slice(), sizes: this.sizes.slice(), shared: this.shared.slice(), facts: new Map(this.facts) });
	}
	/** Add what another path leaves here. Returns whether that is new. */
	join(other) {
		let changed = false;
		for (let i = 0; i < this.values.length; i++) {
			if (other.values[i] & PRESENT) {
				const size = this.values[i] & PRESENT && this.sizes[i] !== other.sizes[i] ? -1 : other.sizes[i];
				if (size !== this.sizes[i]) { this.sizes[i] = size; changed = true; }
			}
			const values = this.values[i] | other.values[i], shared = this.shared[i] | other.shared[i];
			if (values !== this.values[i] || shared !== this.shared[i]) changed = true;
			this.values[i] = values;
			this.shared[i] = shared;
		}
		for (const [register, fact] of this.facts) if (other.facts.get(register) !== fact) { this.facts.delete(register); changed = true; }
		return changed;
	}
	know(register, fact) { if (fact === undefined) this.facts.delete(register); else this.facts.set(register, fact); }
	/** A place gets a new object, an absent value or, with `from`, the content of another place. */
	define(place, value, size, from) {
		const { id, bit, group } = place;
		this.values[id] = from ? this.values[from.id] : value;
		this.sizes[id] = from ? this.sizes[from.id] : size;
		const shared = from ? this.shared[from.id] & ~bit | from.bit : 0;
		this.shared[id] = shared;
		for (const other of group.places) if (other !== place) this.shared[other.id] = this.shared[other.id] & ~bit | (shared & other.bit ? bit : 0);
		for (const [register, fact] of this.facts) if (fact >= 0 && fact >> 3 === id) this.facts.delete(register);
	}
}

/** The new records and lists of one function whose fields can be registers. */
class FunctionRecords {
	groups = [];

	constructor(compiler, fn, arity, handlers) {
		Object.assign(this, { compiler, fn, arity, handlers, code: fn.instructions, constants: compiler.constants });
		this.flow = new ControlFlow(this.code, handlers);
		this.#findDefinitions();
		this.names = this.#candidates();
		if (!this.names.size || this.names.size * this.code.length > POINT_LIMIT) return;
		this.webs = new ValueWebs(this.flow, this.names);
		this.#group();
		for (const group of this.groups) this.#place(group);
		this.groups = this.groups.filter(group => !group.isRefused);
		if (!this.groups.length) return;
		this.places = this.groups.flatMap(({ places }) => places);
		for (const [id, place] of this.places.entries()) {
			place.id = id;
			for (const name of place.names) name.place = place;
		}
		this.#follow();
		this.#check();
		this.groups = this.groups.filter(group => !group.isRefused);
	}

	// The only definition of each register, or -1.
	#findDefinitions() {
		const only = this.only = new Map(), { handlers, flow, arity } = this;
		for (let register = 0; register < arity; register++) only.set(register, -1);
		for (const { catchRegister } of handlers) only.set(catchRegister, -1);
		for (const [pc, instruction] of this.code.entries())
			if (flow.reached[pc]) for (const register of writes(instruction)) only.set(register, only.has(register) ? -1 : pc);
	}
	/** The constant in a register before an instruction, as `{ value }`. */
	#constant(pc, register) {
		const { code, flow, only, constants } = this;
		for (let steps = 0; steps < SEARCH_LIMIT; steps++) {
			let at = only.get(register) ?? -1;
			if (at < 0) for (at = pc - 1; ; at--, steps++) {
				if (at < 0 || flow.entries[at + 1] || steps >= SEARCH_LIMIT) return;
				if (writes(code[at]).includes(register)) break;
			}
			const [op, , source, transfer] = code[at];
			if (op === OP.CONST) return { value: constants[source] };
			if (op !== OP.MOVE || transfer) return;
			pc = at;
			register = source;
		}
	}
	#absence(pc, register) {
		const constant = this.#constant(pc, register);
		return constant ? absence(constant.value) : 0;
	}
	#index(pc, register) {
		const value = this.#constant(pc, register)?.value, number = typeof value === 'number' ? value : value?.primitive ? Number(value.bits) : NaN;
		return Number.isInteger(number) && number >= 0 && number < MAX_ITEMS ? number : undefined;
	}

	/**
	 * The registers that can only hold new records, lists, null and undefined.
	 * A register with one definition is judged as a whole. That excludes most
	 * records before the search for the values of reused registers.
	 */
	#candidates() {
		const { code, flow, only, constants } = this, links = new Map(), refused = new Set(), work = [], created = [];
		const refuse = register => { if (!refused.has(register)) { refused.add(register); work.push(register); } };
		const link = (from, to) => { if (!links.has(from)) links.set(from, []); links.get(from).push(to); };
		const isOnly = register => (only.get(register) ?? -1) >= 0;
		for (const [pc, instruction] of code.entries()) {
			if (!flow.reached[pc]) continue;
			const [op, a, b, c] = instruction;
			for (const register of reads(instruction)) if (!isPlainUse(instruction, register) && isOnly(register)) refuse(register);
			if (creation(instruction, constants)) created.push(a);
			else if (op === OP.MOVE && !c || op === OP.AWAIT) {
				if (!this.#absence(pc, b)) { link(a, b); link(b, a); }
			} else if (!(op === OP.CONST && absence(constants[b]))) for (const register of writes(instruction)) if (isOnly(register)) refuse(register);
		}
		for (let register = 0; register < this.arity; register++) refuse(register);
		while (work.length) for (const other of links.get(work.pop()) ?? []) if (isOnly(other)) refuse(other);
		const found = new Set(created.filter(register => !refused.has(register)));
		for (const register of found) for (const other of links.get(register) ?? []) if (!refused.has(other)) found.add(other);
		return found;
	}

	/** Names that can hold the same object form a group. */
	#group() {
		const { code, webs, constants } = this, parents = new Map(webs.webs.map(web => [web, web]));
		const find = web => { while (parents.get(web) !== web) web = parents.get(web); return web; };
		for (const web of webs.webs) {
			web.sources = web.definitions.map(pc => {
				const [op, , source, transfer] = code[pc], made = creation(code[pc], constants);
				if (made) return { pc, made };
				const isCopy = op === OP.MOVE && !transfer || op === OP.AWAIT;
				const value = op === OP.CONST ? absence(constants[source]) : isCopy ? this.#absence(pc, source) : 0;
				if (value) return { pc, value };
				const from = isCopy ? webs.at(pc, source) : undefined;
				if (!from) web.isForeign = true;
				else if (find(from) !== find(web)) parents.set(find(from), find(web));
				return { pc, from };
			});
		}
		const groups = new Map();
		for (const web of webs.webs) {
			const root = find(web);
			if (!groups.has(root)) groups.set(root, { names: [], needs: [], made: [], fields: new Map(), isRefused: false });
			groups.get(root).names.push(web);
		}
		for (const group of groups.values()) {
			group.made = group.names.flatMap(({ sources }) => sources.filter(({ made }) => made));
			group.isRefused = !group.made.length || group.names.length > MAX_NAMES || group.names.some(name => name.isForeign) || !this.#describe(group);
			if (!group.isRefused) this.groups.push(group);
		}
	}
	/** Whether all objects of a group are records, or lists of one kind. */
	#describe(group) {
		const [{ made: first }] = group.made;
		group.isList = !first.prototype && first.prototype !== 0;
		for (const { pc, made } of group.made) {
			if ((made.prototype === undefined) !== group.isList) return false;
			if (made.zero !== undefined) made.element = this.#constant(pc, made.zero)?.value?.primitive;
			if (group.isList && (made.element === undefined || made.element !== first.element)) return false;
			// A record with a prototype can inherit a property that it lacks.
			if (!group.isList) made.isPlain = !!this.#absence(pc, made.prototype);
			for (const [key, { register, kind }] of made.values) {
				const field = group.fields.get(key) ?? { kind, count: 0, isPlain: true };
				if (field.kind !== kind) field.kind = undefined;
				field.count++;
				group.fields.set(key, field);
				if (kindRep(kind) !== undefined) group.needs.push({ pc, register, rep: kindRep(kind) });
			}
		}
		for (const [key, field] of group.fields) field.isPlain = group.made.every(({ made }) => made.isPlain || made.values.has(key));
		return true;
	}

	/**
	 * Names share one place, that is one register for each field, if they never
	 * hold different objects while both are in use. A store is then seen through
	 * each of them, and a copy between them does nothing.
	 */
	#place(group) {
		const { flow, webs } = this;
		for (const name of group.names) for (const source of name.sources)
			source.others = group.names.filter(other => other !== name && flow.after(source.pc).some(pc => webs.at(pc, other.register) === other));
		const fits = names => ![...names].some(name => name.sources.some(({ from, others }) => !names.has(from) && others.some(other => names.has(other))));
		const all = new Set(group.names);
		let places = [all];
		if (!fits(all)) {
			places = group.names.map(name => new Set([name]));
			const depth = this.#loopDepth(), copies = group.names.flatMap(name => name.sources.filter(({ from }) => from && from !== name).map(({ pc, from }) => ({ pc, name, from })));
			copies.sort((left, right) => depth[right.pc] - depth[left.pc] || left.pc - right.pc);
			for (const { name, from } of copies) {
				const left = places.find(place => place.has(name)), right = places.find(place => place.has(from));
				if (left === right) continue;
				const both = new Set([...left, ...right]);
				if (fits(both)) places = [...places.filter(place => place !== left && place !== right), both];
			}
		}
		group.isRefused = places.length > MAX_PLACES;
		group.places = places.map((names, index) => ({ group, bit: 1 << index, names: [...names], keys: new Set(), registers: new Map() }));
	}
	#loopDepth() {
		if (this.depth) return this.depth;
		const depth = this.depth = new Uint16Array(this.code.length);
		for (const [pc, [op, , , target]] of this.code.entries())
			if ((op === OP.JUMP || op === OP.JUMP_FALSE) && target <= pc) for (let at = target; at <= pc; at++) depth[at]++;
		return depth;
	}

	/** The contents of the places on every path. A test of a name decides which way they go. */
	#follow() {
		this.reached = new Uint8Array(this.code.length);
		this.taken = new Uint8Array(this.code.length);
		this.starts = new Map();
		this.pending = new Set();
		this.#enter(0, new Contents(this.places.length), 0);
		for (const pc of this.pending) {
			this.pending.delete(pc);
			this.#walk(pc);
		}
	}
	#enter(pc, contents, steps) {
		const [op, register, , target] = this.code[pc];
		this.reached[pc] = 1;
		// Go on along this path alone while its next step is known.
		if (steps < CHAIN_LIMIT) {
			if (op === OP.JUMP) return this.#enter(target, contents, steps + 1);
			if (op === OP.JUMP_FALSE && contents.facts.has(register)) return this.#branch(pc, contents, steps + 1);
		}
		const known = this.starts.get(pc);
		if (known ? known.join(contents) : this.starts.set(pc, contents.clone())) this.pending.add(pc);
	}
	#branch(pc, contents, steps) {
		const [, register, , target] = this.code[pc], fact = contents.facts.get(register);
		for (const [isTrue, next] of [[true, pc + 1], [false, target]]) {
			if (fact === (isTrue ? FALSE : TRUE)) continue;
			const path = contents.clone();
			if (fact >= 0) {
				const values = path.values[fact >> 3] &= isTrue ? fact : ~fact;
				if (!values) continue;
			}
			path.know(register, isTrue ? TRUE : FALSE);
			this.taken[pc] |= isTrue ? 1 : 2;
			this.#enter(next, path, steps);
		}
	}
	#walk(pc, visit) {
		const { code, flow } = this, contents = this.starts.get(pc).clone();
		for (;; pc++) {
			const [op, , , target] = code[pc];
			this.reached[pc] = 1;
			if (visit) visit(pc, contents);
			else for (const { catchPC, catchRegister } of flow.caught(pc)) {
				const path = contents.clone();
				path.know(catchRegister);
				this.#enter(catchPC, path, 0);
			}
			if (op === OP.JUMP) { if (!visit) this.#enter(target, contents, 0); return; }
			if (op === OP.JUMP_FALSE) { if (!visit) this.#branch(pc, contents, 0); return; }
			if (op === OP.RETURN || op === OP.THROW || op === OP.PANIC || !this.#step(pc, contents)) return;
			if (flow.entries[pc + 1]) { if (!visit) this.#enter(pc + 1, contents, 0); return; }
		}
	}
	#placeAt(pc, register) { return this.webs.at(pc, register)?.place; }
	/** The tested place of an instruction and the contents for which its result is true. */
	#test(pc) {
		const [op, , b, c] = this.code[pc];
		const test = (register, when) => { const place = this.#placeAt(pc, register); return place && when !== undefined ? { place, when } : undefined; };
		if (op === OP.TAG_TEST) return test(b, c & 1 << REP.DYN ? undefined : tested(c));
		if (op === OP.EQ) return test(b, this.#absence(pc, c) || undefined) ?? test(c, this.#absence(pc, b) || undefined);
		if (op === OP.VALUE_OP && b === VALUE.TRUTHY) return test(c & 0xffff, PRESENT);
		if (op === OP.VALUE_OP && b === VALUE.NULLISH) return test(c & 0xffff, ABSENT);
	}
	/** The number of values that an instruction appends to a list. */
	#appended([op, , selector, c]) {
		return op === OP.SEQ_OP && c ? 1 : op === OP.VALUE_OP && selector === VALUE.PUSH ? (c >>> 16) - 1 : 0;
	}
	#step(pc, contents) {
		const { code, constants } = this, instruction = code[pc], [op, a, b, c] = instruction;
		let fact;
		if (op === OP.CONST) fact = constants[b] === true ? TRUE : constants[b] === false ? FALSE : undefined;
		else if (op === OP.MOVE && !c) fact = contents.facts.get(b);
		else if (op === OP.NOT) {
			const input = contents.facts.get(b);
			fact = input === TRUE ? FALSE : input === FALSE ? TRUE : input === undefined ? undefined : input ^ ANY;
		} else {
			const test = this.#test(pc);
			if (test) fact = test.place.id << 3 | test.when;
		}
		if (op === OP.UNWRAP) {
			const place = this.#placeAt(pc, a);
			if (place && !(contents.values[place.id] &= PRESENT)) return false;
		}
		const appended = this.#appended(instruction), list = appended && this.#placeAt(pc, op === OP.SEQ_OP ? b : c & 0xffff);
		if (list) {
			const size = contents.sizes[list.id] + appended;
			contents.sizes[list.id] = contents.sizes[list.id] < 0 || size > MAX_ITEMS ? -1 : size;
		}
		const place = this.webs.written(pc)?.place;
		if (place) {
			const { made, value, from } = this.webs.written(pc).sources.find(source => source.pc === pc);
			if (made) contents.define(place, PRESENT, made.values.size);
			else if (value) contents.define(place, value, 0);
			else if (from.place !== place) contents.define(place, 0, 0, from.place);
		}
		for (const register of writes(instruction)) contents.know(register, fact);
		return true;
	}

	/** Refuse each group with a use that needs the object itself. */
	#check() {
		this.seen = new Map();
		for (const start of this.starts.keys()) this.#walk(start, (pc, contents) => {
			for (const register of new Set(reads(this.code[pc]))) {
				const place = this.#placeAt(pc, register);
				if (!place) continue;
				const seen = { place, values: contents.values[place.id], size: contents.sizes[place.id] };
				if (isPlainUse(this.code[pc], register) && this.#accepts(pc, seen, contents)) this.seen.set(pc, seen);
				else place.group.isRefused = true;
			}
		});
	}
	#accepts(pc, seen, contents) {
		const [op, a, b, c] = this.code[pc], { place, values, size } = seen, { group } = place, first = c & 0xffff;
		if (op === OP.MOVE || op === OP.AWAIT) return this.webs.written(pc)?.place?.group === group;
		if (op === OP.UNWRAP) {
			if (values & ABSENT && values & PRESENT) place.keys.add(MISSING);
			return true;
		}
		const test = this.#test(pc);
		if (test) {
			// The null of a comparison can be in a variable that holds an object later. Only the other side is tested.
			if (test.place !== place) return false;
			const found = values & test.when;
			if (found && found !== values) {
				if (found !== (values & ABSENT) && found !== (values & PRESENT)) return false;
				place.keys.add(MISSING);
			}
			return true;
		}
		// The other uses work on the object. An absent value would stop the program there.
		if (values !== PRESENT) return false;
		const item = register => {
			const index = this.#index(pc, register);
			return index !== undefined && size >= 0 && index < size ? index : undefined;
		};
		const read = key => { seen.key = key; place.keys.add(key); return true; };
		const store = (entries, kind) => {
			for (const [key, register] of entries) {
				if (kindRep(kind) !== undefined) group.needs.push({ pc, register, rep: kindRep(kind) });
				(place.stores ??= []).push({ pc, key, register });
			}
			seen.entries = entries;
			return !this.#isSeenElsewhere(pc, place, contents);
		};
		if (op === OP.SEQ_OP && !c) return group.isList && size >= 0;
		if (this.#appended(this.code[pc])) {
			const registers = op === OP.SEQ_OP ? [first - 1] : reads(this.code[pc]).slice(1);
			return group.isList && size >= 0 && size + registers.length <= MAX_ITEMS && store(registers.map((register, i) => [size + i, register]), group.made[0].made.element);
		}
		if (op === OP.SEQ_GET) return group.isList && item(c) !== undefined && read(item(c));
		if (op === OP.SEQ_SET) return group.isList && item(b) !== undefined && store([[item(b), c]], group.made[0].made.element);
		if (op === OP.FIELD_GET || op === OP.FIELD_SET) {
			const key = this.constants[first], field = group.fields.get(key);
			if (group.isList || field?.kind !== c >>> 16 || field.count !== group.made.length) return false;
			return op === OP.FIELD_GET ? read(key) : store([[key, a]], field.kind);
		}
		if (op !== OP.VALUE_OP) return false;
		const name = group.isList ? item(first + 1) : this.#constant(pc, first + 1)?.value, field = group.fields.get(name);
		if (name === undefined || !group.isList && typeof name !== 'string') return false;
		// A record without a prototype has only its own fields.
		if (b === VALUE.GET) return (group.isList || (field ? field.isPlain : name !== '__proto__' && group.made.every(({ made }) => made.isPlain))) && read(name);
		return b === VALUE.SET && !this.#isRead(pc, a) && (group.isList || field?.count === group.made.length && field.kind !== undefined) &&
			store([[name, first + 2]], group.isList ? group.made[0].made.element : field.kind);
	}
	/** Whether a name in another place can see a store. */
	#isSeenElsewhere(pc, place, contents) {
		return place.group.places.some(other => other !== place && contents.shared[place.id] & other.bit &&
			other.names.some(name => this.flow.after(pc).some(next => this.webs.at(next, name.register) === name)));
	}
	#isRead(pc, register) {
		this.results ??= new Map();
		if (!this.results.has(register)) {
			const uses = [];
			for (const [at, instruction] of this.code.entries()) if (reads(instruction).includes(register)) uses.push(at);
			this.results.set(register, this.flow.live(register, uses));
		}
		return this.flow.after(pc).some(next => this.results.get(register).has(next));
	}

	/** The type of the value in a register before an instruction. */
	#type(pc, register, reps) {
		const { code, flow, constants } = this;
		for (let at = pc; ;) {
			if (reps[register] !== REP.DYN || at === 0 || flow.entries[at] || pc - at > SEARCH_LIMIT) return reps[register];
			const instruction = code[--at], [op, , source, c] = instruction;
			if (!writes(instruction).includes(register)) continue;
			if (op === OP.MOVE && !c) { register = source; continue; }
			return op === OP.UNBOX ? c : op === OP.CONST ? constantRep(constants[source]) : machineResult(instruction) ?? REP.DYN;
		}
	}
	/** Whether each value has the exact type of its field. Another one would need an ordinary object. */
	fits(group, reps) { return group.needs.every(({ pc, register, rep }) => this.#type(pc, register, reps) === rep); }
	/** Whether the types of this function alone settle a group. An absent object leaves an empty text in a field for text only. */
	isSettled(group, reps) {
		return this.fits(group, reps) && !(group.names.some(({ sources }) => sources.some(({ value }) => value)) && [...group.fields.values()].some(({ kind }) => kind === 13));
	}

	/** Replace the objects of the groups by registers. Returns the types of the new registers. */
	replace(types) {
		const { compiler, fn, code, handlers, groups } = this, reps = types.of(fn), added = {}, start = new Uint32Array(code.length + 1);
		const next = [], placed = new Map(), accepted = new Set(groups);
		for (const group of groups) this.#allocate(group, reps, added);
		const isAccepted = place => !!place && accepted.has(place.group);
		for (const [pc, instruction] of code.entries()) {
			start[pc] = next.length;
			if (!this.reached[pc]) continue;
			const [op, , , target] = instruction, web = this.webs.written(pc), seen = this.seen.get(pc);
			if (op === OP.JUMP_FALSE && this.taken[pc] !== 3) {
				if (this.taken[pc] === 2) next.push([OP.JUMP, 0, 0, target]);
			} else if (isAccepted(web?.place)) next.push(...this.#define(web, web.sources.find(source => source.pc === pc), seen));
			else if (isAccepted(seen?.place)) next.push(...this.#use(pc, seen, skip => placed.set(skip, next.length)));
			else next.push(instruction);
		}
		start[code.length] = next.length;
		for (const [skip, from] of placed) skip[3] += from;
		const kept = new Set(next);
		if (fn.scalarReads) fn.scalarReads = fn.scalarReads.filter(({ op }) => kept.has(op));
		replaceCode(compiler, fn, next, start, handlers, undefined, undefined, placed);
		this.#fill(added);
		types.add(fn, Object.fromEntries(Object.entries(added).map(([register, { rep }]) => [register, rep])));
	}
	#allocate(group, reps, added) {
		// A copy needs each field that a later name reads.
		for (let changed = true; changed;) {
			changed = false;
			for (const place of group.places) for (const name of place.names) for (const { from } of name.sources) {
				if (!from || from.place === place) continue;
				for (const key of place.keys) if (!from.place.keys.has(key)) { from.place.keys.add(key); changed = true; }
			}
		}
		const stores = group.places.flatMap(place => place.stores ?? []);
		for (const key of new Set(group.places.flatMap(place => [...place.keys]))) {
			const values = [...group.made.map(({ pc, made }) => ({ pc, register: made.values.get(key)?.register })).filter(({ register }) => !group.isList || register !== undefined),
				...stores.filter(store => store.key === key)].map(({ pc, register }) => register === undefined ? REP.UNDEFINED : this.#type(pc, register, reps));
			const rep = key === MISSING ? REP.BOOL : values.every(value => value === values[0]) ? values[0] : REP.DYN;
			for (const place of group.places) if (place.keys.has(key)) {
				const register = this.fn.registers++;
				place.registers.set(key, register);
				added[register] = { rep: rep === REP.UNDEFINED ? REP.DYN : rep, empty: this.compiler.constant(key === MISSING ? true : emptyValue(rep)) };
			}
		}
		this.added = added;
	}
	/** The code for a new value of a name. */
	#define({ place }, { pc, made, value, from }, seen) {
		const { compiler, fn, code, added } = this, next = [], load = (register, constant) => next.push([OP.CONST, register, compiler.constant(constant), 0]);
		if (code[pc][0] === OP.AWAIT) {
			// The function still waits for its turn. Nothing is in the value.
			const waited = fn.registers++, result = fn.registers++;
			load(waited, undefined);
			next.push([OP.AWAIT, result, waited, 0]);
			added[waited] = added[result] = { rep: REP.DYN };
		}
		if (from?.place === place) return next;
		for (const [key, register] of place.registers) {
			if (from) {
				if (typeof key !== 'number' || seen.size < 0 || key < seen.size) next.push([OP.MOVE, register, from.place.registers.get(key), 0]);
			} else if (key === MISSING) load(register, !made);
			else if (made) {
				const input = made.values.get(key);
				if (input) next.push([OP.MOVE, register, input.register, 0]);
				else if (!place.group.isList) load(register, undefined);
			// An absent value keeps no object alive.
			} else if (isManaged(added[register].rep)) next.push([OP.CONST, register, added[register].empty, 0]);
		}
		return next;
	}
	/** The code for a use of a name. A jump in it holds its distance from the start of this code. */
	#use(pc, { place, values, size, key, entries }, isPlaced) {
		const { compiler, code } = this, [op, a] = code[pc], { registers } = place;
		const load = (register, value) => [OP.CONST, register, compiler.constant(value), 0];
		if (op === OP.UNWRAP) {
			if (values === PRESENT) return [];
			const stop = [OP.PANIC, UNWRAP_PANIC, 0, 0], skip = [OP.JUMP_FALSE, registers.get(MISSING), 0, 2];
			if (!(values & PRESENT)) return [stop];
			isPlaced(skip);
			return [skip, stop];
		}
		const test = this.#test(pc);
		if (test) {
			const found = values & test.when;
			if (!found || found === values) return [load(a, !!found)];
			return [[found & PRESENT ? OP.NOT : OP.MOVE, a, registers.get(MISSING), 0]];
		}
		if (key !== undefined) return [[OP.MOVE, a, registers.get(key), 0]];
		const next = (entries ?? []).filter(([stored]) => registers.has(stored)).map(([stored, register]) => [OP.MOVE, registers.get(stored), register, 0]);
		if (op === OP.SEQ_OP || op === OP.VALUE_OP && code[pc][2] === VALUE.PUSH) next.push(load(a, { primitive: 6, bits: String(size + this.#appended(code[pc])) }));
		return next;
	}

	/** Give each new register a value at the entry if a path leads to a read without a store. */
	#fill(added) {
		const { compiler, fn, arity, handlers } = this, code = fn.instructions, flow = new ControlFlow(code, handlers), uses = new Map();
		for (const [pc, instruction] of code.entries()) if (flow.reached[pc]) for (const register of reads(instruction)) {
			if (added[register]?.empty === undefined) continue;
			if (!uses.has(register)) uses.set(register, []);
			uses.get(register).push(pc);
		}
		const empty = [...uses].filter(([register, pcs]) => flow.live(register, pcs).has(0)).map(([register]) => [OP.CONST, register, added[register].empty, 0]);
		if (!empty.length) return;
		// Behind the copies of the parameters, which a later pass expects first.
		// A jump back to the entry must not clear a register again.
		let end = 0;
		while (!flow.entries[0] && end < code.length && (code[end][0] === OP.MOVE && !code[end][3] || code[end][0] === OP.UNBOX) && code[end][2] < arity && !flow.entries[end]) end++;
		const start = Uint32Array.from({ length: code.length + 1 }, (_, pc) => pc < end ? pc : pc + empty.length);
		replaceCode(compiler, fn, [...code.slice(0, end), ...empty, ...code.slice(end)], start, handlers, undefined, pc => start[pc]);
	}
}

/** Whether an instruction only computes its result. */
const isPure = (compiler, instruction) => {
	const [op, , selector, c] = instruction;
	return op === OP.CONST || op === OP.MOVE && !c || op === OP.TAG_TEST || op === OP.NOT || op === OP.EQ || op === OP.BOX ||
		op === OP.VALUE_OP && (selector === VALUE.TRUTHY || selector === VALUE.NULLISH) || !!compiler.prototypeReads?.has(instruction);
};

/** Remove what no path enters and results that nothing reads. Returns the handlers that an error can still reach. */
function tidy(compiler, fn, arity, handlers) {
	for (;;) {
		const code = fn.instructions, flow = new ControlFlow(code, handlers), remove = new Set(), used = new Set();
		const idle = new Set(handlers.filter(handler => !flow.raising.get(handler).length));
		if (idle.size) {
			handlers = handlers.filter(handler => !idle.has(handler));
			compiler.handlers = compiler.handlers.filter(handler => !idle.has(handler));
		}
		for (const [pc, instruction] of code.entries()) if (flow.reached[pc]) for (const register of reads(instruction)) used.add(register);
		for (const [pc, instruction] of code.entries())
			if (!flow.reached[pc] || instruction[1] >= arity && !used.has(instruction[1]) && isPure(compiler, instruction)) remove.add(pc);
		for (const [pc, [op, , , target]] of code.entries()) {
			if (op !== OP.JUMP || target <= pc || remove.has(pc)) continue;
			let at = pc + 1;
			while (at < target && remove.has(at)) at++;
			if (at === target) remove.add(pc);
		}
		if (!remove.size) return handlers;
		removeCopies(compiler, fn, {}, handlers, remove);
	}
}

/**
 * Keep new records, class instances, tuples and short lists in registers if a
 * function only reads, stores and tests their fields. The analysis reads
 * bytecode, so it sees what the expansion of calls has joined. An object of a
 * group of names needs memory as soon as one use needs the object itself: a
 * call, a capture, a return, a store into another object, a comparison of two
 * objects or an unknown key. Then the whole group stays as it is.
 * Returns whether anything changed.
 */
export function registerRecords(compiler) {
	const { constants } = compiler, arities = new Map((compiler.callables ?? []).map(({ fn, arity }) => [fn, arity])), handlers = new Map();
	for (const handler of compiler.handlers ?? []) {
		if (!handlers.has(handler.function)) handlers.set(handler.function, []);
		handlers.get(handler.function).push(handler);
	}
	const types = new Types(compiler, arities, handlers);
	let changed = false;
	for (const fn of compiler.functions) {
		if (fn.generator || fn.fixedRegisters || fn.registers > REGISTER_LIMIT || !fn.instructions.some(instruction => creation(instruction, constants)) ||
			compiler.closedHelpers?.has(fieldsKey(compiler, fn))) continue;
		const arity = arities.get(fn.id) ?? 0;
		// The fields of a record can be records as well. They follow in the next round.
		for (let round = 0; round < ROUNDS; round++) {
			let records = new FunctionRecords(compiler, fn, arity, handlers.get(fn.id) ?? []);
			if (records.groups.some(group => !records.isSettled(group, types.of(fn))) && types.prove() && fn.instructions !== records.code)
				records = new FunctionRecords(compiler, fn, arity, handlers.get(fn.id) ?? []);
			records.groups = records.groups.filter(group => records.fits(group, types.of(fn)));
			if (!records.groups.length) break;
			records.replace(types);
			handlers.set(fn.id, tidy(compiler, fn, arity, records.handlers));
			fn.recordFields = fn.foldsCopies = changed = true;
		}
	}
	return changed;
}
