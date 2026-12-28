// SilicTS automatic ESP32 application-thread stack allocation. Project license not selected.
// Native stack frames come from the optimized target object, never TS local counts.

const MAX_CALL_DEPTH = 32;
// Bit 31 of the opcode 41 operand marks a joined child. It can take over its
// caller's turn and restart the logical depth above the caller's native frame.
const joinedCall = /@uvm_aot_async_call\(ptr %ctx, i32 \d+, i32 (\d+),/g;
const joinsChild = llvm => [...llvm.matchAll(joinedCall)].some(match => Number(match[1]) >= 2 ** 31);
// Bit 30 marks a callee without an await. It uses the frame of a direct call.
const callsPlainBody = llvm => [...llvm.matchAll(joinedCall)].some(match => Number(match[1]) & 2 ** 30);
const MAX_STACK_BYTES = 128 * 1024;
const align = (value, boundary = 256) => Math.ceil(value / boundary) * boundary;

function range(bytes, offset, length, label) {
	if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > bytes.length) throw new Error(`Invalid stack metadata ${label}`);
	return bytes.subarray(offset, offset + length);
}
function stringAt(bytes, offset) {
	if (!Number.isInteger(offset) || offset < 0 || offset >= bytes.length) throw new Error('Invalid stack metadata string');
	const end = bytes.indexOf(0, offset);
	if (end < 0) throw new Error('Unterminated stack metadata string');
	return bytes.toString('utf8', offset, end);
}
function uleb(bytes, offset) {
	let value = 0, scale = 1;
	for (let index = 0; index < 5; index++) {
		if (offset >= bytes.length) throw new Error('Truncated stack-size value');
		const byte = bytes[offset++];
		value += (byte & 127) * scale;
		if (!(byte & 128)) return { value, offset };
		scale *= 128;
	}
	throw new Error('Oversized stack-size value');
}

/** Read LLVM .stack_sizes from a relocatable ELF32 little-endian Xtensa object. */
export function elfStackFrames(input) {
	const bytes = Buffer.from(input);
	if (bytes.length < 52 || bytes.readUInt32LE(0) !== 0x464c457f || bytes[4] !== 1 || bytes[5] !== 1 || bytes.readUInt16LE(18) !== 94) throw new Error('Stack analysis requires ELF32 little-endian Xtensa objects');
	const table = bytes.readUInt32LE(32), entrySize = bytes.readUInt16LE(46), count = bytes.readUInt16LE(48), namesIndex = bytes.readUInt16LE(50);
	if (entrySize !== 40 || !count || count > 65535 || namesIndex >= count) throw new Error('Invalid stack metadata section table');
	range(bytes, table, count * entrySize, 'section table');
	const sections = Array.from({ length: count }, (_, index) => {
		const base = table + index * entrySize;
		return { index, nameOffset: bytes.readUInt32LE(base), type: bytes.readUInt32LE(base + 4), offset: bytes.readUInt32LE(base + 16), size: bytes.readUInt32LE(base + 20), link: bytes.readUInt32LE(base + 24), info: bytes.readUInt32LE(base + 28), stride: bytes.readUInt32LE(base + 36) };
	});
	const sectionData = section => {
		if (!section) throw new Error('Invalid stack metadata section link');
		return range(bytes, section.offset, section.size, 'section');
	};
	const names = sectionData(sections[namesIndex]);
	for (const section of sections) section.name = stringAt(names, section.nameOffset);
	const symbol = (tableIndex, index) => {
		const tableSection = sections[tableIndex];
		if (tableSection?.type !== 2 || tableSection.stride !== 16 || tableSection.size % 16 || index >= tableSection.size / 16) throw new Error('Invalid stack metadata symbol');
		const record = range(sectionData(tableSection), index * 16, 16, 'symbol');
		const symbolName = stringAt(sectionData(sections[tableSection.link]), record.readUInt32LE(0));
		const sectionIndex = record.readUInt16LE(14);
		if (symbolName) return symbolName;
		if ((record[12] & 15) === 3 && sections[sectionIndex]) return sections[sectionIndex].name.replace(/^\.text\./, '');
		throw new Error('Stack metadata has no function identity');
	};
	const result = new Map();
	for (const stack of sections.filter(section => section.name === '.stack_sizes')) {
		const relocations = new Map();
		for (const relocation of sections.filter(section => section.info === stack.index && [4, 9].includes(section.type))) {
			const stride = relocation.type === 4 ? 12 : 8;
			if (relocation.stride !== stride || relocation.size % stride) throw new Error('Invalid stack metadata relocation');
			const data = sectionData(relocation);
			for (let offset = 0; offset < data.length; offset += stride) {
				const at = data.readUInt32LE(offset), info = data.readUInt32LE(offset + 4);
				if ((info & 255) !== 1 || relocations.has(at)) throw new Error('Unsupported stack metadata relocation');
				relocations.set(at, symbol(relocation.link, info >>> 8));
			}
		}
		const data = sectionData(stack);
		for (let offset = 0; offset < data.length;) {
			const name = relocations.get(offset);
			if (!name) throw new Error('Stack metadata is missing a function relocation');
			range(data, offset, 4, 'function address');
			const decoded = uleb(data, offset + 4);
			if (decoded.value > MAX_STACK_BYTES) throw new Error(`Native frame is too large for an application thread: ${name}`);
			result.set(name, Math.max(result.get(name) ?? 0, decoded.value));
			offset = decoded.offset;
		}
	}
	return result;
}

