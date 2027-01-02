// uVM display static resource binding. Project license not yet selected.
import { fileURLToPath } from 'node:url';
import { configuration } from '../hardware/configuration.mjs';

export function configureDisplay(value, context) {
	configuration(value, ['driver', 'width', 'height', 'edge', 'cornerRadius', 'rotation', 'mirrorX', 'mirrorY', 'mirrorXY', 'touch', 'connection']);
	for (const key of ['mirrorX', 'mirrorY', 'mirrorXY'])
		if (Object.hasOwn(value, key) && typeof value[key] !== 'boolean')
			throw new Error(`Display ${key} must be boolean`);
	// Expand the shorthand here so the package retains its existing two flags.
	// Omitted flags remain absent until the matching board defaults are applied.
	const mirrors = {};
	for (const key of ['mirrorX', 'mirrorY']) {
		if (Object.hasOwn(value, key)) mirrors[key] = value[key];
		else if (Object.hasOwn(value, 'mirrorXY')) mirrors[key] = value.mirrorXY;
	}
	let touch;
	if (Object.hasOwn(value, 'touch')) {
		touch = context.resource(value.touch, 'touch');
		if (!touch) throw new Error('Display touch must reference a created touch controller handle');
	}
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
	return { driver: value.driver, width: value.width, height: value.height, edge: value.edge, cornerRadius: value.cornerRadius,
		rotation: value.rotation, ...mirrors,
		...(touch ? { touch: touch.index } : {}), connection };
}

export const SDK_MODULES = Object.freeze({ '@uvm/display': fileURLToPath(new URL('./index.ts', import.meta.url)) });
export const NATIVE_BINDINGS = Object.freeze([
	{ source: fileURLToPath(new URL('./native.d.ts', import.meta.url)), export: 'setBrightness',
		id: 'uvm.display.brightness.set', version: 1,
		parameters: ['number'], result: 'void', effect: 'display' },
]);
// These queries lower to scalar constants from the validated build configuration.
// The compiler matches the trusted declarations, never application method names.
export const STATIC_METHOD_BINDINGS = Object.freeze([
	['getWidth', 'width'], ['getHeight', 'height'], ['getRotation', 'rotation'],
].map(([member, field]) => ({
	source: fileURLToPath(new URL('./types.ts', import.meta.url)), type: 'Display', member,
	handleKind: 'display', parameters: [], result: 'number',
	configuration: { collection: 'display', field },
})));
export const RESOURCE_BINDINGS = Object.freeze([
	{
		source: fileURLToPath(new URL('./native.d.ts', import.meta.url)), export: 'createDisplay',
		collection: 'display', singleton: true, handleKind: 'display', handle: {}, optionalOptions: true,
		duplicateMessage: 'Only one application display is supported', configure: configureDisplay,
	},
]);
