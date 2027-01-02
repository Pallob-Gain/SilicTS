// SilicTS ESP-IDF basic backend peripheral resolution. MIT licensed.
import { readFileSync } from 'node:fs';

// The installed chip's ADC1 pin list is in channel order (soc/adc_channel.h).
// A project can expose a subset, but cannot remap physical channels by
// reordering its board policy or claiming another pin has an ADC.
function adc1Pins(id) {
	if (!/^esp32[a-z0-9]*$/.test(id)) throw new Error('Missing ESP-IDF chip policy');
	const chip = JSON.parse(readFileSync(new URL(`../../hardware/chips/${id}.json`, import.meta.url), 'utf8'));
	if (chip.id !== id) throw new Error('ESP-IDF chip policy identity mismatch');
	return chip.peripherals.adcPins;
}

export function resolvePeripherals(resources, chip, claimPin) {
	let routes;
	return resources.map((request, index) => {
		if (request?.kind !== 'adc') throw new Error(`Unavailable peripheral ${request?.kind} on ${chip.id}: this core has no native driver for it`);
		const label = `ADC resource ${index}`;
		const pin = claimPin(request.pin, label, ['input', 'adc']);
		routes ??= adc1Pins(chip.id);
		const channel = routes.indexOf(pin);
		if (channel < 0 || !chip.peripherals?.adcPins?.includes(pin)) throw new Error(`${label}: GPIO${pin} is not an available ADC1 pin`);
		if (request.channel != null && request.channel !== channel) throw new Error(`${label}: incorrect ADC1 channel for GPIO${pin}`);
		if (request.pinB !== undefined) throw new Error(`${label}: ADC1 uses a single pin`);
		const attenuation = request.attenuationDb === undefined
			? request.attenuation ?? 3 : [0, 2.5, 6, 12].indexOf(request.attenuationDb);
		if (!Number.isInteger(attenuation) || attenuation < 0 || attenuation > 3)
			throw new Error('ADC attenuationDb must be 0, 2.5, 6 or 12');
		const record = { kind: 'adc', pin, channel, frequency: 0, resolution: 12, initialDuty: 0, filterNs: 0, attenuation };
		if (request.id !== undefined) record.id = request.id;
		return record;
	});
}
