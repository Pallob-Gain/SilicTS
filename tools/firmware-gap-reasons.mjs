// SilicTS reasons for linked native support calls. Project license not selected.
// A reason follows from a call's constant operands, the register facts the
// verifier proved for its function and the registers that the emitted body
// keeps in native locals (`; silicts-registers` in the firmware IR, which
// verify-firmware re-emits). A missing proof is its own reason and names
// the registers. A call that no rule explains stays visible as unexplained.
export const gapReasons = Object.freeze({
	allocates: 'Creates managed storage',
	'checked-access': 'Checked path behind an inline access, for a record that left its compact layout, or the one read whose value a loop reuses',
	'checked-number': 'Checks a conversion or a divisor that no proof covers',
	frame: 'Enters or leaves a runtime-owned frame, or works on a proven scalar whose only copy is in one',
	'native-import': 'Platform interaction or native binding',
	'open-target': 'The call target is a value',
	ownership: 'Retains or releases a value proven to own storage',
	polls: 'Bounded checkpoint, instruction account, storage allowance or call depth',
	resolves: 'Finds the storage of a proven record once for the inline accesses that follow',
	'runtime-structure': 'Works on a collection, iterator or date, which has no register fact',
	'shared-native': 'Shared native code without managed operands',
	'shared-state': 'Moves a proven value through a captured cell or module slot',
	suspends: 'Suspension, scheduling or resumption state',
	text: 'Searches or reads proven text where an inline read of an ASCII character does not apply',
	traps: 'Reports a trap or an application exception',
	'unproven-kind': 'No proof of the value kind in the named registers',
	'unproven-layout': 'No proof of the storage layout or extent behind the named registers',
});

// Registers packed into an operand. A computed operand names no register.
const bits = (value, shift, mask) => Number.isInteger(value) ? value >>> shift & mask : NaN;
const slot = (value, offset = 0) => bits(value, 0, 0xffff) + offset;
const window = value => Number.isInteger(value) ? Array.from({ length: bits(value, 16, 0xff) }, (_, i) => slot(value, i)) : [NaN];
const released = (start, mask) => Array.from({ length: 32 }, (_, i) => i).filter(i => mask >>> i & 1).map(i => start + i);

const unary = operation => operation === 0 || operation === 6 || operation >= 15 && operation <= 20 || operation >= 26 && operation <= 36;

// Selectors whose result is new storage: buffers, copies, views and text
// (runtime/src/buffers.rs), objects, key lists, arrays and closed lists
// (runtime/src/values.rs).
const newBuffer = new Set([0, 1, 2, 9, 10, 15, 16, 17, 18, 28, 31, 34]);
const newValue = new Set([0, 4, 5, 212, 219]);
// Text methods. The first set returns new text or a list of it, the second
// a position, a character code or a Boolean.
const newText = new Set([65, 67, 68, 73, 74, 75, 76, 77, 78, 79, 237]);
const readsText = new Set([66, 69, 70, 71, 72, 236]);

