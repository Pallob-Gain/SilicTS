// uVM target-aware peripheral validation. Project license not yet selected.
// Public SDK option shapes/defaults are defined in sdk/hardware/peripherals.
export function validatePeripherals(resources, chip, claimPin) {
	if (!Array.isArray(resources) || resources.length > 32) throw new Error('At most 32 peripheral resources are supported');
	const capabilities = chip.peripherals;
	const channels = new Map();
	const result = [];
	for (let index = 0; index < resources.length; index++) {
		const record = resources[index], kind = record?.kind;
		if (!capabilities || !['adc', 'ledc', 'pcnt', 'mcpwm', 'rmt'].includes(kind)) throw new Error(`Unavailable peripheral ${kind}`);
		const label = `${kind.toUpperCase()} resource ${index}`;
		const direction = kind === 'adc' || kind === 'pcnt' ? 'input' : 'output';
		const pin = claimPin(record.pin, label, [direction, kind === 'adc' ? 'adc' : direction]);
		let channel = record.channel;
		if (kind === 'adc') {
			if (!capabilities.adcPins.includes(pin)) throw new Error(`${label}: GPIO${pin} is not an available ADC1 pin`);
			channel = pin - 1;
		} else {
			const used = channels.get(kind) ?? new Set();
			const limit = capabilities[{ ledc: 'ledcChannels', pcnt: 'pcntUnits', mcpwm: 'mcpwmGroups', rmt: 'rmtTxChannels' }[kind]];
			if (channel === null || channel === undefined) {
				channel = 0;
				while (used.has(channel)) channel++;
			}
			if (!Number.isInteger(channel) || channel < 0 || channel >= limit) throw new Error(`${label}: controller capacity exceeded (${limit})`);
			if (used.has(channel)) throw new Error(`${label}: channel ${channel} is already configured`);
			used.add(channel); channels.set(kind, used);
		}
		result.push({ ...record, pin, channel });
	}
	return result;
}
