// SilicTS build-time audio wiring validation. Project license not selected.

import { resolveCore } from './cores.mjs';
import { nativeDriverPlatform } from './drivers.mjs';

function object(value, fields, label) {
	if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key)))
		throw new Error(`Invalid audio ${label}`);
}

function checkDriver(driver) {
	if (typeof driver !== 'string' || !driver.length || driver.length > 4096 || /[\0\r\n]/.test(driver)) throw new Error('Invalid audio codec driver');
}

// Passive descriptions do not initialize audio or select native dependencies.
export function validateAudio(board, chip) {
	const audio = board.defaultAudio;
	if (audio === undefined) return;
	if (!resolveCore(board.chip).features.audio) throw new Error(`Chip ${board.chip} does not support a physical audio codec`);
	const integer = (value, min, max, label) => {
		if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid audio ${label}`);
	};
	const used = new Set();
	const pin = (value, capabilities, label) => {
		integer(value, 0, 63, label);
		const description = chip.pins.find(item => item.number === value);
		if (!board.exposedPins.includes(value) || Object.hasOwn(board.reservedPins, value) ||
			!description || capabilities.some(capability => !description.capabilities.includes(capability)))
			throw new Error(`Unavailable audio ${label} GPIO${value}`);
		if (used.has(value)) throw new Error(`Audio pins conflict at GPIO${value}`);
		used.add(value);
	};
	object(audio, ['driver', 'control', 'bus', 'speaker', 'microphone'], 'description');
	checkDriver(audio.driver);
	const control = audio.control;
	object(control, ['kind', 'port', 'pins', 'address', 'frequencyHz'], 'control bus');
	if (control.kind !== 'i2c' || !chip.i2cPorts.includes(control.port)) throw new Error('Invalid audio I2C controller');
	object(control.pins, ['sda', 'scl'], 'I2C pins');
	for (const name of ['sda', 'scl']) pin(control.pins[name], ['input', 'output', 'open-drain', 'i2c'], name);
	integer(control.address, 8, 119, 'I2C address');
	integer(control.frequencyHz, 1, 1000000, 'I2C frequency');
	const bus = audio.bus;
	object(bus, ['kind', 'port', 'pins'], 'data bus');
	if (bus.kind !== 'i2s' || !chip.i2sPorts?.includes(bus.port)) throw new Error('Invalid audio I2S controller');
	object(bus.pins, ['mclk', 'bclk', 'ws', 'dataOut', 'dataIn'], 'I2S pins');
	for (const name of ['bclk', 'ws']) pin(bus.pins[name], ['output'], name);
	for (const name of ['mclk', 'dataOut', 'dataIn']) if (bus.pins[name] !== undefined)
		pin(bus.pins[name], [name === 'dataIn' ? 'input' : 'output'], name);
	if (!audio.speaker && !audio.microphone) throw new Error('Audio requires a speaker or microphone');
	if (Boolean(audio.speaker) !== (bus.pins.dataOut !== undefined) || Boolean(audio.microphone) !== (bus.pins.dataIn !== undefined)) throw new Error('Audio data pins must match the enabled speaker/microphone endpoints');
	if (audio.speaker) {
		object(audio.speaker, ['channels', 'amplifier'], 'speaker');
		integer(audio.speaker.channels, 1, 1, 'speaker channels');
		if (bus.pins.dataOut === undefined) throw new Error('Audio speaker requires MCU dataOut');
		const amplifier = audio.speaker.amplifier;
		if (amplifier !== undefined) {
			object(amplifier, ['enablePin', 'activeLevel'], 'amplifier');
			pin(amplifier.enablePin, ['output'], 'amplifier enable');
			integer(amplifier.activeLevel, 0, 1, 'amplifier active level');
		}
	}
	if (audio.microphone) {
		object(audio.microphone, ['kind', 'model', 'channels'], 'microphone');
		if (audio.microphone.kind !== 'analog') throw new Error('Audio codec microphone must be analog');
		integer(audio.microphone.channels, 1, 1, 'microphone channels');
		if (bus.pins.dataIn === undefined) throw new Error('Audio microphone requires MCU dataIn');
		if (audio.microphone.model !== undefined && (typeof audio.microphone.model !== 'string' || !audio.microphone.model.length || audio.microphone.model.length > 128))
			throw new Error('Invalid audio microphone model');
	}
}

// Only explicitly supplied fields can conflict. Fill board defaults after
// combining the input and output descriptions of their shared codec.
function sharedFields(label, output = {}, input = {}) {
	for (const [name, value] of Object.entries(input))
		if (Object.hasOwn(output, name) && output[name] !== value)
			throw new Error(`Conflicting audio ${label}.${name} for input and output`);
	return { ...output, ...input };
}

function endpoint(options, speaker) {
	object(options, speaker ? ['driver', 'control', 'connection', 'amplifier'] : ['driver', 'control', 'connection'], speaker ? 'output' : 'input');
	if (Object.hasOwn(options, 'driver')) checkDriver(options.driver);
	if (Object.hasOwn(options, 'control'))
		object(options.control, ['port', 'sda', 'scl', 'address', 'frequencyHz'], 'control');
	if (Object.hasOwn(options, 'connection'))
		object(options.connection, ['port', 'mclk', 'bclk', 'ws', speaker ? 'dataOut' : 'dataIn'], 'connection');
	if (Object.hasOwn(options, 'amplifier') && options.amplifier !== null)
		object(options.amplifier, ['enablePin', 'activeLevel'], 'amplifier');
}

function audioPort(kind, value, fallback) {
	if (value === undefined && fallback !== undefined) return fallback;
	const match = typeof value === 'string' && /^(I2C|I2S)(0|[1-9]\d?)$/.exec(value);
	if (!match || match[1] !== kind) throw new Error(`Invalid or missing audio ${kind} port`);
	return Number(match[2]);
}

/** Lower explicit endpoints to the same frozen record as the board default.
 * resolveAudio validates the resulting wiring, driver and pin ownership. */
export function audioConfiguration(board, output, input) {
	if (output == null && input == null) return null;
	if (output != null) endpoint(output, true);
	if (input != null) endpoint(input, false);
	if (output?.driver && input?.driver && output.driver !== input.driver)
		throw new Error('Audio input and output must use the same driver');
	const driver = output?.driver ?? input?.driver ?? board.defaultAudio?.driver;
	if (!driver) throw new Error(`Board ${board.id} has no defaultAudio configuration, specify an audio driver and wiring`);
	// Never carry a codec's amplifier or pin assignments over to another driver.
	const defaults = board.defaultAudio?.driver === driver ? board.defaultAudio : undefined;
	const control = sharedFields('control', output?.control, input?.control);
	const connection = sharedFields('connection', output?.connection, input?.connection);
	const { port, ...signals } = connection;
	const pins = { ...defaults?.bus.pins, ...signals };
	const amplifier = output == null ? null : Object.hasOwn(output, 'amplifier') ? output.amplifier : defaults?.speaker?.amplifier;
	if (output != null && pins.dataOut == null) throw new Error('Audio output requires connection.dataOut');
	if (input != null && pins.dataIn == null) throw new Error('Audio input requires connection.dataIn');
	return {
		driver,
		control: {
			...defaults?.control.pins,
			address: defaults?.control.address,
			frequencyHz: defaults?.control.frequencyHz ?? 400000,
			...control,
			port: audioPort('I2C', control.port, defaults?.control.port),
		},
		i2s: {
			port: audioPort('I2S', port, defaults?.bus.port),
			mclk: pins.mclk ?? null, bclk: pins.bclk, ws: pins.ws,
			dataOut: output != null ? pins.dataOut : null,
			dataIn: input != null ? pins.dataIn : null,
		},
		amplifier: amplifier ? { pin: amplifier.enablePin, activeLevel: amplifier.activeLevel } : null,
		speakerChannels: output != null ? 1 : 0,
		microphoneChannels: input != null ? 1 : 0,
	};
}

/** Resolve selected audio once at build time; descriptions alone claim nothing. */
export function resolveAudio(board, chip, { pin, ports, buses, display, touch, driverLookup, selected }, frozen) {
	const cfg = frozen ?? (() => {
		const audio = board.defaultAudio;
		if (!audio) throw new Error(`Board ${board.id} has no defaultAudio configuration`);
		return { driver: audio.driver,
			control: { port: audio.control.port, ...audio.control.pins, address: audio.control.address, frequencyHz: audio.control.frequencyHz },
			i2s: { port: audio.bus.port, mclk: audio.bus.pins.mclk ?? null, bclk: audio.bus.pins.bclk, ws: audio.bus.pins.ws,
				dataOut: audio.bus.pins.dataOut ?? null, dataIn: audio.bus.pins.dataIn ?? null },
			amplifier: audio.speaker?.amplifier ? { pin: audio.speaker.amplifier.enablePin, activeLevel: audio.speaker.amplifier.activeLevel } : null,
			speakerChannels: audio.speaker?.channels ?? 0, microphoneChannels: audio.microphone?.channels ?? 0 };
	})();
	const { control, i2s, amplifier } = cfg;
	if (!control || !i2s || !Number.isInteger(cfg.speakerChannels) || !Number.isInteger(cfg.microphoneChannels)
		|| cfg.speakerChannels < 0 || cfg.speakerChannels > 1 || cfg.microphoneChannels < 0 || cfg.microphoneChannels > 1)
		throw new Error('Invalid compiled audio configuration');
	const physical = { driver: cfg.driver,
		control: { kind: 'i2c', port: control.port, pins: { sda: control.sda, scl: control.scl }, address: control.address, frequencyHz: control.frequencyHz },
		bus: { kind: 'i2s', port: i2s.port, pins: { bclk: i2s.bclk, ws: i2s.ws,
			...(i2s.mclk != null ? { mclk: i2s.mclk } : {}), ...(i2s.dataOut != null ? { dataOut: i2s.dataOut } : {}), ...(i2s.dataIn != null ? { dataIn: i2s.dataIn } : {}) } },
		...(cfg.speakerChannels ? { speaker: { channels: cfg.speakerChannels, ...(amplifier ? { amplifier: { enablePin: amplifier.pin, activeLevel: amplifier.activeLevel } } : {}) } } : {}),
		...(cfg.microphoneChannels ? { microphone: { kind: 'analog', channels: cfg.microphoneChannels } } : {}),
	};
	if (amplifier && !cfg.speakerChannels) throw new Error('Audio amplifier requires a speaker');
	validateAudio({ ...board, defaultAudio: physical }, chip);
	const driver = driverLookup('audio', cfg.driver);
	if (driver.transport !== 'i2s' || control.frequencyHz > driver.maxFrequencyHz || (driver.address != null && control.address !== driver.address))
		throw new Error('Audio driver does not support this codec connection');
	for (const signal of nativeDriverPlatform(driver, board.chip)?.requiredSignals ?? []) if (i2s[signal] == null) throw new Error(`Audio driver requires ${signal}`);
	selected.push(driver);
	const shared = buses.find(bus => bus.kind === 'i2c' && bus.port === control.port);
	if (shared) {
		if (shared.pins.sda !== control.sda || shared.pins.scl !== control.scl)
			throw new Error('Audio I2C controller requires the same pins as its shared bus');
		for (const resource of [display, touch]) if (resource?.connection?.kind === 'i2c'
			&& buses[resource.connection.bus] === shared && resource.connection.address === control.address)
			throw new Error('Audio I2C address conflicts with another device');
	} else {
		if (ports.has(`i2c${control.port}`)) throw new Error('Audio I2C controller is already open');
		ports.add(`i2c${control.port}`);
		pin(control.sda, 'Audio SDA', ['input', 'output', 'open-drain', 'i2c']);
		pin(control.scl, 'Audio SCL', ['input', 'output', 'open-drain', 'i2c']);
	}
	if (ports.has(`i2s${i2s.port}`)) throw new Error('Audio I2S controller is already open');
	ports.add(`i2s${i2s.port}`);
	for (const [name, capability] of [['mclk','output'], ['bclk','output'], ['ws','output'], ['dataOut','output'], ['dataIn','input']])
		pin(i2s[name], `Audio ${name}`, capability, name !== 'bclk' && name !== 'ws');
	if (amplifier) pin(amplifier.pin, 'Audio amplifier', 'output');
	return { ...structuredClone(cfg), driver: driver.id };
}
