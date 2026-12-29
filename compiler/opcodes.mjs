// SilicTS bytecode opcode IDs and shared register writes. Project license not selected.
// Application builds and benchmarks must exercise the same typed format.
export const CURRENT_PACKAGE_VERSION = 40;
export const CURRENT_PACKAGE_MAGIC = 'UVMe';
// On a synchronous CALL only, bit 31 of c names a dead scalar sink.
// Strip it before decoding the ordinary contiguous argument window.
export const CALL_DISCARD = 0x80000000;
export const OP = Object.freeze({ CONST: 0, LOAD_STATE: 1, STORE_STATE: 2, MOVE: 3,
	ADD: 4, SUB: 5, MUL: 6, DIV: 7, MOD: 8, EQ: 9, LT: 10, LE: 11,
	NOT: 12, NEG: 13, JUMP: 14, JUMP_FALSE: 15, RETURN: 16, TEXT: 17,
	LOG: 18, GPIO_WRITE: 19, GPIO_READ: 20, SERIAL_READ: 21, SERIAL_WRITE: 22,
	NEW_ERROR: 23, ERROR_MESSAGE: 24, ERROR_NAME: 25, IS_ERROR: 26, THROW: 27, LOG_ERROR: 28,
	SERIAL_DATA: 29, BUFFER_LENGTH: 30, BUFFER_GET: 31, BUFFER_TEXT: 32,
	CALL: 33, GPIO_HANDLE: 34, NATIVE_CALL: 35,
	CLOSURE: 36, CELL: 37, CELL_GET: 38, CELL_SET: 39, INVOKE: 40,
	ASYNC_CALL: 41, AWAIT: 42, PROMISE_NEW: 43, PROMISE_RESOLVE: 44, PROMISE_REJECT: 45,
	SET_TIMER: 46, CLEAR_TIMER: 47, DATE_NOW: 48, MONOTONIC_US: 49,
	DATE_NEW: 50, DATE_GET: 51, DATE_PARSE: 52, DATE_UTC: 53, BUFFER_OP: 54,
	VALUE_OP: 55, INVOKE_ARRAY: 56, INVOKE_METHOD: 57, INVOKE_METHOD_ARRAY: 58,
	PROMISE_OP: 59, PRIMITIVE: 60,
	GENERATOR_CALL: 61, GENERATOR_START: 62, GENERATOR_YIELD: 63, GENERATOR_RESUME: 64,
	POLL: 65, PANIC: 66, UNWRAP: 67, TAG_TEST: 68, BOX: 69, UNBOX: 70,
	STRUCT_NEW: 72, FIELD_GET: 73, FIELD_SET: 74, SEQ_GET: 81, SEQ_SET: 82, SEQ_AT: 83, SEQ_OP: 84,
	FUNCTION_TEST: 85, CLOSURE_CAPTURE: 86 });

// The instruction that calls a known function directly.
export const callOp = fn => fn.generator ? OP.GENERATOR_CALL : fn.async ? OP.ASYNC_CALL : OP.CALL;

// Dyn is existing runtime storage, not a source type. Zero is an actual rep.
// Unseen is a temporary dataflow state and must never appear on the wire.
export const REP = Object.freeze({
	DYN: 0, NUMBER: 1, BOOL: 2, STRING: 3, NULL: 4, UNDEFINED: 5,
	U8: 6, I8: 7, U16: 8, I16: 9, U32: 10, I32: 11, U64: 12, I64: 13, F32: 14, F64: 15,
});

// Mirror runtime/src/lib.rs::writes. GENERATOR_YIELD also receives a resume status.
const WRITES_A = new Set([0, 1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 17, 20, 21, 23, 24, 25, 26,
	29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 40, 41, 42, 43, 44, 45, 46,
	48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 63, 64, OP.TAG_TEST, OP.BOX, OP.UNBOX, OP.STRUCT_NEW, OP.FIELD_GET, OP.SEQ_GET, OP.SEQ_AT, OP.SEQ_OP,
	OP.FUNCTION_TEST, OP.CLOSURE_CAPTURE]);

export function writesA(opcode) { return WRITES_A.has(opcode); }

export function writes(instruction) {
	const [opcode, a, , c] = instruction;
	if (opcode === OP.GENERATOR_YIELD) return [a, c & 0xffff];
	return writesA(opcode) ? [a] : [];
}
