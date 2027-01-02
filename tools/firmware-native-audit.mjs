// SilicTS host-side native helper audit. Project license not selected.
// The IR identifies sites. The ELF independently identifies retained functions
// and direct call edges after inlining. Neither set measures execution frequency.
import { emittedFunction } from './aot-lowering.mjs';
import { gapReason, gapReasons } from './firmware-gap-reasons.mjs';
import { linkedHardwareLoops } from './firmware-hardware-loops.mjs';
import { checkHardwareLoops, collectTransfers } from './firmware-xtensa-transfers.mjs';
import { collectRiscvTransfers } from './firmware-riscv-transfers.mjs';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const helperReportFile = 'application.helpers.json';
const generated = /^uvm_aot_(fn|scalar_adapter|scalar_kernel)_(\d+)(?:_\w+)?$/;
const helper = name => /^uvm_(?:aot_|machine_|kernel_|str_|sref_|sview_|fnv1a)/.test(name) && !generated.test(emittedFunction(name));

// These are the obligations at a boundary, not proof that the compiler
// cannot discharge them. Leave unclassified Value operations visible.
function classify(name) {
	const op = name.replace(/^uvm_aot_/, '');
	if (/^uvm_machine_/.test(name)) return ['native', 'Native floating-point library'];
	if (/^(?:checkpoint|tick|account|call_depth(?:_trap)?|attend|panic|throw|catch)$/.test(op))
		return ['control', 'Checkpoint, depth limit or exceptional control flow'];
	if (/^(?:abi2_\d+|gpio_\w+|serial_\w+|clock_i64|monotonic_us|date_now|log(?:_error)?|native_call)$/.test(op))
		return ['boundary', 'Platform interaction or native binding'];
	if (/^(?:try_|is_undefined|closure_function|tag_test|function_test|unbox|register_initialized|condition)/.test(op))
		return ['guarded', 'NG6', 'Tag, shape or presence test'];
	if (/window|packed_mix|list_pair_room|cursor_numbers|table_rows|^private_i32_run$/.test(op))
		return ['guarded', 'NG7', 'Storage extent, layout or aliasing check'];
	if (/^(?:view_|buffer_|dataview_|seq|list_(?:table|function|capture)|map_|set_(?:new|add|has|delete|clear|size)|cursor_|iterator_|is_(?:map|set|iterator)|collection_callback|machine_length|number_pop)/.test(op))
		return ['managed', 'NG7', 'Sequence or collection operation through the runtime'];
	if (/^(?:await|async_|promise_|generator_|resume_pc|set_timer|clear_timer)/.test(op))
		return ['managed', 'NG8', 'Suspension, scheduling or resumption state'];
	if (/^json_/.test(op)) return ['managed', 'NG9', 'JSON input or output processing'];
	if (/^(?:collect_|release|forward_ref|uvm_sref_|uvm_kernel_free)/.test(op))
		return ['managed', 'NG10', 'Ownership, lifetime or collection boundary'];
	if (/^(?:uvm_|text|switch_string|strings_)/.test(op))
		return ['managed', 'NG5', 'String storage or comparison'];
	if (/^(?:add|sub|mul|div|mod|neg|not|eq|lt|le|math_\w+|primitive_\w+)$/.test(op))
		return ['managed', 'NG3', 'Arithmetic or comparison outside the native scalar path'];
	if (/^(?:value_op|value_scalar)$/.test(op))
		return ['managed', 'NG10', 'Generic value dispatch. Review the operation selector for this PC'];
	return ['managed', 'NG6', 'Value, frame or object operation. Inspect the signature and lifetime proof'];
}

function describe(name) {
	const [kind, first, second] = classify(name);
	return { kind, ...(second && { stage: first }), reason: second ?? first, linkedBytes: null };
}

