// SilicTS ESP32-S3 build-time peripheral resolver. MIT licensed.
// The desktop chip emulates this same controller layout.
const controllers = {
	ledc: { capacity: 'ledcChannels', max: 4 },
	pcnt: { capacity: 'pcntUnits', max: 4 },
	mcpwm: { capacity: 'mcpwmGroups', max: 2 },
	rmt: { capacity: 'rmtTxChannels', max: 4 },
};

function integer(value, min, max, label) {
	if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${label} must be an integer from ${min} to ${max}`);
	return value;
}

// Resolve both SDK requests and the already resolved descriptors rechecked
// when building firmware. Only the latter contain wire units and channel IDs.
function descriptor(request, kind, pin, capabilities, label) {
	const record = { kind, pin, channel: request.channel, frequency: 0, resolution: 0, initialDuty: 0, filterNs: 0, attenuation: 0 };
	if (request.id !== undefined) record.id = request.id;
	switch (kind) {
		case 'adc': {
			if (pin < 1 || pin > 10 || !capabilities.adcPins?.includes(pin)) throw new Error(`${label}: GPIO${pin} is not an available ADC1 pin`);
			record.channel = pin - 1;
			if (request.channel != null && request.channel !== record.channel) throw new Error(`${label}: incorrect ADC1 channel for GPIO${pin}`);
			record.resolution = 12;
			record.attenuation = request.attenuationDb === undefined
				? integer(request.attenuation ?? 3, 0, 3, 'ADC attenuation') : [0, 2.5, 6, 12].indexOf(request.attenuationDb);
			if (record.attenuation < 0) throw new Error('ADC attenuationDb must be 0, 2.5, 6 or 12');
			break;
		}
		case 'ledc': {
			record.frequency = integer(request.frequencyHz ?? request.frequency, 1, 40000, 'LEDC frequencyHz');
			record.resolution = integer(request.resolutionBits ?? request.resolution ?? 10, 1, 14, 'LEDC resolutionBits');
			const divider = 80000000 / (record.frequency * 2 ** record.resolution);
			if (divider < 1 || divider > 1023) throw new Error('LEDC frequency/resolution combination is outside the supported APB divider range');
			record.initialDuty = request.initialDuty ?? 0;
			break;
		}
		case 'pcnt':
		case 'encoder':
			record.resolution = kind === 'encoder' ? 4 : 1;
			record.filterNs = integer(request.filterNs ?? 1000, 0, 10000, 'PCNT filterNs');
			break;
		case 'mcpwm':
			record.frequency = integer(request.frequencyHz ?? request.frequency, 50, 20000, 'MCPWM frequencyHz');
			if (1000000 % record.frequency !== 0) throw new Error('MCPWM frequencyHz must divide the 1 MHz timer resolution exactly');
			record.initialDuty = request.initialDuty ?? 0;
			break;
		case 'rmt':
			record.frequency = request.resolutionHz === undefined ? request.frequency ?? 1000000 : request.resolutionHz;
			if (record.frequency !== 1000000) throw new Error('RMT currently requires a 1000000 Hz tick resolution');
			break;
		case 'encoder-generator':
			record.frequency = integer(request.frequencyHz ?? request.frequency, 10, 25000, 'Encoder frequencyHz');
			if (250000 % record.frequency !== 0) throw new Error('Encoder frequencyHz must divide 250000 exactly for equal quarter periods');
			break;
		default:
			throw new Error(`Unavailable peripheral ${kind}`);
	}
	return record;
}

function allocate(controller, requests, capabilities) {
	const { capacity, max } = controllers[controller];
	const limit = integer(capabilities[capacity], 0, max, capacity);
	const automatic = [];
	let reserved = 0;
	for (const { record, label } of requests) {
		const slots = record.kind === 'encoder-generator' ? 2 : 1;
		const channel = record.channel;
		if (channel == null) {
			automatic.push({ record, slots });
			continue;
		}
		if (!Number.isInteger(channel) || channel < 0 || channel + slots > limit) throw new Error(`${label}: channel exceeds controller capacity (${limit})`);
		for (let slot = channel; slot < channel + slots; slot++) {
			if (reserved & (1 << slot)) throw new Error(`${label}: channel ${slot} is already configured`);
			reserved |= 1 << slot;
		}
	}
	// Try the original first-fit order. Only reconsider a choice if it would
	// strand a later contiguous RMT pair. At most four slots are available.
	function assign(index, used) {
		if (index === automatic.length) return true;
		const { record, slots } = automatic[index];
		for (let channel = 0; channel + slots <= limit; channel++) {
			const mask = ((1 << slots) - 1) << channel;
			if (used & mask) continue;
			if (assign(index + 1, used | mask)) {
				record.channel = channel;
				return true;
			}
		}
		return false;
	}
	if (!assign(0, reserved)) throw new Error(`${controller.toUpperCase()}: controller capacity exceeded (${limit})`);
}

export function resolvePeripherals(resources, chip, claimPin) {
	const capabilities = chip.peripherals;
	const groups = new Map();
	let encoderGenerators = 0;
	const result = resources.map((request, index) => {
		const kind = request?.kind === 'pwm' ? 'ledc' : request?.kind;
		if (!capabilities || typeof kind !== 'string') throw new Error(`Unavailable peripheral ${kind}`);
		const label = `${kind.toUpperCase()} resource ${index}`;
		const encoder = kind === 'encoder' || kind === 'encoder-generator';
		const direction = kind === 'adc' || kind === 'pcnt' || kind === 'encoder' ? 'input' : 'output';
		const pin = claimPin(request.pin, label, kind === 'adc' ? [direction, 'adc'] : [direction]);
		const record = descriptor(request, kind, pin, capabilities, label);
		if (encoder) record.pinB = claimPin(request.pinB, `${label} phase B`, [direction]);
		else if (request.pinB !== undefined) throw new Error(`${label}: a second pin is only supported for encoder resources`);
		if (kind === 'encoder-generator' && ++encoderGenerators > 1) throw new Error('Only one synchronized encoder generator is supported');
		if (kind !== 'adc') {
			const controller = kind === 'encoder' ? 'pcnt' : kind === 'encoder-generator' ? 'rmt' : kind;
			if (!groups.has(controller)) groups.set(controller, []);
			groups.get(controller).push({ record, label });
		}
		return record;
	});
	for (const [controller, requests] of groups) allocate(controller, requests, capabilities);
	return result;
}