// Each rule names the reason, the operands whose kind must be proven before it
// applies (`kinds`) and the receivers whose layout generated code would need
// (`layout`). A `value` that owns storage gives `ownership` and a proven scalar
// gives `frame`, except when both sides of a copy are proven scalars. The managed
// entry of a native body has no register facts and only leaves its frame (`entry`). With a
// `layout` the value is the one that a record access reads or stores.
const rules = [
	[/^(?:checkpoint|tick|account|call_depth|collect_if_due|list_pair_room2)$/, () => ({ reason: 'polls' })],
	[/^(?:throw|catch|panic|call_depth_trap|attend)$/, () => ({ reason: 'traps' })],
	[/^(?:abi2_\d+|gpio_\w+|serial_\w+|clock_i64|monotonic_us|date_now|log(?:_error)?|native_call)$/, () => ({ reason: 'native-import' })],
	[/^(?:move)$/, (dst, src) => ({ value: [src], target: dst })],
	[/^(?:const|set_primitive|set_number|set_bool)$/, dst => ({ value: [dst] })],
	[/^(?:return_counted|return)$/, value => ({ value: [value], entry: true })],
	[/^release$/, (start, mask) => ({ value: released(start, mask), reason: 'ownership' })],
	[/^forward_ref$/, () => ({ reason: 'ownership' })],
	[/^(?:enter(?:_slots|_scalars)?|read_scalars|prepare_call|open_call|own_arguments|close_call|close_value|open_closure|close_closure|save_turn|restore_turn|finish_call\w*|return_scalar_counted)$/, () => ({ reason: 'frame' })],
	[/^cell$/, () => ({ reason: 'allocates' })],
	[/^cell_get$/, dst => ({ kinds: [dst], reason: 'shared-state' })],
	[/^cell_view$/, () => ({ reason: 'shared-state' })],
	[/^cell_set$/, (cell, src) => ({ kinds: [src], reason: 'shared-state' })],
	[/^load_state$/, dst => ({ kinds: [dst], reason: 'shared-state' })],
	[/^store_state$/, src => ({ kinds: [src], reason: 'shared-state' })],
	[/^(?:closure|struct_new|alloc_scalar|place_scalar|place_record|place_fields|try_emplace_\w+|map_new|set_new|iterator_new|new_error|date_new|json_\w+|list_table|primitive_list_new|strings_grow|text|text_\w+)$/, () => ({ reason: 'allocates' })],
	[/^add$/, (dst, left, right) => ({ kinds: [left, right], text: [left, right], reason: 'allocates' })],
	[/^(?:sub|mul|div|mod|eq|lt|le)$/, (dst, left, right) => ({ kinds: [left, right] })],
	[/^(?:not|neg)$/, (dst, value) => ({ kinds: [value] })],
	[/^(?:condition|is_undefined|closure_function|register_initialized|unwrap|class_id)$/, value => ({ kinds: [value] })],
	[/^(?:unbox(?:_scalar)?|tag_test|function_test|closure_capture|is_error|error_\w+)$/, (dst, value) => ({ kinds: [value] })],
	[/^primitive_(?:op|scalar)$/, (dst, left, c) => ({ kinds: unary(c >>> 8 & 255) ? [left] : [left, c >>> 16],
		// CONVERT, DIV, MOD and TRUNC can trap.
		checks: [0, 4, 5, 17].includes(c >>> 8 & 255) })],
	[/^math_(?:imul|parse_int)$/, (dst, left, right) => ({ kinds: [left, right], reason: 'shared-native' })],
	[/^math_\w+$/, (dst, value) => ({ kinds: [value], reason: 'shared-native' })],
	[/^switch_string(?:_scalar)?$/, (dst, c) => ({ kinds: [slot(c)] })],
	[/^field_get(?:_scalar|_open)?$/, (dst, receiver) => ({ layout: [receiver], value: [slot(dst)] })],
	[/^field_set$/, (src, receiver) => ({ layout: [receiver], value: [src] })],
	[/^(?:property_get|property_get_scalar)$/, (dst, c) => ({ layout: [slot(c)], value: [slot(dst)] })],
	[/^property_set$/, (dst, c) => ({ layout: [slot(c)], value: [slot(c, 2)] })],
	[/^(?:record_view|scalar_field_slot|try_scalar_field)$/, receiver => ({ layout: [receiver], reason: 'resolves' })],
	[/^(?:try_field_call|try_length_call|try_property_(?:call|scalar))$/, (callee, dst, c) => ({ layout: [slot(c)], value: [slot(dst)] })],
	[/^(?:seq_(?:(?:get|at|op)(?:_scalar)?|get_open)|list_(?:function|capture))$/, (dst, receiver) => ({ layout: [receiver], read: true })],
	[/^(?:seq_set|seq_push_bits)$/, receiver => ({ layout: [receiver] })],
	[/^(?:sequence_read|view_read|dataview_get)(?:_number)?$/, receiver => ({ layout: [receiver] })],
	// Buffer.byteLength (19) also takes text.
	[/^(?:buffer_op|buffer_get_scalar)$/, (dst, selector, c) => newBuffer.has(selector) ? { reason: 'allocates' } : { layout: [slot(c)], read: selector === 19 }],
	[/^(?:view_\w+|dataview_\w+|machine_length_scalar|buffer_\w+|number_pop_or(?:_scalar)?)$/, (dst, c) => ({ layout: [slot(c)] })],
	[/^cursor_window$/, slots => ({ layout: [slot(slots)] })],
	[/^cursor_numbers$/, slots => ({ layout: [bits(slots, 0, 0xff)] })],
	[/^(?:cursor_row|table_rows)$/, flags => ({ layout: [bits(flags, 16, 0xff)] })],
	[/^private_i32_run$/, slots => ({ layout: [bits(slots, 0, 0x3ff)] })],
	[/^packed_windows$/, (src, dst) => ({ layout: [src, dst] })],
	[/^packed_mix$/, (left, right, dst) => ({ layout: [left, right, dst] })],
	[/window$/, receiver => ({ layout: [receiver] })],
	[/^(?:await|async_\w+|promise_\w+|generator_\w+|resume_pc|set_timer|clear_timer)$/, () => ({ reason: 'suspends' })],
	[/^(?:map_set|set_add|(?:map_get|map_has|set_has)_scalar)$/, (dst, c) => ({ kinds: [slot(c, 1)], reason: 'runtime-structure' })],
	[/^(?:map_(?:get|has|delete)|set_(?:has|delete))$/, (dst, receiver, key) => ({ kinds: [key], reason: 'runtime-structure' })],
	[/^(?:map|set|cursor|iterator|collection|date)_\w+$|^is_(?:map|set|iterator)$/, () => ({ reason: 'runtime-structure' })],
	[/^invoke\w*$/, () => ({ reason: 'open-target' })],
	[/^(?:value_op|value_scalar)$/, (dst, selector, c) => newValue.has(selector) ? { reason: 'allocates' }
		: { kinds: window(c), reason: newText.has(selector) ? 'allocates' : readsText.has(selector) ? 'text' : undefined }],
];
const native = [[/^uvm_(?:sref_\w+|str_(?:store|assign|follow|hold|get|set)|kernel_free)$/, 'ownership'], [/^uvm_(?:str_add|str_cut|str_integer|kernel_alloc\w*)$/, 'allocates'],
	[/^uvm_(?:machine_\w+|str_eq\w*|str_(?:is|find|fits|whole)|sview_\w+|fnv1a)$/, 'shared-native']];

