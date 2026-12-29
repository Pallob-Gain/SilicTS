// SilicTS final executable reachability. Project license not yet selected.
import ts from 'typescript';
import { OP } from './opcodes.mjs';
import { isProjectedCatchStatement } from './exception-types.mjs';

// Follow the same declarations and build-time branches as emission.
// A discarded reference must not keep a capture, prototype or class table
// live. A disabled write cannot change the targets of compiled calls.
export function compiledNode(compiler, node) {
	while (node && ts.isIfStatement(node)) {
		const selected = compiler.typeFlow?.selectedBranches.get(node);
		if (selected === undefined) break;
		node = selected;
	}
	// The checker's synthetic catch initializer never constructs a runtime record.
	if (node && !isProjectedCatchStatement(node) && !compiler.statics?.reads?.has(node) &&
		!compiler.unusedClassMembers?.has(node) && !compiler.unusedClasses?.has(node) &&
		!compiler.unusedModuleValues?.has(node)) return node;
}

const functionOperand = new Set([OP.CALL, OP.ASYNC_CALL, OP.GENERATOR_CALL, OP.CLOSURE]);

/** The function that an instruction names, if any. */
export const namedFunction = ([op, , b, c]) => functionOperand.has(op) ? b :
	op === OP.FUNCTION_TEST ? c : op === OP.CLOSURE_CAPTURE ? c & 0xffff : undefined;

function renumberFunction(ins, ids) {
	const id = ids.get(namedFunction(ins));
	if (id === undefined) return;
	if (functionOperand.has(ins[0])) ins[2] = id;
	else ins[3] = ins[0] === OP.FUNCTION_TEST ? id : (ins[3] & 0xffff0000 | id) >>> 0;
}

// A call may have been inlined or replaced by a loop after its callee
// was queued. Call sites and the arity table are not proof of a live body.
// All VM, GUI and device entry points must participate before renumbering.
export function pruneLoweredProgram(program) {
	if (!program.prune) return;
	const roots = [program.bindings, program.events, program.propertyBindings, program.dataCallbacks].flat();
	const callbacks = [
		...roots.map(entry => [entry, 'fn']),
		...(program.application.uarts ?? []).flatMap(port => [[port, 'onReadable'], [port, 'onData']]),
		...program.application.gpios.map(pin => [pin, 'onChange']),
	];
	const live = new Set([program.startup]);
	const imports = new Set();
	for (const [entry, field] of callbacks) if (entry[field] != null) live.add(entry[field]);
	// Set iterators visit appended entries, including recursively reachable closures.
	for (const id of live) {
		for (const ins of program.functions[id].instructions) {
			const target = namedFunction(ins);
			if (target !== undefined) live.add(target);
			else if (ins[0] === OP.NATIVE_CALL) imports.add(ins[2]);
		}
	}
	if (live.size === program.functions.length && imports.size === program.nativeImports.length) {
		// Lowering can replace a literal (implicit returns, widget placeholders)
		// without eliminating its function. Leave intact pools in their original order.
		const used = new Uint8Array(program.constants.length);
		const mark = index => { used[index] = 1; return index; };
		relocateConstants(program, mark, (table, operand) => { mark(table); return mark(operand); });
		if (used.includes(0)) rebuildConstants(program);
		return;
	}

	const functions = program.functions.filter(fn => live.has(fn.id));
	const ids = new Map(functions.map((fn, id) => [fn.id, id]));
	program.startup = ids.get(program.startup);
	for (const [entry, field] of callbacks) if (entry[field] != null) entry[field] = ids.get(entry[field]);
	program.callables = program.callables.filter(entry => live.has(entry.fn));
	for (const entry of program.callables) entry.fn = ids.get(entry.fn);
	program.handlers = program.handlers.filter(entry => live.has(entry.function));
	for (const entry of program.handlers) entry.function = ids.get(entry.function);
	const positions = new Map();
	for (const fn of functions) {
		const source = program.sourceMap.positions.get(fn.id);
		fn.id = ids.get(fn.id);
		if (source) positions.set(fn.id, source);
		for (const ins of fn.instructions) renumberFunction(ins, ids);
	}
	program.sourceMap.positions = positions;
	program.functions = functions;
	if (imports.size !== program.nativeImports.length) {
		const indices = new Map();
		program.nativeImports = program.nativeImports.filter((_, i) => {
			if (!imports.has(i)) return false;
			indices.set(i, indices.size);
			return true;
		});
		for (const fn of functions) for (const ins of fn.instructions)
			if (ins[0] === OP.NATIVE_CALL) ins[2] = indices.get(ins[2]);
	}
	rebuildConstants(program);
}

/** Let a copy of an instruction follow its switch table when the program is pruned, and its source call. It keeps the facts about its object and the mark of a prototype read. Returns the copy. */
export function followTable(program, instruction, copy) {
	const table = program.switchTableLoads?.get(instruction), site = program.callbackSites?.get(instruction);
	if (table !== undefined) program.switchTableLoads.set(copy, table);
	for (const facts of [program.presentValues, program.commonLoads]) if (facts?.has(instruction)) facts.set(copy, facts.get(instruction));
	if (site) program.callbackSites.set(copy, site);
	if (program.prototypeReads?.has(instruction)) program.prototypeReads.add(copy);
	return copy;
}

// Relocate only package indices. A user numeric literal can have precisely
// the same value as a table ID or field slot and must keep its value.
function rebuildConstants(program) {
	const old = program.constants;
	program.constants = [];
	program.constantIds.clear();
	const ids = new Map();
	const relocate = index => {
		if (!ids.has(index)) ids.set(index, program.constant(old[index]));
		return ids.get(index);
	};
	relocateConstants(program, relocate, table => program.constant({ primitive: 3, bits: String(relocate(table)) }));
}

function relocateConstants(program, relocate, tableOperand) {
	for (const state of program.states) {
		state.name = relocate(state.name);
		state.initial = relocate(state.initial);
	}
	for (const widget of program.widgets) widget.text = relocate(widget.text);
	for (const fn of program.functions) {
		fn.name = relocate(fn.name);
		for (const ins of fn.instructions) {
			const table = program.switchTableLoads?.get(ins);
			if (table !== undefined) {
				ins[2] = tableOperand(table, ins[2]);
				// The program can be pruned again.
				program.switchTableLoads.set(ins, relocate(table));
			} else if (ins[0] === OP.CONST || ins[0] === OP.STRUCT_NEW) {
				ins[2] = relocate(ins[2]);
			} else if (ins[0] === OP.FIELD_GET || ins[0] === OP.FIELD_SET) {
				ins[3] = (ins[3] & 0xffff0000) | relocate(ins[3] & 0xffff);
			}
		}
	}
}
