// uVM UART resource, method and callback bindings. Project license not selected.
import { fileURLToPath } from 'node:url';
import { configuration } from '../configuration.mjs';

const source = relative => fileURLToPath(new URL(relative, import.meta.url));
const types = source('../types.ts');

export function configureUart(value) {
	configuration(value, ['port', 'pins', 'baudRate', 'dataBits', 'parity', 'stopBits'], ['port', 'pins']);
	configuration(value.pins, ['tx', 'rx'], ['tx', 'rx']);
	const match = typeof value.port === 'string' && /^UART([012])$/.exec(value.port);
	if (!match) throw new Error(`Invalid UART port ${typeof value.port === 'object' ? 'object' : value.port}`);
	return {
		port: Number(match[1]), pins: { ...value.pins }, baudRate: value.baudRate ?? 115200,
		dataBits: value.dataBits ?? 8, parity: value.parity ?? 'none', stopBits: value.stopBits ?? 1,
		onReadable: null,
	};
}

export const RESOURCE_BINDINGS = Object.freeze([
	{ source: source('./native.d.ts'), export: 'open', collection: 'uarts', handleKind: 'uart', handle: {}, configure: configureUart,
		materialize: { native: { id: 'uvm.uart.handle', version: 1, minimumVersion: 13 } } },
]);

export const NATIVE_BINDINGS = Object.freeze([
	{ source: source('./native.d.ts'), export: 'read', id: 'uvm.uart.read', version: 1, minimumVersion: 13,
		parameters: ['uart'], result: 'number|null', effect: 'hardware',
		methods: [{ source: types, type: 'Uart', member: 'read' }] },
	{ source: source('./native.d.ts'), export: 'write', id: 'uvm.uart.write', version: 1, minimumVersion: 13,
		parameters: ['uart', ['number', 'string', 'buffer']], result: 'void', effect: 'hardware',
		methods: [{ source: types, type: 'Uart', member: 'write' }] },
]);

export const STATIC_METHOD_BINDINGS = Object.freeze([
	{ source: types, type: 'Uart', member: 'read', handleKind: 'uart', opcode: 'SERIAL_READ', parameters: [], result: 'number|null', minimumVersion: 3 },
	{ source: types, type: 'Uart', member: 'write', handleKind: 'uart', opcode: 'SERIAL_WRITE', parameters: [['number', 'string', 'buffer']], result: 'void', minimumVersion: 3 },
]);

const receive = {
	source: types, type: 'Uart', handleKind: 'uart', exclusiveGroup: 'receive',
	duplicateMessage: 'Only one onReadable or onData callback may be declared per UART',
};
export const STATIC_CALLBACK_BINDINGS = Object.freeze([
	{
		...receive, member: 'onReadable', parameters: [], functionName: 'serial_readable',
		callbackField: 'onReadable', minimumVersion: 3,
	},
	{
		...receive, member: 'onData', parameters: [{ type: 'SerialBuffer', opcode: 'SERIAL_DATA' }],
		functionName: 'serial_data', callbackField: 'onData', table: 'dataCallbacks', indexField: 'uart', minimumVersion: 7,
	},
]);
