// SilicTS integer loop versions: A/B switch, coverage report and IR checks.
// Project license not selected.
//
// Integer loop versions live in the unlimited-budget fast bodies of the typed ABI
// IR: fast-only bodies (fixed firmware and fixed-shape hosts) and the fast
// body of dual desktop builds; --no-integer-loops removes them from both.
// uvm-aot --emit-loop-report writes a silicts-loop-coverage-v1 report for
// fast-only IR. Builders record its summary; verification compares the
// emitted IR with a --no-integer-loops control build of the same package
// (docs/spec/aot-abi-v9.md, "Integer loop versions"). These checks read LLVM
// text only; they never run code.

import { TYPED_AOT_ABI_VERSION } from './aot-lowering.mjs';
import { open } from 'node:fs/promises';

export const LOOP_REPORT_FORMAT = 'silicts-loop-coverage-v1';
const CLASSES = ['static', 'guarded', 'rejected'];
const SUMMARY_KEYS = ['static', 'guarded', 'rejected', 'duplicatedInstructions'];

/**
 * The board A/B switch. An explicit option (true/false or on/off) wins over
 * UVM_AOT_INTEGER_LOOPS; integer loops are on unless the variable is 0.
 */
export function integerLoopsEnabled(option, env = process.env) {
	if (option !== undefined) {
		if (option === true || option === 'on') return true;
		if (option === false || option === 'off') return false;
		throw new Error('--integer-loops must be on or off');
	}
	const value = env.UVM_AOT_INTEGER_LOOPS;
	if (value === undefined || value === '' || value === '1') return true;
	if (value === '0') return false;
	throw new Error('UVM_AOT_INTEGER_LOOPS must be 0 or 1');
}

/**
 * uvm-aot arguments. Versions exist in the typed ABI fast bodies (fast-only and
 * dual); the coverage report only for fast-only IR (`fixed`).
 */
export function integerLoopArgs({ report, enabled = true, fixed = false } = {}) {
	if (typeof enabled !== 'boolean') throw new Error('integerLoops must be a boolean');
	if (report !== undefined && !fixed)
		throw new Error(`The integer loop report needs fast-only ABI v${TYPED_AOT_ABI_VERSION} lowering (--fixed-shape or fixed firmware)`);
	return [...(report === undefined ? [] : ['--emit-loop-report', report]), ...(enabled ? [] : ['--no-integer-loops'])];
}

function count(value, what) {
	if (!Number.isInteger(value) || value < 0) throw new Error(`Invalid integer loop report ${what}`);
	return value;
}

/** The emitter header (ABI and program fingerprint) without loading a large IR file. */
export async function readLlvmHeader(path) {
	const handle = await open(path, 'r');
	try {
		const { buffer, bytesRead } = await handle.read(Buffer.alloc(256), 0, 256, 0);
		return buffer.toString('utf8', 0, bytesRead);
	} finally { await handle.close(); }
}

/** The program fingerprint written by uvm-aot in the IR header. */
export function llvmFingerprint(llvm) {
	return /^; AOT ABI \d+, program fingerprint ([0-9a-f]{16})\./m.exec(llvm)?.[1];
}

/**
 * Parses a coverage report and checks its internal consistency. With `llvm`,
 * the report must describe that program; with `enabled`, the A/B selection.
 */
