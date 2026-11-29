// uVM SDK-owned static GPIO configuration. Project license not yet selected.
// These trusted build helpers consume compiler-checked literal values. They
// never import, evaluate or execute application TypeScript.

const schemas = Object.freeze({
	input: { required: ['pin'], fields: ['pin', 'pull', 'edge', 'debounceMs'] },
	output: { required: ['pin'], fields: ['pin', 'initial'] },
});

function options(value, direction) {
	const schema = schemas[direction];
	if (!value || typeof value !== 'object' || Array.isArray(value))
		throw new Error('Expected a static GPIO configuration object');
	for (const field of schema.required)
		if (!Object.hasOwn(value, field)) throw new Error(`Missing GPIO option ${field}`);
	for (const field of Object.keys(value))
		if (!schema.fields.includes(field)) throw new Error(`Unsupported GPIO option ${field}`);
	if (!Number.isInteger(value.pin)) throw new Error('GPIO pin must be an integer');
	return value;
}

export function configureInput(value) {
	const { pin, pull = 'none', edge = 'both', debounceMs = 0 } = options(value, 'input');
	if (!['none', 'up', 'down'].includes(pull)) throw new Error('Invalid GPIO pull configuration');
	if (!['rising', 'falling', 'both'].includes(edge)) throw new Error('Invalid GPIO interrupt edge');
	if (!Number.isInteger(debounceMs) || debounceMs < 0 || debounceMs > 60000) throw new Error('GPIO debounceMs must be an integer from 0 to 60000');
	return { pin, direction: 'input', initial: pull === 'up', pull, edge, debounceMs };
}

export function configureOutput(value) {
	const { pin, initial = false } = options(value, 'output');
	if (typeof initial !== 'boolean') throw new Error('GPIO initial level must be a boolean');
	return { pin, direction: 'output', initial, pull: 'none' };
}

export function configureInterrupt(record, [trigger]) {
	if (record.direction !== 'input') throw new Error('attachInterrupt requires a GPIO input resource');
	if (!['rising', 'falling', 'both'].includes(trigger)) throw new Error('Invalid GPIO interrupt trigger; expected rising, falling, or both');
	return { edge: trigger };
}
