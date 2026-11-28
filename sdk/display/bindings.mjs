// uVM display static resource binding. Project license not yet selected.
import { fileURLToPath } from 'node:url';
import { configuration } from '../hardware/configuration.mjs';

export function configureDisplay(value, context) {
	configuration(value, ['driver', 'width', 'height', 'connection'], ['driver', 'width', 'height']);
	let connection = null;
	if (value.connection !== undefined) {
		const info = configuration(value.connection, ['bus', 'cs', 'dc', 'reset', 'frequencyHz', 'mode', 'address'], ['bus']);
		const bus = context.resource(info.bus, 'bus');
		if (!bus) throw new Error('Display connection.bus must reference an opened bus handle');
		if (bus.kind === 'spi') {
			configuration(info, ['bus', 'cs', 'dc', 'reset', 'frequencyHz', 'mode'], ['bus', 'dc']);
			connection = {
				kind: 'spi', bus: bus.index, cs: info.cs ?? null, dc: info.dc, reset: info.reset ?? null,
				frequencyHz: info.frequencyHz ?? 20000000, mode: info.mode ?? 0,
			};
		} else if (bus.kind === 'i2c') {
			configuration(info, ['bus', 'address', 'reset'], ['bus', 'address']);
			connection = { kind: 'i2c', bus: bus.index, address: info.address, reset: info.reset ?? null };
		} else throw new Error('Unsupported display bus kind');
	}
	return { driver: value.driver, width: value.width, height: value.height, connection };
}

export const SDK_MODULES = Object.freeze({ '@uvm/display': fileURLToPath(new URL('./index.ts', import.meta.url)) });
export const RESOURCE_BINDINGS = Object.freeze([
	{
		source: fileURLToPath(new URL('./native.d.ts', import.meta.url)), export: 'createDisplay',
		collection: 'display', singleton: true, handleKind: 'display', handle: {},
		duplicateMessage: 'Only one application display is supported', configure: configureDisplay,
	},
]);
