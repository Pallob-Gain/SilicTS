// SilicTS NXP i.MX RT1062 peripheral routes. MIT licensed.
// PJRC teensy4/analog.c maps physical GPIOs to ADC1 input channels.
// Do not treat digital GPIO0..13 as their Arduino analog-index aliases.
const channels = new Map([
	[14, 7], [15, 8], [16, 12], [17, 11], [18, 6], [19, 5], [20, 15],
	[21, 0], [22, 13], [23, 14], [24, 1], [25, 2], [40, 9], [41, 10],
]);

export function resolvePeripherals(resources, chip, claimPin) {
	return resources.map((request, index) => {
		if (request?.kind !== 'adc') throw new Error('Unsupported Teensy peripheral ' + request?.kind);
		const pin = claimPin(request.pin, 'ADC resource ' + index, ['input', 'adc']);
		const channel = channels.get(pin);
		if (channel === undefined || !chip.peripherals.adcPins.includes(pin) ||
			(request.channel !== undefined && request.channel !== channel) || request.pinB !== undefined)
			throw new Error('Invalid Teensy ADC1 input on GPIO' + pin);
		// A fixed full-scale input uses the package default. No programmable attenuator.
		if (request.attenuationDb !== undefined || (request.attenuation ?? 3) !== 3)
			throw new Error('Teensy 4.1 uses a fixed ADC range. Omit attenuationDb.');
		return { ...(request.id !== undefined ? { id: request.id } : {}), kind: 'adc', pin,
			channel, frequency: 0, resolution: 12, initialDuty: 0, filterNs: 0, attenuation: 3 };
	});
}