function collectIr(llvm) {
	const bodies = {}, helpers = {};
	let body, facts, locals, label, pc;
	function reference(owner, name) {
		const item = helpers[name] ??= describe(name);
		if (owner.scalar && (item.stage || item.kind === 'boundary'))
			throw new Error('Scalar body ' + owner.symbol + ' references ' + name);
		return owner.calls[name] ??= { pcs: [], linkedOffsets: [] };
	}
	// Record why the call remains. A call without a reason keeps the pair open.
	function explain(site, name, args) {
		if (!helpers[name].stage) return;
		const reason = gapReason(name, args, facts, locals, label);
		if (!reason) { site.unexplained = (site.unexplained ?? 0) + 1; return; }
		(site.reasons ??= {})[reason] = (site.reasons[reason] ?? 0) + 1;
	}
	for (const raw of llvm.split('\n')) {
		if (/^\}/.test(raw)) { body = facts = locals = label = undefined; continue; }
		const registers = /^; silicts-registers (\S*)(?: (\S*))?\s*$/.exec(raw);
		if (registers) { [, facts, locals] = registers; continue; }
		const header = /^define\b[^@]*@([\w.$-]+)\(/.exec(raw);
		if (header) {
			const match = generated.exec(header[1]);
			body = undefined;
			pc = null;
			if (match) {
				const symbol = match[0];
				if (bodies[symbol]) throw new Error('Duplicate generated body ' + symbol);
				body = bodies[symbol] = { symbol, functionId: Number(match[2]), scalar: match[1] !== 'fn',
					calls: {}, linkedBytes: null, unresolvedTransfers: 0 };
			}
			continue;
		}
		if (!body) continue;
		label = /^([\w.$-]+):/.exec(raw)?.[1] ?? label;
		const marker = /^(?:pc_(\d+):|\s*; silicts-pc (\d+)\s*$)/.exec(raw);
		if (marker) pc = Number(marker[1] ?? marker[2]);
		if (/^(?:entry|invalid_resume|invalid_fallthrough|primitive_reload_trap|guard_fallback):|^\s*; silicts-internal\s*$/.test(raw))
			pc = null;
		if (!raw.includes('@')) continue;
		const code = raw.replace(/"[^"]*"|;.*/g, '');
		// Spilled call targets are only readable while no body can put a
		// function address into addressable memory (firmware-xtensa-transfers).
		const stored = /\bstore ptr @(uvm_\w+)/.exec(code)?.[1];
		if (stored && (helper(stored) || generated.test(stored)))
			throw new Error('Generated body ' + body.symbol + ' stores the function address ' + stored);
		for (const match of code.matchAll(/@(uvm_\w+)\b/g)) {
			const name = match[1];
			if (body.scalar && /^uvm_aot_fn_/.test(name)) throw new Error('Scalar body calls a frame entry ' + name);
			if (!helper(name)) continue;
			const site = reference(body, name);
			site.pcs.push(pc);
			const operands = /^\(([^()]*)\)/.exec(code.slice(match.index + match[0].length))?.[1] ?? '';
			explain(site, name, operands.split(',').slice(1)
				.map(operand => /^\s*i\d+ (-?\d+)$/.exec(operand)?.[1]).map(value => value === undefined ? null : Number(value)));
			if (name === 'uvm_aot_value_op' || name === 'uvm_aot_value_scalar') {
				// Operand two is the destination. Operand three selects the operation.
				const args = code.slice(match.index + match[0].length);
				const selector = /^\(ptr %ctx, i32 \d+, i32 (\d+),/.exec(args);
				(site.selectors ??= []).push(selector ? Number(selector[1]) : null);
			}
		}
	}
	return { bodies, helpers, linked(owner, name, offset) {
		if (owner.scalar && /^uvm_aot_fn_/.test(name)) throw new Error('Scalar body calls a frame entry ' + name);
		if (!helper(name)) return;
		const site = reference(owner, name);
		site.linkedOffsets.push(offset);
		// Inlined shared code brings calls that the module does not show.
		label = undefined;
		if (!site.pcs.length && !site.reasons && !site.unexplained) explain(site, name, []);
	} };
}

function unionBytes(ranges) {
	let end = 0, bytes = 0;
	for (const { start, stop } of ranges.sort((a, b) => a.start - b.start)) {
		bytes += Math.max(0, stop - Math.max(start, end));
		end = Math.max(end, stop);
	}
	return bytes;
}

// Bounded objdump requests avoid reading the entire IDF image or overflowing
// the host tool's output buffer. Resolve indirect windowed calls only
// when every incoming path proves the same target.
function inspectCalls(owners, targets, dump, linked, loopFunctions, riscv) {
	const transfers = riscv ? collectRiscvTransfers : collectTransfers;
	const ranges = [...owners.values()].sort((a, b) => a.start - b.start);
	for (let i = 0; i < ranges.length;) {
		let next = i + 1;
		const start = ranges[i].start;
		let stop = ranges[i].stop;
		while (next < ranges.length && ranges[next].stop <= start + 128 * 1024)
			stop = Math.max(stop, ranges[next++].stop);
		const lines = new Map();
		let index = i;
		const text = dump(start, stop);
		const architecture = /file format elf32-(littleriscv|xtensa-le)\b/.exec(text)?.[1];
		if (architecture && (architecture === 'littleriscv') !== riscv)
			throw new Error('Linked application architecture disagrees with the LLVM target');
		for (const line of text.split(/\r?\n/)) {
			const ins = /^\s*([\da-f]+):/i.exec(line);
			if (!ins) continue;
			const at = parseInt(ins[1], 16);
			while (index < next && at >= ranges[index].stop) index++;
			if (index === next || at < ranges[index].start) continue;
			if (!lines.has(index)) lines.set(index, []);
			lines.get(index).push(line);
		}
		for (let j = i; j < next; j++) {
			const range = ranges[j], { symbol } = range;
			if (!riscv && !loopFunctions.has(symbol) && checkHardwareLoops(lines.get(j) ?? [], symbol))
				throw new Error('Unrecorded hardware loop in ' + symbol);
			for (const { at, dest } of transfers(lines.get(j) ?? [], range.start, range.stop)) {
				const targetsAt = targets.get(dest);
				for (const body of range.bodies) {
					if (!targetsAt || targetsAt.size !== 1) {
						body.unresolvedTransfers++;
						(body.unresolvedOffsets ??= []).push(at - range.start);
						continue;
					}
					const [name] = targetsAt;
					linked(body, name, at - range.start);
				}
			}
		}
		i = next;
	}
}

// nm -C -S lists aliases separately. Count each byte once per category,
// and do not attribute an ambiguous target to either aliased helper.
// `loopFunctions` names the functions built with hardware loops, if any.
export function firmwareNativeAudit(llvm, symbols, dump, loopFunctions) {
	const { bodies, helpers, linked } = collectIr(llvm);
	const owners = new Map(), targets = new Map(), runtime = [], retained = [], placed = new Set();
	for (const line of symbols.split(/\r?\n/)) {
		const entry = /^\s*([\da-f]+)\s+(?:([\da-f]+)\s+)?[TtWw]\s+(.+?)\s*$/i.exec(line);
		if (!entry) continue;
		const name = entry[3], start = parseInt(entry[1], 16), bytes = parseInt(entry[2] ?? '0', 16);
		const stop = start + bytes;
		if (!targets.has(start)) targets.set(start, new Set());
		targets.get(start).add(name);
		if (/^<?uvm_runtime::/.test(name)) runtime.push({ start, stop });
		if (helper(name)) {
			retained.push({ start, stop });
			(helpers[name] ??= describe(name)).linkedBytes = bytes;
		}
		// Each specialized copy belongs to the body that it comes from.
		const source = emittedFunction(name);
		if (!generated.test(source)) continue;
		const body = bodies[source];
		if (!body || !bytes || bytes > 16 * 1024 * 1024 || placed.has(name))
			throw new Error('Missing, ambiguous or invalid generated body ' + name);
		placed.add(name);
		body.linkedBytes = (body.linkedBytes ?? 0) + bytes;
		if (!owners.has(start)) owners.set(start, { symbol: name, start, stop, bodies: [] });
		const owner = owners.get(start);
		owner.stop = Math.max(owner.stop, stop);
		if (!owner.bodies.includes(body)) owner.bodies.push(body);
	}
	if (!owners.size) throw new Error('No linked AOT bodies for native helper audit');
	const riscv = /^target triple = "riscv32-/m.test(llvm);
	if (riscv && loopFunctions?.length) throw new Error('Xtensa hardware loops cannot target RISC-V');
	inspectCalls(owners, targets, dump, linked, new Set(loopFunctions), riscv);
	const totals = { generatedBytes: unionBytes([...owners.values()]), helperBytes: unionBytes(retained),
		rustRuntimeBytes: unionBytes(runtime), irGapSites: 0, unexplainedIrSites: 0, linkedGapSites: 0, unexplainedGapSites: 0, unresolvedTransfers: 0 };
	const reasons = {}, unexplained = {};
	for (const body of Object.values(bodies)) {
		for (const [name, refs] of Object.entries(body.calls)) {
			// Calls that appear only after linking are not IR sites.
			if (!helpers[name].stage || !refs.pcs.length) continue;
			totals.irGapSites += refs.pcs.length;
			totals.unexplainedIrSites += refs.unexplained ?? 0;
			for (const [reason, count] of Object.entries(refs.reasons ?? {})) {
				const [code] = reason.split(' ');
				reasons[code] = (reasons[code] ?? 0) + count;
			}
		}
	}
	// A folded alias shares exactly one set of physical transfers.
	for (const body of new Set([...owners.values()].map(owner => owner.bodies[0]))) {
		totals.unresolvedTransfers += body.unresolvedTransfers;
		for (const [name, refs] of Object.entries(body.calls)) {
			const count = refs.linkedOffsets.length;
			if (!helpers[name].stage || !count) continue;
			totals.linkedGapSites += count;
			// The linked copies of one IR call are indistinguishable, so one
			// open call leaves every linked call of the pair unexplained.
			if (!refs.unexplained) continue;
			totals.unexplainedGapSites += count;
			(unexplained[body.symbol] ??= {})[name] = count;
		}
	}
	return { version: 3, totals, irReasons: Object.fromEntries(Object.keys(gapReasons).filter(code => reasons[code]).map(code => [code, reasons[code]])), unexplained, ...(loopFunctions && { hardwareLoops: linkedHardwareLoops(loopFunctions, symbols, dump) }), helpers, bodies };
}

// The host invokes the same target tools during construction and verification.
export function inspectNativeAudit(llvm, elf, inspect, loopFunctions) {
	const symbols = inspect('nm', ['-C', '-S', '--defined-only', elf]);
	const audit = file => firmwareNativeAudit(llvm, symbols, (start, stop) => inspect('objdump', [
		'-d', '--no-show-raw-insn', '--start-address=0x' + start.toString(16),
		'--stop-address=0x' + stop.toString(16), file,
	]), loopFunctions);
	try {
		return audit(elf);
	} catch (error) {
		if (error.message !== 'Missing linked application disassembly' || /^target triple = "riscv32-/m.test(llvm)) throw error;
	}
	// Some mixed ESP-IDF/LLVM links mark application code as literal data
	// in .xt.prop. GNU objdump then prints addresses with no instructions,
	// even with -D. Retry the full audit using the original symbol ranges
	// and a temporary disassembly copy without that non-loadable metadata.
	const dir = mkdtempSync(join(tmpdir(), 'silicts-xtensa-'));
	const copy = join(dir, 'audit.elf');
	try {
		inspect('objcopy', ['--remove-section=.xt.prop', elf, copy]);
		return audit(copy);
	} finally {
		rmSync(copy, { force: true });
		rmdirSync(dir);
	}
}

export function nativeAuditSummary(report) {
	return { version: report.version, file: helperReportFile, ...report.totals,
		sha256: createHash('sha256').update(JSON.stringify(report) + '\n').digest('hex') };
}

export function validateNativeAudit(expected, report, saved) {
	const summary = nativeAuditSummary(report);
	if (!isDeepStrictEqual(expected, summary) || saved !== JSON.stringify(report) + '\n')
		throw new Error('Native helper audit differs from generated IR or linked firmware');
	return summary;
}