export function readLoopReport(text, { llvm, enabled } = {}) {
	const report = typeof text === 'string' ? JSON.parse(text) : text;
	if (report?.format !== LOOP_REPORT_FORMAT) throw new Error('Unknown integer loop report format');
	if (typeof report.integerLoops !== 'boolean' || typeof report.specialized !== 'boolean')
		throw new Error('Invalid integer loop report flags');
	if (!/^[0-9a-f]{16}$/.test(report.fingerprint ?? '')) throw new Error('Invalid integer loop report fingerprint');
	if (llvm !== undefined && llvmFingerprint(llvm) !== report.fingerprint)
		throw new Error('Integer loop report describes a different program than the IR');
	if (enabled !== undefined && report.integerLoops !== enabled)
		throw new Error('Integer loop report disagrees with the selected integer loop switch');
	if (!Array.isArray(report.functions) || typeof report.summary !== 'object' || report.summary === null)
		throw new Error('Invalid integer loop report structure');
	const totals = { static: 0, guarded: 0, rejected: 0, duplicatedInstructions: 0 };
	const ids = new Set();
	for (const fn of report.functions) {
		count(fn?.id, 'function id');
		if (ids.has(fn.id)) throw new Error(`Integer loop report repeats function ${fn.id}`);
		ids.add(fn.id);
		if (typeof fn.name !== 'string' || !Array.isArray(fn.nests)) throw new Error(`Invalid integer loop report for function ${fn.id}`);
		let previous = -1;
		for (const nest of fn.nests) {
			if (!CLASSES.includes(nest?.class)) throw new Error(`Invalid integer loop class in function ${fn.id}`);
			count(nest.header, 'nest header');
			count(nest.end, 'nest end');
			if (nest.end <= nest.header) throw new Error(`Invalid integer loop nest ${nest.header}-${nest.end} in function ${fn.id}`);
			totals[nest.class]++;
			if (nest.class === 'rejected') {
				count(nest.pc, 'rejection pc');
				if (typeof nest.reason !== 'string' || !/^[a-z0-9-]+$/.test(nest.reason)) throw new Error(`Invalid integer loop rejection in function ${fn.id}`);
				if (!report.integerLoops && nest.reason !== 'disabled')
					throw new Error('Disabled integer loops must reject every nest as disabled');
				continue;
			}
			if (!report.integerLoops) throw new Error('Disabled integer loops reported a versioned nest');
			// Versioned root nests never overlap; rejected roots may list their children.
			if (nest.header <= previous) throw new Error(`Overlapping integer loop versions in function ${fn.id}`);
			previous = nest.end;
			count(nest.duplicated, 'duplicated instructions');
			if (!Array.isArray(nest.loops) || !nest.loops.length || !Array.isArray(nest.shadows) || !Array.isArray(nest.guard))
				throw new Error(`Invalid integer loop version in function ${fn.id}`);
			for (const shadow of nest.shadows)
				if (!/^r\d+:i(?:32|64)$/.test(shadow)) throw new Error(`Invalid integer shadow ${shadow} in function ${fn.id}`);
			if (nest.class === 'static' && (nest.duplicated !== 0 || nest.guard.length))
				throw new Error(`A static integer nest must have no guard and no duplicate (function ${fn.id})`);
			if (nest.class === 'guarded' && (nest.duplicated === 0 || !(nest.guard.length || nest.leaves?.length)))
				throw new Error(`A guarded integer nest must have a guard and a binary64 fallback (function ${fn.id})`);
			totals.duplicatedInstructions += nest.duplicated;
		}
	}
	for (const key of SUMMARY_KEYS)
		if (report.summary[key] !== totals[key]) throw new Error(`Integer loop report summary disagrees with its nests (${key})`);
	return report;
}

/** The manifest entry: the A/B selection and the report totals. */
export function integerLoopSummary(report) {
	return { enabled: report.integerLoops, ...Object.fromEntries(SUMMARY_KEYS.map(key => [key, report.summary[key]])) };
}

/** Builder report: one line per function with loops, first reason per rejected nest. */
export function formatLoopReport(report) {
	const { summary } = report;
	const lines = [`Integer loops ${report.integerLoops ? 'enabled' : 'disabled (control build)'}${report.specialized ? '' : ', unspecialized fallback'}: ` +
		`${summary.static} static, ${summary.guarded} guarded, ${summary.rejected} rejected nests; ${summary.duplicatedInstructions} duplicated instructions`];
	const reasons = new Map();
	for (const fn of report.functions) {
		const parts = fn.nests.map(nest => {
			if (nest.class === 'rejected') {
				reasons.set(nest.reason, (reasons.get(nest.reason) ?? 0) + 1);
				return `rejected ${nest.header}-${nest.end}: ${nest.reason} at pc ${nest.pc}`;
			}
			const facts = nest.class === 'guarded' ? ` guard [${nest.leaves.join(', ')}], ${nest.conditions} conditions, ${nest.duplicated} duplicated` : '';
			return `${nest.class} ${nest.header}-${nest.end} (${nest.shadows.length} integer locals${facts})`;
		});
		if (parts.length) lines.push(`  ${fn.name} (fn ${fn.id}): ${parts.join('; ')}`);
	}
	if (reasons.size) lines.push('  rejection reasons: ' + [...reasons].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([reason, n]) => `${reason} ${n}`).join(', '));
	return lines.join('\n');
}

