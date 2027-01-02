// uVM SDK-owned peripheral configuration. Project license not yet selected.
import { configuration } from '../configuration.mjs';

// Keep requests in SDK units until the whole board configuration is known.
const integer = (value, max, label) => {
	if (!Number.isInteger(value) || value < 0 || value > max) throw new Error(`${label} must be an integer from 0 to ${max}`);
	return value;
};
const duty = value => {
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new Error('Initial PWM duty must be from 0 to 1');
	return value;
};
const pinNumber = pin => integer(pin, 255, 'Peripheral pin');

export function configureAdc(value) {
	configuration(value, ['pin', 'attenuationDb'], ['pin']);
	return { kind: 'adc', pin: pinNumber(value.pin), attenuationDb: value.attenuationDb ?? 12 };
}
export function configurePwm(value) {
	configuration(value, ['pin', 'frequencyHz', 'channel', 'resolutionBits', 'initialDuty'], ['pin', 'frequencyHz']);
	return { kind: 'pwm', pin: pinNumber(value.pin), channel: value.channel === undefined ? null : integer(value.channel, 255, 'PWM channel'),
		frequencyHz: value.frequencyHz, resolutionBits: value.resolutionBits ?? 10, initialDuty: duty(value.initialDuty ?? 0) };
}
export function configurePcnt(value) {
	configuration(value, ['pin', 'filterNs'], ['pin']);
	return { kind: 'pcnt', pin: pinNumber(value.pin), filterNs: value.filterNs ?? 1000 };
}
export function configureMcpwm(value) {
	configuration(value, ['pin', 'frequencyHz', 'initialDuty'], ['pin', 'frequencyHz']);
	return { kind: 'mcpwm', pin: pinNumber(value.pin), frequencyHz: value.frequencyHz, initialDuty: duty(value.initialDuty ?? 0) };
}
export function configureRmt(value) {
	configuration(value, ['pin', 'resolutionHz'], ['pin']);
	return { kind: 'rmt', pin: pinNumber(value.pin), resolutionHz: value.resolutionHz };
}

function encoderPins(value) {
	configuration(value, ['a', 'b'], ['a', 'b']);
	const pin = pinNumber(value.a);
	const pinB = pinNumber(value.b);
	if (pin === pinB) throw new Error('Encoder phases must use different pins');
	return { pin, pinB };
}
export function configureEncoder(value) {
	configuration(value, ['pins', 'filterNs'], ['pins']);
	return { kind: 'encoder', ...encoderPins(value.pins), filterNs: value.filterNs ?? 1000 };
}
export function configureEncoderGenerator(value) {
	configuration(value, ['pins', 'frequencyHz'], ['pins', 'frequencyHz']);
	return { kind: 'encoder-generator', ...encoderPins(value.pins), frequencyHz: value.frequencyHz };
}
