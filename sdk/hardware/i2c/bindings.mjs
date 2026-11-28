// uVM I2C static resource binding. Project license not yet selected.
import { fileURLToPath } from 'node:url';
import { configuration } from '../configuration.mjs';

export function configureI2c(value) {
	configuration(value, ['port', 'pins', 'frequencyHz'], ['port', 'pins']);
	configuration(value.pins, ['sda', 'scl'], ['sda', 'scl']);
	const match = typeof value.port === 'string' && /^I2C([01])$/.exec(value.port);
	if (!match) throw new Error(`Invalid I2C port ${typeof value.port === 'object' ? 'object' : value.port}`);
	return { kind: 'i2c', port: Number(match[1]), pins: { ...value.pins }, frequencyHz: value.frequencyHz ?? 400000 };
}

export const RESOURCE_BINDINGS = Object.freeze([
	{
		source: fileURLToPath(new URL('./native.d.ts', import.meta.url)), export: 'open',
		collection: 'buses', handleKind: 'bus', handle: { kind: 'i2c' }, configure: configureI2c,
		materialize: { native: { id: 'uvm.i2c.handle', version: 1, minimumVersion: 13 } },
	},
]);

export const NATIVE_BINDINGS = Object.freeze([
	['write', ['number', 'buffer'], 'boolean'],
	['read', ['number', 'number'], 'SerialBuffer|null'],
	['writeRead', ['number', 'buffer', 'number'], 'SerialBuffer|null'],
].map(([member, parameters, result]) => ({
	source: fileURLToPath(new URL('./native.d.ts', import.meta.url)), export: member,
	id: `uvm.i2c.${member}`, version: 1, minimumVersion: 13, effect: 'hardware',
	parameters: ['i2c', ...parameters], result,
	methods: [{ source: fileURLToPath(new URL('../types.ts', import.meta.url)), type: 'I2cBus', member }],
})));
