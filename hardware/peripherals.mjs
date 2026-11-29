// uVM target-aware peripheral validation. Project license not yet selected.
// Public SDK option shapes/defaults are defined in sdk/hardware/peripherals.
export function validatePeripherals(resources, chip, claimPin) {
	if (!Array.isArray(resources) || resources.length > 32) throw new Error('At most 32 peripheral resources are supported');
	const capabilities = chip.peripherals;
	const channels = new Map();
	const result = [];
	let encoderGenerators = 0;
	for (let index = 0; index < resources.length; index++) {
		const record = resources[index], kind = record?.kind;
		if (!capabilities || !['adc', 'ledc', 'pcnt', 'mcpwm', 'rmt', 'encoder', 'encoder-generator'].includes(kind)) throw new Error(`Unavailable peripheral ${kind}`);
		const label = `${kind.toUpperCase()} resource ${index}`;
		const encoder = kind === 'encoder' || kind === 'encoder-generator';
		const direction = kind === 'adc' || kind === 'pcnt' || kind === 'encoder' ? 'input' : 'output';
		const pin = claimPin(record.pin, label, [direction, kind === 'adc' ? 'adc' : direction]);
		const pinB = encoder ? claimPin(record.pinB, `${label} phase B`, [direction]) : undefined;
		if (!encoder && record.pinB !== undefined) throw new Error(`${label}: a second pin is only supported for encoder resources`);
		if (kind === 'encoder-generator' && ++encoderGenerators > 1) throw new Error('Only one synchronized encoder generator is supported');
		let channel = record.channel;
		if (kind === 'adc') {
			if (!capabilities.adcPins.includes(pin)) throw new Error(`${label}: GPIO${pin} is not an available ADC1 pin`);
			channel = pin - 1;
		} else {
			const controller = kind === 'encoder' ? 'pcnt' : kind === 'encoder-generator' ? 'rmt' : kind;
			const used = channels.get(controller) ?? new Set();
			const limit = capabilities[{ ledc: 'ledcChannels', pcnt: 'pcntUnits', mcpwm: 'mcpwmGroups', rmt: 'rmtTxChannels' }[controller]];
			const slots = kind === 'encoder-generator' ? 2 : 1;
			if (channel === null || channel === undefined) {
				channel = 0;
				while (used.has(channel) || (slots === 2 && used.has(channel + 1))) channel++;
			}
			if (!Number.isInteger(channel) || channel < 0 || channel + slots > limit) throw new Error(`${label}: controller capacity exceeded (${limit})`);
			for (let slot = channel; slot < channel + slots; slot++) {
				if (used.has(slot)) throw new Error(`${label}: channel ${slot} is already configured`);
				used.add(slot);
			}
			channels.set(controller, used);
		}
		result.push({ ...record, pin, ...(encoder ? { pinB } : {}), channel });
	}
	return result;
}