/**
 * Splits emitted IR into the blocks of the binary64 lowering and those that
 * integer loop versions add: preheader guards (`ng1_pre_<header>`), and the
 * integer copies of guarded nests (`ng1_init_<header>`, blocks with the `.i`
 * suffix) with their exit stubs (`ng1_x<header>_<pc>`). A static nest is
 * rewritten in place and keeps its block labels, so it stays in `binary64`.
 */
export function splitIntegerVersions(llvm) {
	const parts = { binary64: [], preheaders: [], copies: [] };
	let into = parts.binary64;
	for (const line of llvm.split('\n')) {
		const label = /^([\w.$-]+):/.exec(line)?.[1];
		if (label) into = /^ng1_pre_\d+$/.test(label) ? parts.preheaders : /^ng1_|\.i$/.test(label) ? parts.copies : parts.binary64;
		else if (/^(?:\}|define\b)/.test(line)) into = parts.binary64;
		into.push(line);
	}
	return { binary64: parts.binary64.join('\n'), preheaders: parts.preheaders.join('\n'), copies: parts.copies.join('\n') };
}

/** Removes the source-map annotations tools/aot-debug.mjs adds to emitted IR. */
export function stripLlvmDebug(llvm) {
	return llvm.split('\n').filter(line => !line.startsWith('!'))
		.map(line => line.replace(/, !dbg !\d+(\r?)$/, '$1').replace(/ !dbg !\d+ \{(\r?)$/, ' {$1')).join('\n');
}

// Function definitions by symbol: linkage text before the name, and the body.
function definitions(llvm) {
	const result = new Map();
	for (const chunk of llvm.split(/^(?=define\b)/m)) {
		const header = /^define\b([^@\n]*)@([\w.$-]+)\(/.exec(chunk);
		if (!header) continue;
		const end = chunk.search(/^\}\r?$/m);
		if (end < 0) throw new Error(`Unterminated LLVM function ${header[2]}`);
		result.set(header[2], { linkage: header[1], text: chunk.slice(0, end + 1) });
	}
	return result;
}

function declarations(llvm) {
	return new Set([...llvm.matchAll(/^declare\b[^@\n]*@([\w.$-]+)\(/gm)].map(match => match[1]));
}

const FORBIDDEN = /@(?:uvm_aot_tick|uvm_aot_fast_enabled|uvm_aot_enter_strict|uvm_aot_try_get_\w+|uvm_aot_fn_\d+_(?:strict|fast|budgeted))\b/;
// The only helper a preheader guard may call: the read-only view query of a
// window(r, kinds) leaf (docs/spec/aot-abi-v9.md, "Integer loop versions").
const GUARD_QUERY = 'uvm_aot_byte_window';
const windowLeaves = nest => (nest.leaves ?? []).filter(leaf => /^window\(/.test(leaf)).length;

// Splits the preheader blocks (ng1_pre_<header>) from the rest of a body and
// counts their window queries. A preheader calls nothing else.
function preheaders(text, owner, id) {
	const queries = new Map(), rest = [];
	let header;
	for (const line of text.split('\n')) {
		const label = /^([\w.$-]+):/.exec(line);
		if (label) header = /^ng1_pre_(\d+)$/.exec(label[1])?.[1];
		if (header === undefined) { rest.push(line); continue; }
		for (const callee of calls(line)) {
			if (callee !== GUARD_QUERY) throw new Error(`Integer loop preheader ${header} of ${owner.name} (fn ${id}) calls ${callee}`);
			queries.set(Number(header), (queries.get(Number(header)) ?? 0) + 1);
		}
	}
	return { queries, rest: rest.join('\n') };
}

function calls(text) {
	return new Set([...text.matchAll(/\bcall\b[^@\n]*@([\w.$-]+)\(/g)].map(match => match[1]));
}

// NG3 fixed reads have two ABI forms. Account for a rewritten call as
// the original reader only after proving the same source register, PC,
// selector, receiver, flags and output. Match each source use at most once.
function versionCalls(text, original, owner) {
	const call = /\bcall\b[^@\n]*@uvm_aot_(?:view_read|dataview_get|sequence_read)(?:_number)?\(/;
	if (!call.test(text) && !call.test(original)) return calls(text);
	const shape = /^%(producer|numeric)_(\d+)(\.i)? = call i32 @(uvm_aot_(?:view_read|dataview_get|sequence_read))(_number)?\(ptr %ctx, i32 (\d+), (double|i64) %([\w.]+), i32 (\d+), ptr %produced_bits\)(?:, !.*)?$/;
	const expected = new Map();
	const fail = () => { throw new Error('Unverified integer index in ' + owner.name); };
	for (const line of original.split('\n')) {
		if (!call.test(line)) continue;
		const source = shape.exec(line.trim()) ?? fail();
		const pc = source[2];
		const nest = owner.nests.find(n => n.header <= Number(pc) && Number(pc) <= n.end);
		expected.set(pc, { source, nest });
		if (nest?.class === 'guarded') expected.set(pc + '.i', { source, nest });
	}
	const result = new Set();
	for (const line of text.split('\n')) {
		if (!call.test(line)) {
			for (const name of calls(line)) result.add(name);
			continue;
		}
		const [, role, pc, suffix = '', helper, number, receiver, type, arg, flags] = shape.exec(line.trim()) ?? fail();
		const key = pc + suffix;
		const { source, nest } = expected.get(key) ?? fail();
		expected.delete(key);
		if (role !== source[1] || helper !== source[4] || receiver !== source[6] || flags !== source[9]) fail();
		result.add(helper + (source[5] ?? ''));
		if (type === source[7] && arg === source[8] + suffix && number === source[5]) continue;
		// The sole alternate spelling is a verified Number shadow in the
		// integer copy. The guarded binary64 fallback must remain unchanged.
		if (!nest || suffix !== (nest.class === 'guarded' ? '.i' : '') || number || type !== 'i64'
			|| !source[5] || source[7] !== 'double' || source[8] !== 'index_arg_' + pc) fail();
		const narrow = arg === 'ng1_index_' + pc + suffix;
		const shadow = 'index_arg_' + pc + '.iv' + suffix;
		if (!narrow && arg !== shadow) fail();
		const kind = narrow ? 'i32' : 'i64';
		const load = original.match(new RegExp('%index_arg_' + pc + ' = load double, ptr %r(\\d+)\\b'));
		if (!load || !nest.shadows.includes('r' + load[1] + ':' + kind)
			|| !text.includes('%' + shadow + ' = load ' + kind + ', ptr %ng1_s' + nest.header + '_' + load[1] + '\n')
			|| narrow && !text.includes('%' + arg + ' = sext i32 %' + shadow + ' to i64\n')) fail();
	}
	if (expected.size) fail();
	return result;
}

// Checkpoints carry their function id and PC; position stores carry a PC.
function sites(text, fn, into = new Map()) {
	const add = key => into.set(key, (into.get(key) ?? 0) + 1);
	for (const [, id, pc] of text.matchAll(/@uvm_aot_checkpoint\(ptr %[\w.]+, i32 (\d+), i32 (\d+),/g)) add(`checkpoint ${id}:${pc}`);
	for (const [, pc] of text.matchAll(/\bstore i32 (\d+), ptr %[\w.]*position[\w.]*\b/g)) add(`position ${fn}:${pc}`);
	return into;
}

// Binary64 work by the soft-float helper it becomes on Xtensa. An integer
// version may keep none of `excluded` per iteration, and a `sitofp` only for
// each use the report counts under `conversions`.
const ORDERED = { olt: '__ltdf2', ult: '__ltdf2', ole: '__ledf2', ule: '__ledf2', ogt: '__gtdf2', ugt: '__gtdf2', oge: '__gedf2', uge: '__gedf2' };
const excluded = new Set(['__adddf3', '__subdf3', '__ltdf2', '__ledf2', '__gtdf2', '__gedf2']);
function binary64Kind(line) {
	let match = /= (fadd|fsub|fmul|fdiv|frem) (?:[a-z]+ )*double\b/.exec(line) ?? /@llvm\.experimental\.constrained\.(fadd|fsub|fmul|fdiv|frem)\.f64\(/.exec(line);
	if (match) return { fadd: '__adddf3', fsub: '__subdf3', fmul: '__muldf3', fdiv: '__divdf3', frem: 'fmod' }[match[1]];
	match = /= fcmp (?:[a-z]+ )*([a-z]+) double\b/.exec(line) ?? /@llvm\.experimental\.constrained\.fcmps?\.f64\([^)]*metadata !"([a-z]+)"/.exec(line);
	if (match) return ORDERED[match[1]] ?? '__eqdf2';
	if (/= sitofp i32 [^\n]* to double\b|@llvm\.experimental\.constrained\.sitofp\.f64\.i32\(/.test(line)) return '__floatsidf';
	return undefined;
}

// The blocks that lie on a cycle, from the successors of each block.
function cyclicBlocks(successors) {
	// Iterative Tarjan: native bodies can hold thousands of blocks.
	const index = new Map(), low = new Map(), stack = [], onStack = new Set(), cyclic = new Set();
	let next = 0;
	for (const root of successors.keys()) {
		if (index.has(root)) continue;
		const work = [[root, [...successors.get(root)]]];
		index.set(root, next); low.set(root, next++); stack.push(root); onStack.add(root);
		while (work.length) {
			const [node, pending] = work[work.length - 1];
			if (pending.length) {
				const target = pending.pop();
				if (!successors.has(target)) continue;
				if (!index.has(target)) {
					index.set(target, next); low.set(target, next++); stack.push(target); onStack.add(target);
					work.push([target, [...successors.get(target)]]);
				} else if (onStack.has(target)) low.set(node, Math.min(low.get(node), index.get(target)));
				continue;
			}
			work.pop();
			if (work.length) low.set(work[work.length - 1][0], Math.min(low.get(work[work.length - 1][0]), low.get(node)));
			if (low.get(node) !== index.get(node)) continue;
			const component = [];
			let member;
			do { member = stack.pop(); onStack.delete(member); component.push(member); } while (member !== node);
			if (component.length > 1 || successors.get(node).has(node)) for (const item of component) cyclic.add(item);
		}
	}
	return cyclic;
}

// Per-iteration binary64 operations: helper name and source PC, located like
// tools/aot-debug.mjs does, for instructions in blocks that lie on a cycle
// inside one of the nests. The way out of a nest runs once for each run of the
// nest, also when another loop contains the nest.
function loopBinary64(text, ranges) {
	const successors = new Map([['', new Set()]]), pcs = new Map([['', new Set()]]), operations = [];
	let pc, block = '';
	for (const line of text.split('\n')) {
		const label = /^([\w.$-]+):/.exec(line);
		if (label) {
			block = label[1];
			successors.set(block, new Set());
			pcs.set(block, new Set());
			const numbered = PC_LABEL.exec(line);
			if (numbered) pc = Number(numbered[1]);
			continue;
		}
		const marker = /^\s*; silicts-pc (\d+)\s*$/.exec(line);
		if (marker) pc = Number(marker[1]);
		if (/^\s*; silicts-internal\s*$/.test(line)) pc = undefined;
		if (pc !== undefined) pcs.get(block).add(pc);
		for (const [, target] of line.matchAll(/\blabel %([\w.$-]+)/g)) successors.get(block).add(target);
		const kind = binary64Kind(line);
		if (kind && pc !== undefined) operations.push({ kind, pc, block });
	}
	return ranges.flatMap(([from, to]) => {
		const inside = at => at >= from && at <= to;
		// A block without a PC, such as the entry of a handler, belongs to every nest.
		const cyclic = cyclicBlocks(new Map([...successors].filter(([name]) => !pcs.get(name).size || [...pcs.get(name)].some(inside))));
		return operations.filter(item => inside(item.pc) && cyclic.has(item.block));
	});
}
// A source PC block label, with or without a per-version suffix (pc_12_int).
const PC_LABEL = /^pc_(\d+)(?:[._][\w.$-]*)?:/;

// Counted builds add K to %pending. Reader-free firmware subtracts K
// from %left. In either case sum the same K per source PC.
function charges(text, into = new Map()) {
	let pc;
	const updates = new Map();
	for (const line of text.split('\n')) {
		const label = PC_LABEL.exec(line);
		if (label) pc = Number(label[1]);
		const marker = /^\s*; silicts-pc (\d+)\s*$/.exec(line);
		if (marker) pc = Number(marker[1]);
		if (/^\s*; silicts-internal\s*$/.test(line)) pc = undefined;
		const charge = /^\s*(%[\w.]+) = (add|sub) (?:nuw |nsw )*i32 %[\w.]+, (\d+)\b/.exec(line);
		if (charge) updates.set(charge[1], { pc, op: charge[2], value: Number(charge[3]) });
		const store = /^\s*store i32 (%[\w.]+), ptr %(pending|left)\b/.exec(line);
		const update = store && updates.get(store[1]);
		if (update && update.op !== (store[2] === 'left' ? 'sub' : 'add'))
			throw new Error('Integer loop instruction charge uses the wrong direction');
		if (update && update.pc !== undefined) into.set(update.pc, (into.get(update.pc) ?? 0) + update.value);
	}
	return into;
}
const tally = (operations, ranges, filter = () => true) => operations.filter(({ kind, pc }) => filter(kind) &&
	pc !== undefined && ranges.some(([from, to]) => pc >= from && pc <= to)).length;

/**
 * Checks integer loop versions in `llvm` against `control`, the same package
 * emitted with --no-integer-loops (both without debug annotations):
 * - functions without a versioned nest are unchanged, and no helper is added;
 * - a versioned function calls no helper its control body does not call and
 *   retains no tick, budget dispatch, strict copy or speculative read; only a
 *   guarded nest's preheader block may add uvm_aot_byte_window, once per
 *   window leaf of its guard, and a preheader calls nothing else;
 * - an indexed read can use the same operation's exact i64 entry only
 *   when its index comes from the corresponding verified integer shadow;
 * - every checkpoint and position store of a guarded nest appears once per
 *   version with its original function id and PC, and none appears elsewhere;
 * - each version of a nest charges the same instructions at the same PCs;
 * - per iteration, that is on a cycle inside the nest, the integer versions
 *   use no binary64 add, subtract or ordered comparison (__adddf3, __subdf3,
 *   __ltdf2, __ledf2, __gtdf2, __gedf2 on Xtensa), convert to binary64 (__floatsidf) only for the
 *   report's `conversions`, and hold fewer binary64 operations in all than
 *   the binary64 loops they replace.
 * An optional internal `uvm_aot_intloop_<function>_<header>` definition is
 * accepted only for a versioned nest, called only from its registered body.
 */
export function validateIntegerLoopIr({ llvm, control, report }) {
	const versionedDefs = definitions(llvm), controlDefs = definitions(control);
	const versioned = new Map();
	if (report.integerLoops && report.specialized) {
		for (const fn of report.functions) {
			const nests = fn.nests.filter(nest => nest.class !== 'rejected');
			if (nests.length) versioned.set(fn.id, { name: fn.name, nests });
		}
	}
	const helpers = declarations(control);
	const queried = [...versioned.values()].some(owner => owner.nests.some(nest => nest.class === 'guarded' && windowLeaves(nest) > 0));
	for (const name of declarations(llvm))
		if (!name.startsWith('llvm.') && !helpers.has(name) && !(name === GUARD_QUERY && queried))
			throw new Error(`Integer loop versions declared a new helper ${name}`);
	// A function that a direct call enters runs in its private body.
	const running = id => controlDefs.has(`uvm_aot_fn_${id}_body`) ? `uvm_aot_fn_${id}_body` : `uvm_aot_fn_${id}`;
	const outlined = new Map();
	for (const [name, definition] of versionedDefs) {
		if (controlDefs.has(name)) continue;
		const match = /^uvm_aot_intloop_(\d+)_(\d+)$/.exec(name);
		const owner = match && versioned.get(Number(match[1]));
		if (!owner?.nests.some(nest => nest.header === Number(match[2])))
			throw new Error(`Unexpected LLVM function ${name} in an integer loop build`);
		if (!/\b(?:internal|private)\b/.test(definition.linkage)) throw new Error(`Integer loop version ${name} must not be exported`);
		for (const [caller, other] of versionedDefs)
			if (caller !== name && caller !== running(match[1]) && other.text.includes(`@${name}`))
				throw new Error(`Integer loop version ${name} is used outside its registered body`);
		if (!versionedDefs.get(running(match[1]))?.text.includes(`@${name}(`))
			throw new Error(`Integer loop version ${name} is not called from its registered body`);
		outlined.set(name, Number(match[1]));
	}
	const stats = [];
	for (const [name, definition] of controlDefs) {
		const current = versionedDefs.get(name);
		if (!current) throw new Error(`Integer loop build is missing LLVM function ${name}`);
		const id = Number(/^uvm_aot_fn_(\d+)(?:_body)?$/.exec(name)?.[1] ?? -1);
		const owner = name === running(id) ? versioned.get(id) : undefined;
		if (!owner) {
			if (current.text !== definition.text) throw new Error(`LLVM function ${name} has no integer loop version but differs from its control`);
			continue;
		}
		const parts = [current.text, ...[...outlined].filter(([, fn]) => fn === id).map(([symbol]) => versionedDefs.get(symbol).text)];
		const text = parts.join('\n');
		const forbidden = FORBIDDEN.exec(text);
		if (forbidden) throw new Error(`Integer loop version of ${owner.name} (fn ${id}) uses ${forbidden[0]}`);
		// Each guarded nest's preheader may query each of its window leaves once.
		const { queries, rest } = preheaders(text, owner, id);
		for (const [header, used] of queries) {
			const nest = owner.nests.find(item => item.header === header);
			if (nest?.class !== 'guarded' || used > windowLeaves(nest))
				throw new Error(`Integer loop preheader ${header} of ${owner.name} (fn ${id}) makes ${used} window queries for ${nest ? windowLeaves(nest) : 0} window leaves`);
		}
		const allowed = calls(definition.text);
		for (const callee of versionCalls(rest, definition.text, owner))
			if (!allowed.has(callee) && !callee.startsWith('llvm.') && !outlined.has(callee))
				throw new Error(`Integer loop version of ${owner.name} (fn ${id}) calls ${callee}, which its binary64 code does not`);
		const guarded = owner.nests.filter(nest => nest.class === 'guarded').map(nest => [nest.header, nest.end]);
		const before = sites(definition.text, id), after = new Map();
		for (const part of parts) sites(part, id, after);
		for (const key of new Set([...before.keys(), ...after.keys()])) {
			const pc = Number(key.split(':')[1]);
			const copies = guarded.some(([from, to]) => pc >= from && pc <= to) ? 2 : 1;
			if ((after.get(key) ?? 0) !== (before.get(key) ?? 0) * copies)
				throw new Error(`Integer loop version of ${owner.name} (fn ${id}) changed ${key.split(' ')[0]} sites at pc ${pc}: ${after.get(key) ?? 0} instead of ${(before.get(key) ?? 0) * copies}`);
		}
		const ranges = owner.nests.map(nest => [nest.header, nest.end]);
		const charged = charges(definition.text), recharged = new Map();
		for (const part of parts) charges(part, recharged);
		// The guard charges nothing: outside the nests every PC keeps its charges.
		const inside = pc => owner.nests.some(nest => pc >= nest.header && pc <= nest.end);
		for (const pc of new Set([...charged.keys(), ...recharged.keys()]))
			if (!inside(pc) && charged.get(pc) !== recharged.get(pc))
				throw new Error(`Integer loop version of ${owner.name} (fn ${id}) changed the charges at pc ${pc} outside its nests`);
		for (const nest of owner.nests) {
			const sum = map => [...map].filter(([pc]) => pc >= nest.header && pc <= nest.end).reduce((total, [, value]) => total + value, 0);
			const expected = sum(charged) * (nest.class === 'guarded' ? 2 : 1);
			if (sum(recharged) !== expected)
				throw new Error(`Integer loop version of ${owner.name} (fn ${id}) charges ${sum(recharged)} instructions in nest ${nest.header}-${nest.end} instead of ${expected}`);
		}
		const control64 = loopBinary64(definition.text, ranges), current64 = parts.flatMap(part => loopBinary64(part, ranges));
		// The integer copies: everything in a nest beyond its unchanged fallback.
		const integer = filter => tally(current64, ranges, filter) - tally(control64, guarded, filter);
		for (const helper of excluded) {
			const extra = integer(kind => kind === helper);
			if (extra > 0) throw new Error(`Integer loop version of ${owner.name} (fn ${id}) keeps ${extra} ${helper} per iteration`);
		}
		const conversions = owner.nests.reduce((sum, nest) => sum + count(nest.conversions ?? 0, 'conversions'), 0);
		const converted = integer(kind => kind === '__floatsidf');
		if (converted > conversions)
			throw new Error(`Integer loop version of ${owner.name} (fn ${id}) converts ${converted} values per iteration; the report allows ${conversions}`);
		const replaced = tally(control64, ranges, kind => kind !== '__floatsidf');
		const remaining = integer(kind => kind !== '__floatsidf');
		if (replaced > 0 ? remaining >= replaced : remaining > 0)
			throw new Error(`Integer loop version of ${owner.name} (fn ${id}) keeps ${remaining} of ${replaced} binary64 operations per iteration`);
		stats.push({ id, name: owner.name, nests: owner.nests.length, binary64Replaced: replaced, binary64Remaining: remaining, conversions: converted });
	}
	return { functions: stats, outlined: outlined.size };
}

/**
 * verify-firmware entry. Every fast-only typed firmware carries the record
 * (`required`); others must carry no integer version. The linked IR and the
 * report must equal, byte for byte, the host emitter's re-emission (`emitted`)
 * of the verified package with the recorded switch, which covers every guard,
 * charge, call and report field. The manifest summary must agree with the
 * report, and the policy checks against the control build still apply.
 */
export const INTEGER_LOOP_MARKERS = /ng1_pre_|ng1_init_|%ng1_s/;
export function validateFirmwareIntegerLoops(summary, { report, llvm, control, emitted, required = false }) {
	if (summary === undefined) {
		if (required) throw new Error(`Fast-only ABI v${TYPED_AOT_ABI_VERSION} firmware requires an integerLoops record; rebuild the firmware`);
		if (typeof llvm === 'string' && INTEGER_LOOP_MARKERS.test(llvm))
			throw new Error('application.ll contains integer loop versions without an integerLoops record');
		return undefined;
	}
	if (typeof summary !== 'object' || summary === null || typeof summary.enabled !== 'boolean' ||
		Object.keys(summary).length !== SUMMARY_KEYS.length + 1 || SUMMARY_KEYS.some(key => !Number.isInteger(summary[key])))
		throw new Error('Invalid firmware integer loop manifest');
	const parsed = readLoopReport(report, { llvm, enabled: summary.enabled });
	if (JSON.stringify(integerLoopSummary(parsed)) !== JSON.stringify(summary))
		throw new Error('Firmware integer loop manifest disagrees with application.loops.json');
	if (typeof emitted?.llvm !== 'string' || typeof emitted.report !== 'string')
		throw new Error('Firmware integer loop verification requires a re-emission of the verified package');
	if (emitted.report !== report) throw new Error('application.loops.json differs from the host emitter\'s re-emission of the verified package');
	if (emitted.llvm !== llvm) throw new Error('application.ll differs from the host emitter\'s re-emission of the verified package');
	const checked = validateIntegerLoopIr({ llvm: stripLlvmDebug(llvm), control: stripLlvmDebug(control), report: parsed });
	return { ...summary, specialized: parsed.specialized, versionedFunctions: checked.functions.length, outlined: checked.outlined,
		binary64Replaced: checked.functions.reduce((sum, fn) => sum + fn.binary64Replaced, 0),
		binary64Remaining: checked.functions.reduce((sum, fn) => sum + fn.binary64Remaining, 0) };
}
