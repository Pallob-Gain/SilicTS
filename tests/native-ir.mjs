// SilicTS readers for the native text of the AOT compiler. Project license not selected.

/**
 * The definition that runs each function of the program, by function number.
 * A function that a direct call enters has a private body. Its entry only
 * passes the parameters on, so it does not appear here.
 */
export function nativeFunctions(ir) {
	const functions = new Map();
	for (const [text, id, body] of ir.matchAll(/^define (?:internal )?i32 @uvm_aot_fn_(\d+)(_body)?\([^]*?^\}/gm)) {
		if (body || !functions.has(Number(id))) functions.set(Number(id), text);
	}
	return functions;
}
