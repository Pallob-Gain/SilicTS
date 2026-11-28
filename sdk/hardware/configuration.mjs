// uVM trusted static configuration checks. Project license not yet selected.
// Values come from the compiler's literal reader, never application evaluation.
export function configuration(value, allowed, required = []) {
	if (!value || typeof value !== 'object' || Array.isArray(value))
		throw new Error('Expected a static configuration object');
	for (const field of Object.keys(value))
		if (!allowed.includes(field)) throw new Error(`Unsupported configuration property ${field}`);
	for (const field of required)
		if (!Object.hasOwn(value, field)) throw new Error(`Missing configuration property ${field}`);
	return value;
}
