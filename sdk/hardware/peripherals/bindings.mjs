// uVM peripheral SDK contributions. Project license not yet selected.
import { fileURLToPath } from 'node:url';
import { configureAdc, configurePwm, configurePcnt, configureMcpwm, configureRmt, configureEncoder, configureEncoderGenerator } from './resources.mjs';

const source = relative => fileURLToPath(new URL(relative, import.meta.url));
const native = source('./native.d.ts'), types = source('./types.ts');
const materialize = { native: { id: 'uvm.peripheral.handle', version: 1, minimumVersion: 12 }, minimumVersion: 12 };
export const RESOURCE_BINDINGS = Object.freeze([
	['openAdc', configureAdc], ['openPwm', configurePwm], ['openPulseCounter', configurePcnt],
	['openMotorPwm', configureMcpwm], ['openRemoteTransmitter', configureRmt],
	['openQuadratureEncoder', configureEncoder, 22], ['openEncoderGenerator', configureEncoderGenerator, 22],
].map(([name, configure, minimumVersion = 12]) => ({ source: native, export: name, collection: 'peripherals', handleKind: 'peripheral', handle: {}, materialize, minimumVersion, configure })));

export const NATIVE_BINDINGS = Object.freeze([
	['readAdc', 'uvm.adc.read', 'Adc', 'read', [], 'number'],
	['setPwmDuty', 'uvm.pwm.setDuty', 'Pwm', 'setDuty', ['number'], 'void'],
	['readPwmDuty', 'uvm.pwm.readDuty', 'Pwm', 'readDuty', [], 'number'],
	['readPulseCount', 'uvm.pcnt.read', 'PulseCounter', 'read', [], 'number'],
	['clearPulseCount', 'uvm.pcnt.clear', 'PulseCounter', 'clear', [], 'void'],
	['setMotorDuty', 'uvm.pwm.setDuty', 'MotorPwm', 'setDuty', ['number'], 'void'],
	['readMotorDuty', 'uvm.pwm.readDuty', 'MotorPwm', 'readDuty', [], 'number'],
	['transmit', 'uvm.rmt.transmit', 'RemoteTransmitter', 'transmit', ['buffer'], 'void'],
	['readEncoder', 'uvm.pcnt.read', 'QuadratureEncoder', 'read', [], 'number', 22],
	['clearEncoder', 'uvm.pcnt.clear', 'QuadratureEncoder', 'clear', [], 'void', 22],
	['generateEncoder', 'uvm.encoder.generate', 'EncoderGenerator', 'generate', ['number', 'number'], 'void', 22],
	['startEncoder', 'uvm.encoder.start', 'EncoderGenerator', 'start', ['number'], 'void', 22],
	['stopEncoder', 'uvm.encoder.stop', 'EncoderGenerator', 'stop', [], 'void', 22],
].map(([name, id, type, member, parameters, result, minimumVersion = 12]) => ({ source: native, export: name, id, version: 1,
	parameters: ['peripheral', ...parameters], result, effect: 'hardware', minimumVersion,
	methods: [{ source: types, type, member }] })));