/** Rust static archives contain many ELF members and bookkeeping members. */
export function archiveStackFrames(input) {
	const bytes = Buffer.from(input);
	if (bytes.toString('ascii', 0, 8) !== '!<arch>\n') throw new Error('Stack analysis requires a regular static archive');
	const result = new Map();
	for (let offset = 8; offset < bytes.length;) {
		const header = range(bytes, offset, 60, 'archive header');
		if (header.toString('ascii', 58) !== '`\n') throw new Error('Invalid stack metadata archive header');
		const sizeText = header.toString('ascii', 48, 58).trim();
		if (!/^\d+$/.test(sizeText)) throw new Error('Invalid stack metadata archive size');
		const size = Number(sizeText), data = range(bytes, offset + 60, size, 'archive member');
		if (data.length >= 4 && data.readUInt32LE(0) === 0x464c457f) {
			for (const [name, frame] of elfStackFrames(data)) result.set(name, Math.max(result.get(name) ?? 0, frame));
		}
		offset += 60 + size + (size % 2);
	}
	return result;
}

// Scalar kernels form a verified, nonrecursive DAG. Small bodies disappear
// into callers, but a reused private fastcc body can keep a physical frame.
// Walking even inlined definitions preserves edges to their shared children.
// A scalar path cannot call a managed function, so charge its largest chain
// once above the managed path, never at every level of managed recursion.
function scalarStackBytes(llvm, frames) {
	// Even when every private kernel was inlined the exported adapter can
	// retain a measured frame for runtime callback entry.
	// Power-of-two scaling calls these leaf functions only from application
	// bodies. They cannot overlap a scalar-kernel call or another scale.
	let maximum = 0;
	for (const [name, size] of frames)
		if (/^uvm_aot_scale_slow_(?:mul|div)(?:[.$]|$)/.test(name)) maximum = Math.max(maximum, size);
	if (!llvm.includes('@uvm_aot_scalar_')) return maximum;
	const bodies = new Map(), costs = new Map(), visiting = new Set();
	for (const [, symbol, body] of llvm.matchAll(/^define\b[^\n]*?@(uvm_aot_scalar_(?:adapter|kernel)_\d+)\([^\n]*\)[^\n{]*\{([\s\S]*?)^\}/gm))
		bodies.set(symbol, body);
	function cost(symbol) {
		if (costs.has(symbol)) return costs.get(symbol);
		if (visiting.has(symbol) || !bodies.has(symbol) || visiting.size > 8)
			throw new Error('Invalid generated scalar stack path for ' + symbol);
		visiting.add(symbol);
		let child = 0;
		for (const [, callee] of bodies.get(symbol).matchAll(/\bcall\s+(?:fastcc\s+)?\w+\s+@(uvm_aot_scalar_kernel_\d+)\(/g))
			child = Math.max(child, cost(callee));
		visiting.delete(symbol);
		const size = (frames.get(symbol) ?? 0) + child;
		costs.set(symbol, size);
		return size;
	}
	for (const symbol of bodies.keys()) maximum = Math.max(maximum, cost(symbol));
	return maximum;
}

// The table of function values names a small function for each target that
// takes its scalars as native arguments. Its frame stays below the body.
function closureAdapterBytes(llvm, frames) {
	let maximum = 0;
	for (const [, symbol] of llvm.matchAll(/^define internal i32 @(uvm_aot_fn_\d+_closure)\(/gm)) {
		if (!frames.has(symbol)) throw new Error(`Missing target stack frame for ${symbol}`);
		maximum = Math.max(maximum, frames.get(symbol));
	}
	return maximum;
}

function applicationFunctions(llvm, frames, mode) {
	// Source maps and strict floating-point lowering append !dbg/strictfp (and
	// LLVM attribute groups) between the parameter list and opening brace. They
	// do not change frame identity; omitting those definitions loses call edges.
	const definitions = new Map();
	for (const match of llvm.matchAll(/^define[ \t]+(?:internal[ \t]+)?i32[ \t]+@(uvm_aot_fn_(\d+)(?:_[A-Za-z0-9_]+)?)\([^\n]*\)[^\n{]*\{([\s\S]*?)^\}/gm)) {
		if (definitions.has(match[1])) throw new Error(`Duplicate generated application function ${match[1]}`);
		definitions.set(match[1], { id: Number(match[2]), body: match[3] });
	}
	// Fail closed if a future emitter uses a signature this bounded parser does
	// not understand, rather than silently leaving it out of the stack graph.
	for (const match of llvm.matchAll(/^define\b[^\n]*@(uvm_aot_fn_\d+(?:_[A-Za-z0-9_]+)?)\(/gm)) {
		if (!definitions.has(match[1])) throw new Error(`Unsupported generated application definition ${match[1]}`);
	}
	// A specialized copy of a private body keeps its name before a dot.
	const copies = new Map();
	for (const [symbol, size] of frames) {
		const own = /^(uvm_aot_fn_\d+_body)\./.exec(symbol)?.[1];
		if (own) copies.set(own, Math.max(copies.get(own) ?? 0, size));
	}
	const frameOf = symbol => Math.max(frames.get(symbol) ?? 0, copies.get(symbol) ?? 0);
	const result = [];
	// A direct call enters the private body of its callee. The managed entry of
	// that callee adds its own frame, and a direct-only function has none.
	const isBody = symbol => symbol.endsWith('_body');
	const entries = [...definitions].filter(([name, { id }]) => name === `uvm_aot_fn_${id}`
		|| isBody(name) && !definitions.has(`uvm_aot_fn_${id}`))
		.sort(([, left], [, right]) => left.id - right.id);
	for (const [name, { id }] of entries) {
		// LLVM can inline a private body. Its frame is then part of the caller.
		if (id !== result.length || !frames.has(name) && !isBody(name)) throw new Error(`Missing or unordered target stack frame for ${name}`);
		const calls = new Set(); let indirect = false;
		const visit = (symbol, active = new Set()) => {
			if (active.has(symbol)) throw new Error('Recursive native scalar implementation helper');
			const definition = definitions.get(symbol);
			if (!definition || definition.id !== id) throw new Error(`Missing native scalar implementation ${symbol}`);
			const body = definition.body, next = new Set([...active, symbol]);
			for (const call of body.matchAll(/\bcall\s+i32\s+@uvm_aot_fn_(\d+)(_body)?\(/g))
				if (!call[2] || isBody(symbol) || Number(call[1]) !== id) calls.add(Number(call[1]));
			// perform::<55> returns directly from json_schema or value_operation.
			// Accessors and user callbacks have their own invoke edges. Only the
			// interpreter needs the conservative graph for erased instructions.
			indirect ||= /\bcall\s+i32\s+@uvm_aot_(?:invoke\w*|async_call|promise_new|promise_op|generator_call|generator_resume)\(/.test(body)
				|| (mode === 'vm' && /\bcall\s+i32\s+@uvm_aot_value_op\(/.test(body));
			const helpers = [...body.matchAll(/\bcall\s+i32\s+@(uvm_aot_fn_\d+_[A-Za-z0-9_]+)\(/g)].map(call => call[1])
				.filter(helper => !isBody(helper) || symbol === `uvm_aot_fn_${id}` && helper === symbol + '_body');
			// At low optimization the wrapper and selected implementation both have
			// frames. When LLVM inlines a helper, its frame is already in the caller.
			// Always traverse its IR to retain the logical application's call edges.
			return frameOf(symbol) + Math.max(0, ...helpers.map(helper => visit(helper, next)));
		};
		const frameBytes = visit(name);
		// Indirect functions, methods, accessors and async callbacks can enter any
		// verified function. A conservative candidate set never misses captures.
		result.push({ id, frameBytes, calls: [...calls], indirect });
	}
	if (!result.length || result.length > 65535 || result.some(fn => fn.calls.some(id => id >= result.length))) throw new Error('Invalid generated application call graph for stack analysis');
	return result;
}

// Only count methods on the audited owners. In particular, words(), room()
// and publish() also occur in unrelated SDK and runtime modules. Allow
// legacy and v0 Rust names and take the largest emitted instance per method.
function scalarAllocationBytes(runtimeFrames, emplace = false) {
	const sizes = new Map();
	const method = /^(?:_ZN|_RNv\w{1,64}_)11uvm_runtime(9execution|6values|5typed4heap)(?:NtB[a-zA-Z0-9]{0,12}_)?(7Machine|8Registry|4Heap|5Batch|6Totals|3Raw)(\d{1,2})([a-z_]{1,32})(?:17h[a-f0-9]{1,16}E)?(?:\.llvm\.\d{1,20})?$/;
	for (const [symbol, bytes] of runtimeFrames) {
		const match = symbol.match(method);
		if (!match || Number(match[3]) !== match[4].length) continue;
		const key = match[1] + match[2] + '.' + match[4];
		sizes.set(key, Math.max(sizes.get(key) ?? 0, bytes));
	}
	const machine = name => sizes.get('9execution7Machine.' + name) ?? 0;
	const registry = name => sizes.get('6values8Registry.' + name) ?? 0;
	const batch = name => sizes.get('5typed4heap5Batch.' + name) ?? 0;
	// Finding a block, writing its header and naming a slot never overlap.
	// A single record skips the batch and goes straight to its block.
	const raw = name => sizes.get('5typed4heap3Raw.' + name) ?? 0;
	const block = Math.max((sizes.get('5typed4heap6Totals.block') ?? 0) + raw('new'), raw('publish'));
	const page = batch('page') + block;
	const reserve = (sizes.get('5typed4heap4Heap.reserve_for') ?? 0) +
		Math.max(block, batch('take') + Math.max(page, batch('slot')));
	// room can call check_growth, which can refresh the storage total.
	// Quota checking finishes before the body is reserved. The first
	// attempt, slow retry and final register assignment are alternatives.
	const quota = registry('reserve_struct_quota') + registry('room') + registry('check_growth') +
		registry('storage_bytes') + registry('scan_storage_bytes');
	if (emplace === 'run') return (runtimeFrames.get('uvm_aot_try_emplace_run') ?? 0) + machine('try_emplace_run') +
		registry('try_emplace_run') + (sizes.get('5typed4heap4Heap.try_emplace_run') ?? 0) + Math.max(page, batch('slot'));
	if (emplace) return (runtimeFrames.get('uvm_aot_try_emplace_scalar') ?? 0) + machine('try_emplace_scalar') +
		registry('try_reserve_bounded_struct') + reserve;
	return (runtimeFrames.get('uvm_aot_alloc_scalar') ?? 0) + machine('alloc_scalar') + Math.max(
		registry('try_reserve_bounded_struct') + reserve,
		registry('reserve_native_struct') + Math.max(quota, reserve),
		machine('assign') + machine('assignment_slot'));
}

// These helpers finish before entering another application frame, or run
// after that frame unwinds. A borrowed window may take either the real call
// or a guarded projection. Count the largest live chain once, including
// helpers outlined by rustc, without charging heap slots to the task stack.
function callHelperPaths(llvm, runtimeFrames, mode, indirect) {
	const frames = new Map();
	// Match the method component in both legacy and v0 Rust symbols.
	// In particular finish_call_scalar can itself call finish_call.
	for (const [symbol, bytes] of runtimeFrames) {
		const execution = symbol.includes('execution') && (symbol.includes('Machine') || symbol.includes('frame_arena'));
		const continuation = symbol.includes('async_state') || (symbol.includes('aot') && symbol.includes('await_general'))
			|| (symbol.includes('uvm_runtime') && symbol.includes('Function') && symbol.includes('release_'));
		if (!execution && !continuation && !(symbol.includes('values') && symbol.includes('sequence'))) continue;
		for (const name of symbol.match(/[a-z_]+/g)) frames.set(name, Math.max(frames.get(name) ?? 0, bytes));
	}
	const size = name => frames.get(name) ?? 0;
	const checks = size('checked_arguments') + size('checked_roots');
	const assign = size('assign') + size('assignment_slot');
	const publish = size('publish_argument') + Math.max(size('transfer_value') + size('assignment_slot'), size('copy_owner'), assign);
	const finish = size('finish_call') + size('complete_frame') + Math.max(size('leave'), publish);
	const read = operation => size('try_selected_read') + Math.max(checks, size('projection_fits'), assign, size(operation));
	// A suspended callee unwinds before the owner resumes it. Include
	// the largest live await chain once, never once per caller depth.
	const pack = size('try_pack') + size('try_words');
	const release = size('release_at_suspension') + size('release_suspended');
	const dense = size('park_dense_pair') + Math.max(release, size('enqueue_await'),
		size('register_dense_pair') + Math.max(size('register_private_parent'), size('commit_private_wait')));
	const parked = Math.max(size('async_value'), size('park_general_await')) + Math.max(size('detach_await'), size('pack_child') + pack,
		size('suspend') + Math.max(size('dense'), pack), size('enqueue_await'), size('release_suspended'));
	// Leaving the first turn unwinds before the resumed owner is checked.
	const advance = size('advance_await') + Math.max(size('check_resumed_owner'),
		size('leave_first_turn') + size('park_taken_parent') + release);
	const resume = size('continue_await') + advance;
	const finishReady = size('finish_ready_await') + resume;
	// Lone owners advance directly. Repeats and shared/masked discards
	// are alternatives. Queue admission unwinds before the continuation.
	const transition = size('consume_scalar_transition') + size('consume_ready_await') + size('has_ready_microtask');
	const handover = size('take_parent_turn') + size('take_turn') + size('has_ready_microtask');
	const repeat = size('consume_repeated_discard') + Math.max(transition, size('advance_stable_pair_wide'));
	const discard = size('resume_discard_await') + Math.max(advance, handover,
		size('continue_repeated_discard') + Math.max(repeat, resume),
		size('resume_shared_or_masked_discard') + Math.max(transition, finishReady));
	const immediate = size('resume_ready_await') + Math.max(finishReady, repeat, handover,
		size('consume_immediate') + size('has_ready_microtask'));
	// Paired and ordinary sites probe once, before entering await_general.
	const probe = size('await_repeat_fast') + Math.max(size('refresh_repeat_window'), size('admit_repeat'),
		size('copy_repeat_result'), size('advance_stable_pair_wide'));
	const payload = size('await_with_payload') + size('async_operation') + Math.max(immediate, parked, dense);
	const awaitCost = Math.max(probe, size('await_general') + Math.max(
		size('decline_before_turn'), size('perform') + Math.max(discard, payload)));
	const helpers = {
		await: awaitCost,
		// A value operation may allocate or throw, but has unwound before
		// another application frame starts. Include its full temporary path.
		value_op: size('perform') + Math.max(size('value_operation'), size('json_schema')),
		// A miss in the direct entry falls through to the same operation.
		property_get: size('property_get') + Math.max(size('value_operation'), size('own_field'), size('commit_scalar') + assign),
		property_get_scalar: size('property_get') + Math.max(size('value_operation'), size('own_field'), size('commit_scalar') + assign),
		property_set: size('property_set') + Math.max(size('value_operation'), size('store_own_field') + assign),
		prepare_call: size('prepare_call') + size('push_frame') + Math.max(checks, size('enter_window')),
		// Longer storage, the text quota and a stop request are alternatives.
		open_call: size('open_call') + Math.max(size('admit_strings'), size('leave_shared'),
			size('reserve_frame') + size('reserve') + size('grow'), size('checkpoint'), finish),
		own_arguments: size('own_arguments') + size('own_argument'),
		close_call: size('close_call') + size('leave_call') + size('leave_shared'),
		// A declined call has unwound before the general one starts.
		open_closure: size('open_closure') + Math.max(size('share_callback'),
			size('reserve_frame') + size('reserve') + size('grow')),
		close_closure: size('close_closure') + Math.max(size('end_closure') + finish, size('leave_call') + size('leave_shared'),
			size('string_headroom'), assign, publish),
		// The callee has left its frame before the caller stores the result.
		close_value: size('close_value') + Math.max(size('leave_call') + size('leave_shared'), assign, publish),
		finish_call: finish,
		finish_call_discard: finish,
		finish_call_scalar: size('finish_call_scalar') + finish,
		release: size('release_slots'),
		forward_ref: size('forward_ref') + Math.max(size('checked_roots'), size('projection_fits'), publish),
		try_length_call: size('try_length_call') + read('length'),
		try_field_call: size('try_field_call') + read('checked_field'),
	};
	const paths = {};
	if (mode === 'vm') {
		paths.prepare_call = helpers.prepare_call;
		paths.finish_call = finish;
	} else {
		if (/\bcall\s+ptr\s+@uvm_aot_alloc_scalar\(/.test(llvm)) paths.alloc_scalar = scalarAllocationBytes(runtimeFrames);
		if (/\bcall\s+ptr\s+@uvm_aot_try_emplace_scalar\(/.test(llvm))
			paths.try_emplace_scalar = scalarAllocationBytes(runtimeFrames, true);
		if (/\bcall\s+ptr\s+@uvm_aot_try_emplace_run\(/.test(llvm))
			paths.try_emplace_run = scalarAllocationBytes(runtimeFrames, 'run');
		for (const [, name] of llvm.matchAll(/\bcall\s+(?:void|i32|ptr)\s+@uvm_aot_(\w+)\(/g)) {
			if (Object.hasOwn(helpers, name)) paths[name] = helpers[name] + (runtimeFrames.get('uvm_aot_' + name) ?? 0);
		}
	}
	if (mode === 'aot' && callsPlainBody(llvm)) {
		paths.async_call = Math.max(helpers.prepare_call, size('finish_async_call') + finish);
	}
	if (indirect) {
		// call_inputs itself stays live across the child. Only the temporary
		// argument setup, scalar attempt and register restoration go here.
		paths.callback = Math.max(size('enter_callback') + size('enter') + size('enter_window'),
			size('call_registers') + size('fill_call_registers'), size('leave'),
			size('try_scalar_inputs') + size('try_large_scalar_call') + size('invoke_scalar_kernel'));
	}
	return paths;
}

/**
 * Automatic allocation policy, not a proof for arbitrary third-party C code.
 * Worker imports are restricted to the audited thread/clock runtime. The
 * runtime reserve covers its native helpers, scheduler and pthread entry;
 * managed call transitions have a separate per-depth reserve. Unknown external
 * native bindings must not be enabled for workers without a stack contract.
 */
export function firmwareThreadStacks({ llvm, object, runtimeArchive, mode = 'aot' }) {
	if (!['aot', 'vm'].includes(mode)) throw new Error('Invalid thread stack execution mode');
	const frames = elfStackFrames(object), functions = applicationFunctions(llvm, frames, mode);
	const runtimeFrames = archiveStackFrames(runtimeArchive);
	if (!runtimeFrames.size) throw new Error('Rust target stack metadata is missing; thread firmware requires -Z emit-stack-sizes');
	const runtimeFrameMaximum = [...runtimeFrames.values()].reduce((maximum, bytes) => Math.max(maximum, bytes), 0);
	// Reserve is intentionally conservative, independent of optimization-specific
	// inlining decisions in the Rust/IDF runtime. Target metadata can increase it.
	// Include each separately emitted Machine trampoline family once, taking
	// the largest monomorphization. Inlined helpers are already charged to their
	// caller's emitted frame. ABI/window spill allowance is additional. A fully
	// inlined/unknown toolchain shape retains the conservative internal fallback.
	const trampolines = ['perform', 'async_operation', 'async_value', ...(mode === 'vm' ? ['value_operation'] : []), 'promise_operation',
		'invoke_values', 'invoke_receiver', 'call_values', 'run_current', 'async_call', 'generator_operation',
		'generator_create', 'generator_resume', 'generator_run', ...(mode === 'vm' ? ['interpret'] : [])];
	// A callback can retain invoke_inputs and call_inputs together, even
	// with a borrowed argument window. generator_step retains its caller
	// until generator_run returns. None of these is just argument setup.
	const retained = [...trampolines, 'invoke_inputs', 'call_inputs', 'generator_step'];
	const transitionFrames = Object.fromEntries(retained.map(name => [name, 0]));
	let abiFrame = 0;
	for (const [symbol, bytes] of runtimeFrames) {
		if (/^uvm_aot_(?:invoke\w*|async_call|promise_new|promise_op|generator_call|generator_resume)$/.test(symbol)
			|| (mode === 'vm' && symbol === 'uvm_aot_value_op')) abiFrame = Math.max(abiFrame, bytes);
		if (!symbol.includes('Machine') || !symbol.includes('execution')) continue;
		for (const name of retained) if (symbol.includes(name)) transitionFrames[name] = Math.max(transitionFrames[name], bytes);
	}
	// Each call of a function value can take the general path instead, so the
	// larger of the two lies between any two frames.
	const adapterBytes = mode === 'aot' ? closureAdapterBytes(llvm, frames) : 0;
	const measuredTransition = abiFrame + Object.values(transitionFrames).reduce((sum, bytes) => sum + bytes, 0);
	// Xtensa frames are 16-byte aligned. Only the whole allocated stack needs
	// coarse allocation rounding; doing that at every call depth wastes RAM.
	const known = abiFrame || trampolines.some(name => transitionFrames[name]);
	const transitionReserveBytes = align(Math.max(known ? 1024 : 2048, measuredTransition + 128, adapterBytes), 16);
	const indirect = functions.some(fn => fn.indirect);
	const callPaths = callHelperPaths(llvm, runtimeFrames, mode, indirect);
	const runtimeReserveBytes = align(24576 + Math.max(runtimeFrameMaximum, ...Object.values(callPaths)));
	const callDepth = MAX_CALL_DEPTH + Number(mode === 'aot' && joinsChild(llvm));
	let applicationBytes;
	if (mode === 'vm') {
		// Opcode 33 recursively enters interpret. AOT may erase that edge
		// by projection or scalar inlining, so bound even direct paths by
		// the VM depth limit. Each indirect transition already includes one
		// interpreter frame when its metadata was available.
		const frame = transitionFrames.interpret || 2048;
		const edge = indirect ? Math.max(frame, transitionReserveBytes) : frame;
		applicationBytes = frame + (callDepth - 1) * edge;
	} else {
		let costs = functions.map(fn => fn.frameBytes);
		for (let depth = 1; depth < callDepth; depth++) {
			const largest = Math.max(...costs);
			costs = functions.map(fn => fn.frameBytes + (fn.indirect
				? largest + transitionReserveBytes
				: fn.calls.length ? Math.max(...fn.calls.map(id => costs[id])) : 0));
		}
		applicationBytes = Math.max(...costs);
	}
	// At thread entry async jobs may resume functions outside the entry's direct
	// call graph. Reserve the maximum candidate path for every worker context.
	const scalarPathBytes = mode === 'aot' ? scalarStackBytes(llvm, frames) : 0;
	const maximumPathBytes = applicationBytes + scalarPathBytes;
	const allocationBytes = align((runtimeReserveBytes + maximumPathBytes) * 1.125);
	if (allocationBytes > MAX_STACK_BYTES) throw new Error(`Automatically calculated thread stack ${allocationBytes} exceeds the ${MAX_STACK_BYTES}-byte per-thread limit`);
	return {
		format: 'silicts-thread-stacks-v1', mode, analysis: 'target-frames-with-bounded-calls-and-runtime-reserve',
		maxCallDepth: callDepth, transitionReserveBytes, transitionFrames, abiFrame, runtimeReserveBytes, runtimeFrameMaximum, callPaths,
		runtimeMetadataFunctions: runtimeFrames.size, maximumPathBytes, scalarPathBytes, marginPercent: 12.5,
		allocationBytes, maxStackBytes: MAX_STACK_BYTES, memory: 'internal',
		functions: functions.map(fn => ({ id: fn.id, frameBytes: fn.frameBytes, indirect: fn.indirect, stackBytes: allocationBytes })),
	};
}

export function firmwareThreadStackHeader(plan) {
	if (plan?.format !== 'silicts-thread-stacks-v1' || !Array.isArray(plan.functions) || !plan.functions.length) throw new Error('Invalid generated thread stack plan');
	for (const [index, fn] of plan.functions.entries()) if (fn.id !== index || !Number.isSafeInteger(fn.stackBytes) || fn.stackBytes < 4096 || fn.stackBytes > MAX_STACK_BYTES || fn.stackBytes % 256) throw new Error('Invalid generated thread stack allocation');
	return `/* SilicTS generated thread stacks; application code has no stack-size option. */\n#pragma once\n#include <stdint.h>\n#define UVM_THREAD_FUNCTION_COUNT ${plan.functions.length}U\nstatic const uint32_t uvm_thread_stack_bytes[] = { ${plan.functions.map(fn => `${fn.stackBytes}U`).join(', ')} };\n`;
}
