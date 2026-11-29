// uVM GPIO SDK binding contribution. Project license not yet selected.
import { fileURLToPath } from 'node:url';
import { configureInput, configureOutput, configureInterrupt } from './resources.mjs';

const source = relative => fileURLToPath(new URL(relative, import.meta.url));
const native = source('./native.d.ts');
const types = source('./types.ts');

export const NATIVE_BINDINGS = Object.freeze([
	{
		source: native, export: 'gpioRead', id: 'uvm.gpio.read', version: 1,
		parameters: ['gpio'], result: 'boolean', effect: 'hardware-read',
		legacyOpcode: 'GPIO_READ',
		methods: [{ source: types, type: 'GpioInput', member: 'read' }],
	},
	{
		source: native, export: 'gpioWrite', id: 'uvm.gpio.write', version: 1,
		parameters: ['gpio', 'boolean'], result: 'void', effect: 'hardware-write',
		legacyOpcode: 'GPIO_WRITE',
		handles: [{ source: types, type: 'GpioOutput', kind: 'gpio' }],
		methods: [{ source: types, type: 'GpioInput', member: 'write' }],
	},
	{
		source: native, export: 'gpioSetMode', id: 'uvm.gpio.setMode', version: 1,
		parameters: ['gpio', 'string'], result: 'void', effect: 'hardware-write', minimumVersion: 12,
		methods: [{ source: types, type: 'GpioInput', member: 'setMode' }],
	},
	{
		source: native, export: 'gpioGetMode', id: 'uvm.gpio.getMode', version: 1,
		parameters: ['gpio'], result: 'string', effect: 'hardware-read', minimumVersion: 12,
		methods: [{ source: types, type: 'GpioInput', member: 'getMode' }],
	},
	{
		source: native, export: 'gpioRemoveInterrupt', id: 'uvm.gpio.removeInterrupt', version: 1,
		parameters: ['gpio'], result: 'void', effect: 'hardware-write', minimumVersion: 12,
		methods: [{ source: types, type: 'GpioInput', member: 'removeInterrupt' }],
	},
]);

export const RESOURCE_BINDINGS = Object.freeze([
	{ source: native, export: 'input', collection: 'gpios', handleKind: 'gpio', direction: 'input', handle: {}, configure: configureInput, materialize: { opcode: 'GPIO_HANDLE' } },
	{ source: native, export: 'output', collection: 'gpios', handleKind: 'gpio', direction: 'output', handle: {}, configure: configureOutput, materialize: { opcode: 'GPIO_HANDLE' } },
]);

export const STATIC_CALLBACK_BINDINGS = Object.freeze([
	{ source: types, type: 'GpioInput', member: 'attachInterrupt', handleKind: 'gpio', exclusiveGroup: 'edge',
		allowAsync: false, minimumParameters: 0, configurationArguments: 1, configure: configureInterrupt,
		parameters: [{ type: 'boolean', native: { id: 'uvm.gpio.eventLevel', version: 1, minimumVersion: 12 } }],
		functionName: 'gpio_interrupt', callbackField: 'onChange', minimumVersion: 12,
		duplicateMessage: 'Only one interrupt callback may be declared per GPIO input (attachInterrupt or onChange)' },
	{ source: types, type: 'GpioInput', member: 'onChange', handleKind: 'gpio', exclusiveGroup: 'edge',
		allowAsync: false,
		parameters: [{ type: 'boolean', native: { id: 'uvm.gpio.eventLevel', version: 1, minimumVersion: 12 } }],
		functionName: 'gpio_change', callbackField: 'onChange', minimumVersion: 12,
		duplicateMessage: 'Only one interrupt callback may be declared per GPIO input (attachInterrupt or onChange)' },
]);
