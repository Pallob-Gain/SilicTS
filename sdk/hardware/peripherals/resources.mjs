// uVM SDK-owned peripheral configuration. Project license not yet selected.
import { configuration } from '../configuration.mjs';

const integer = (value, min, max, label) => {
	if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${label} must be an integer from ${min} to ${max}`);
	return value;
};
const duty = value => {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new Error('Initial PWM duty must be from 0 to 1');
	return value;
};
const base = (kind, pin) => ({ kind, pin: integer(pin, 0, 63, 'Peripheral pin'), channel: null,
	frequency: 0, resolution: 0, initialDuty: 0, filterNs: 0, attenuation: 0 });

export function configureAdc(value) {
	configuration(value, ['pin', 'attenuationDb'], ['pin']);
	const attenuation = [0, 2.5, 6, 12].indexOf(value.attenuationDb ?? 12);
	if (attenuation < 0) throw new Error('ADC attenuationDb must be 0, 2.5, 6 or 12');
	return { ...base('adc', value.pin), resolution: 12, attenuation };
}
export function configurePwm(value) {
	configuration(value, ['pin', 'frequencyHz', 'channel', 'resolutionBits', 'initialDuty'], ['pin', 'frequencyHz']);
	const frequency = integer(value.frequencyHz, 1, 40000, 'LEDC frequencyHz');
	const resolution = integer(value.resolutionBits ?? 10, 1, 14, 'LEDC resolutionBits');
	const divider = 80000000 / (frequency * 2 ** resolution);
	if (divider < 1 || divider > 1023) throw new Error('LEDC frequency/resolution combination is outside the supported APB divider range');
	return { ...base('ledc', value.pin), channel: value.channel === undefined ? null : integer(value.channel, 0, 3, 'LEDC channel'),
		frequency, resolution, initialDuty: duty(value.initialDuty ?? 0) };
}
export function configurePcnt(value) {
	configuration(value, ['pin', 'filterNs'], ['pin']);
	return { ...base('pcnt', value.pin), resolution: 1, filterNs: integer(value.filterNs ?? 1000, 0, 10000, 'PCNT filterNs') };
}
export function configureMcpwm(value) {
	configuration(value, ['pin', 'frequencyHz', 'initialDuty'], ['pin', 'frequencyHz']);
	const frequency = integer(value.frequencyHz, 50, 20000, 'MCPWM frequencyHz');
	if (1000000 % frequency !== 0) throw new Error('MCPWM frequencyHz must divide the 1 MHz timer resolution exactly');
	return { ...base('mcpwm', value.pin), frequency, initialDuty: duty(value.initialDuty ?? 0) };
}
export function configureRmt(value) {
	configuration(value, ['pin', 'resolutionHz'], ['pin']);
	if (value.resolutionHz !== undefined && value.resolutionHz !== 1000000) throw new Error('RMT currently requires a 1000000 Hz tick resolution');
	return { ...base('rmt', value.pin), frequency: 1000000 };
}

function encoderPins(value) {
	configuration(value, ['a', 'b'], ['a', 'b']);
	const pin = integer(value.a, 0, 63, 'Encoder phase A pin');
	const pinB = integer(value.b, 0, 63, 'Encoder phase B pin');
	if (pin === pinB) throw new Error('Encoder phases must use different pins');
	return { pin, pinB };
}
export function configureEncoder(value) {
	configuration(value, ['pins', 'filterNs'], ['pins']);
	const pins = encoderPins(value.pins);
	return { ...base('encoder', pins.pin), ...pins, resolution: 4,
		filterNs: integer(value.filterNs ?? 1000, 0, 10000, 'PCNT filterNs') };
}
export function configureEncoderGenerator(value) {
	configuration(value, ['pins', 'frequencyHz'], ['pins', 'frequencyHz']);
	const pins = encoderPins(value.pins);
	const frequency = integer(value.frequencyHz, 10, 25000, 'Encoder frequencyHz');
	if (250000 % frequency !== 0) throw new Error('Encoder frequencyHz must divide 250000 exactly for equal quarter periods');
	return { ...base('encoder-generator', pins.pin), ...pins, frequency };
}
