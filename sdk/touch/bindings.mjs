// SilicTS touch static resource binding. Project license not yet selected.
import { fileURLToPath } from 'node:url';
import { configuration } from '../hardware/configuration.mjs';

export function configureTouch(value, context) {
	configuration(value, ['driver', 'connection', 'orientation']);
	let orientation;
	if (Object.hasOwn(value, 'orientation')) {
		if (value.driver === 'virtual' || value.driver === 'none')
			throw new Error('Touch orientation requires a physical touch controller');
		const options = configuration(value.orientation, ['swapXY', 'mirrorX', 'mirrorY']);
		for (const key of Object.keys(options))
			if (typeof options[key] !== 'boolean') throw new Error(`Touch orientation.${key} must be boolean`);
		orientation = { ...options };
	}
	let connection = null;
	if (value.connection !== undefined) {
		const info = configuration(value.connection, ['bus', 'address', 'reset', 'interrupt'], ['bus']);
		const bus = context.resource(info.bus, 'bus');
		if (bus?.kind !== 'i2c') throw new Error('Touch connection.bus must reference an opened I2C bus handle');
		connection = { kind: 'i2c', bus: bus.index, address: info.address ?? 0x38,
			reset: info.reset ?? null, interrupt: info.interrupt ?? null };
	}
	return { driver: value.driver, connection, ...(orientation !== undefined ? { orientation } : {}) };
}

export const SDK_MODULES = Object.freeze({ '@uvm/touch': fileURLToPath(new URL('./index.ts', import.meta.url)) });
export const RESOURCE_BINDINGS = Object.freeze([
	{
		source: fileURLToPath(new URL('./native.d.ts', import.meta.url)), export: 'createTouch',
		collection: 'touch', singleton: true, handleKind: 'touch', handle: {}, minimumVersion: 16, optionalOptions: true,
		duplicateMessage: 'Only one application touch controller is supported', configure: configureTouch,
	},
]);