/**
 * The reason for one call, such as 'ownership' or 'unproven-kind r3 r7', or
 * undefined. `args` holds the constant operands after the context, or null
 * for a computed one. `facts` has one character per register: a hexadecimal
 * scalar or string tag, `r` for a record and `.` without a proof. `locals`
 * has `n` for each register that the body keeps in a native local and `a` for
 * any other argument. `label` is the emitted block with the call.
 */
export function gapReason(name, args, facts = '', locals = '', label = '') {
	const op = /^uvm_aot_(\w+)$/.exec(name)?.[1];
	if (!op) return native.find(([pattern]) => pattern.test(name))?.[1];
	const rule = rules.find(([pattern]) => pattern.test(op));
	if (!rule) return;
	const { value, target, kinds = [], layout, read, text, reason, checks, entry } = rule[1](...args.map(arg => arg ?? NaN));
	const fact = register => facts[register];
	const missing = (code, registers) => code + [...new Set(registers)].map(register => ' r' + register).join('');
	if (layout) {
		const open = layout.filter(register => fact(register) === '.');
		if (open.length) return missing('unproven-layout', open);
		if (read && layout.every(register => fact(register) === '3')) return 'text';
		if (layout.some(register => fact(register) !== 'r')) return;
		if (!value) return reason;
		// The integer copy of a loop adds `.i` to the names of its blocks.
		if (/^(?:view_checked|first_field)_\d+(?:\.i)?$/.test(label)) return 'checked-access';
	}
	if (entry && !facts) return 'frame';
	if (value) {
		const open = value.filter(register => fact(register) === '.');
		if (open.length) return missing('unproven-kind', open);
		if (!value.length || value.some(register => fact(register) === undefined)) return;
		if (value.every(register => /[3r]/.test(fact(register)))) return 'ownership';
		if (layout || reason === 'ownership') return;
		// null and undefined have no native form. The frame holds their only copy.
		if (target === undefined || value.every(register => /[45]/.test(fact(register)))) return 'frame';
		if (fact(target) === '.') return missing('unproven-kind', [target]);
		// The body only passes this argument on, so only its frame has it.
		return value.every(register => locals[register] === 'a') ? 'frame' : undefined;
	}
	const open = kinds.filter(register => fact(register) === '.');
	if (open.length) return missing('unproven-kind', open);
	if (kinds.some(register => fact(register) === undefined)) return;
	if (text && !text.some(register => fact(register) === '3')) return;
	if (reason || !kinds.length || kinds.some(register => fact(register) === '3')) return reason;
	if (kinds.some(register => /[.a]/.test(locals[register]))) return 'frame';
	return checks ? 'checked-number' : undefined;
}
