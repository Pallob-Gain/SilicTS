// uVM SPI static resource binding. Project license not yet selected.
import { fileURLToPath } from 'node:url';
import { configuration } from '../configuration.mjs';

export function configureSpi(value, context) {
	configuration(value, ['port', 'pins'], ['port', 'pins']);
	configuration(value.pins, ['sck', 'mosi', 'miso'], ['sck', 'mosi']);
	const port = context.port('spi', value.port);
	return {
		kind: 'spi', port,
		pins: { ...value.pins, miso: value.pins.miso ?? null }, frequencyHz: 0,
	};
}

export const RESOURCE_BINDINGS = Object.freeze([
	{
		source: fileURLToPath(new URL('./native.d.ts', import.meta.url)), export: 'open',
		collection: 'buses', handleKind: 'bus', handle: { kind: 'spi' }, configure: configureSpi,
		materialize: { native: { id: 'uvm.spi.handle', version: 1 } },
	},
]);

export const NATIVE_BINDINGS = Object.freeze([
	{ source: fileURLToPath(new URL('./native.d.ts', import.meta.url)), export: 'transfer',
		id: 'uvm.spi.transfer', version: 1, effect: 'hardware',
		parameters: ['spi', 'buffer', 'number', 'number'], result: 'SerialBuffer|null',
		methods: [{ source: fileURLToPath(new URL('../types.ts', import.meta.url)), type: 'SpiBus', member: 'transfer' }] },
]);
