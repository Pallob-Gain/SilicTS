// uVM SPI static resource binding. Project license not yet selected.
import { fileURLToPath } from 'node:url';
import { configuration } from '../configuration.mjs';

export function configureSpi(value) {
	configuration(value, ['port', 'pins'], ['port', 'pins']);
	configuration(value.pins, ['sck', 'mosi', 'miso'], ['sck', 'mosi']);
	const match = typeof value.port === 'string' && /^SPI([23])$/.exec(value.port);
	if (!match) throw new Error(`Invalid SPI port ${typeof value.port === 'object' ? 'object' : value.port}`);
	return {
		kind: 'spi', port: Number(match[1]),
		pins: { ...value.pins, miso: value.pins.miso ?? null }, frequencyHz: 0,
	};
}

export const RESOURCE_BINDINGS = Object.freeze([
	{
		source: fileURLToPath(new URL('./native.d.ts', import.meta.url)), export: 'open',
		collection: 'buses', handleKind: 'bus', handle: { kind: 'spi' }, configure: configureSpi,
		materialize: { native: { id: 'uvm.spi.handle', version: 1, minimumVersion: 13 } },
	},
]);

export const NATIVE_BINDINGS = Object.freeze([
	{ source: fileURLToPath(new URL('./native.d.ts', import.meta.url)), export: 'transfer',
		id: 'uvm.spi.transfer', version: 1, minimumVersion: 13, effect: 'hardware',
		parameters: ['spi', 'buffer', 'number', 'number'], result: 'SerialBuffer|null',
		methods: [{ source: fileURLToPath(new URL('../types.ts', import.meta.url)), type: 'SpiBus', member: 'transfer' }] },
]);
