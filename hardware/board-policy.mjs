// SilicTS frozen build-time board policy. Project license not selected.
import { createHash } from 'node:crypto';
import { loadBoard, chipForBoard, boardOrigin, retainBoardChip, resolveBoardMemory, PIN_CAPABILITIES } from './board-packages.mjs';
import { resolveDriver } from './drivers.mjs';

function canonical(value) {
	if (Array.isArray(value)) return value.map(canonical);
	if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
	return value;
}
export function boardPolicyHash(policy) {
	const { sha256, ...fields } = policy;
	return createHash('sha256').update(JSON.stringify(canonical(fields))).digest('hex');
}

export function createPolicy(board, hardware, { onboard = false, drivers } = {}) {
	const chip = chipForBoard(board), memory = resolveBoardMemory(board);
	const uart = board.firmware?.consoleUart, peripherals = chip.peripherals;
	const selected = drivers ?? ['display', 'touch', 'audio'].flatMap(kind => hardware[kind] ?
		[resolveDriver(kind, hardware[kind].driver, { chip: board.chip, baseDir: boardOrigin(board)?.directory })] : []);
	const policy = {
		version: board.memory !== undefined ? 3 : hardware.audio ? 2 : 1,
		pins: chip.pins.map(pin => ({ number: pin.number,
			capabilities: pin.capabilities.reduce((mask, item) => mask | (1 << PIN_CAPABILITIES.indexOf(item)), 0),
			available: board.exposedPins.includes(pin.number) && !Object.hasOwn(board.reservedPins, pin.number) })),
		spiPorts: [...chip.spiPorts], i2cPorts: [...chip.i2cPorts], uartPorts: [...chip.uartPorts],
		cpuFrequenciesMHz: [...chip.cpuFrequenciesMHz ?? []],
		flashSizeMiB: memory.flash?.sizeMiB ?? 0,
		consoleUart: uart ? { port: uart.port, tx: uart.tx, rx: uart.rx, baudRate: uart.baudRate } : null,
		backlightPin: onboard ? board.defaultDisplay?.backlightPin ?? null : null,
		peripherals: { adcPins: [...peripherals?.adcPins ?? []], ledcChannels: peripherals?.ledcChannels ?? 0,
			pcntUnits: peripherals?.pcntUnits ?? 0, mcpwmGroups: peripherals?.mcpwmGroups ?? 0, rmtTxChannels: peripherals?.rmtTxChannels ?? 0 },
		drivers: selected.map(driver => ({ id: driver.id, version: driver.version, sha256: driver.sha256, kind: driver.kind,
			transport: driver.transport, geometry: driver.geometry ? {
				nativeWidth: driver.geometry.nativeWidth, nativeHeight: driver.geometry.nativeHeight, exact: driver.geometry.exact,
				rotations: [...driver.geometry.rotations].sort((a, b) => a - b), sizes: (driver.geometry.sizes ?? []).map(size => [...size]),
			} : null, address: driver.address ?? null,
			maxFrequencyHz: driver.maxFrequencyHz })),
	};
	if (policy.version >= 2) policy.i2sPorts = [...chip.i2sPorts ?? []];
	if (policy.version >= 3) policy.psram = memory.psram;
	policy.sha256 = boardPolicyHash(policy);
	return policy;
}

export function validateBoardPolicy(policy) {
	if (!policy || ![1, 2, 3].includes(policy.version) || !/^[0-9a-f]{64}$/.test(policy.sha256) || boardPolicyHash(policy) !== policy.sha256)
		throw new Error('Invalid frozen board policy or SHA-256 mismatch');
	if (JSON.stringify(policy).length > 65536) throw new Error('Board policy exceeds size limit');
	const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
	if (!Array.isArray(policy.pins) || policy.pins.length < 1 || policy.pins.length > 64 ||
		new Set(policy.pins.map(pin => pin.number)).size !== policy.pins.length ||
		policy.pins.some(pin => !integer(pin.number, 0, 63) || !integer(pin.capabilities, 1, 1023) || typeof pin.available !== 'boolean'))
		throw new Error('Invalid frozen board pins');
	for (const key of ['spiPorts', 'i2cPorts', 'uartPorts', 'cpuFrequenciesMHz', ...(policy.version >= 2 ? ['i2sPorts'] : [])]) {
		const values = policy[key], frequency = key === 'cpuFrequenciesMHz';
		if (!Array.isArray(values) || values.length > 16 || new Set(values).size !== values.length || values.some(item => !integer(item, frequency ? 1 : 0, frequency ? 1000 : 15)))
			throw new Error(`Invalid board policy ${key}`);
	}
	if (!integer(policy.flashSizeMiB, 0, 128)) throw new Error('Invalid board flash size');
	if (policy.version >= 3) {
		if (policy.psram !== null) {
			const ram = policy.psram, sizes = ram?.interface === 'quad' ? [2, 4, 8] : ram?.interface === 'octal' ? [4, 8, 16, 32, 64] : [];
			if (!ram || !sizes.includes(ram.sizeMiB) || !policy.flashSizeMiB ||
				Object.keys(ram).some(key => !['sizeMiB', 'interface'].includes(key))) throw new Error('Invalid board PSRAM policy');
		}
	} else if (policy.psram !== undefined) throw new Error('PSRAM requires board policy v3');

	const available = pin => policy.pins.some(item => item.number === pin && item.available);
	if (policy.backlightPin !== null && !available(policy.backlightPin)) throw new Error('Unavailable board backlight pin');
	if (policy.consoleUart !== null) {
		const uart = policy.consoleUart;
		if (!uart || !policy.uartPorts.includes(uart.port) || !available(uart.tx) || !available(uart.rx) || uart.tx === uart.rx || !integer(uart.baudRate, 1, 5000000))
			throw new Error('Invalid board console UART');
	}
	const peripherals = policy.peripherals;
	if (!peripherals || !Array.isArray(peripherals.adcPins) || peripherals.adcPins.length > 64 ||
		new Set(peripherals.adcPins).size !== peripherals.adcPins.length || peripherals.adcPins.some(pin => !policy.pins.some(item => item.number === pin && (item.capabilities & 512))))
		throw new Error('Invalid board ADC capabilities');
	for (const key of ['ledcChannels', 'pcntUnits', 'mcpwmGroups', 'rmtTxChannels']) if (!integer(peripherals[key], 0, 64)) throw new Error('Invalid board peripheral capacity');
	if (!Array.isArray(policy.drivers) || policy.drivers.length > (policy.version >= 2 ? 3 : 2) || new Set(policy.drivers.map(driver => driver.kind)).size !== policy.drivers.length)
		throw new Error('Invalid selected driver policies');
	for (const driver of policy.drivers) {
		if (!(policy.version >= 2 ? ['display', 'touch', 'audio'] : ['display', 'touch']).includes(driver.kind) || !(policy.version >= 2 ? ['spi', 'i2c', 'virtual', 'none', 'i2s'] : ['spi', 'i2c', 'virtual', 'none']).includes(driver.transport) ||
			typeof driver.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(driver.id) ||
			typeof driver.version !== 'string' || driver.version.length > 32 || !/^[0-9a-f]{64}$/.test(driver.sha256) ||
			!integer(driver.maxFrequencyHz, driver.kind === 'audio' ? 1 : 0, driver.kind === 'audio' ? 1000000 : 80000000) || (driver.address !== null && !integer(driver.address, 8, 0x77)))
			throw new Error('Invalid selected driver policy');
		if (driver.kind === 'audio' && (driver.transport !== 'i2s' || driver.geometry !== null)) throw new Error('Invalid selected audio driver policy');
		const geometry = driver.geometry;
		if (geometry !== null && (!geometry || !integer(geometry.nativeWidth, 1, 4096) || !integer(geometry.nativeHeight, 1, 4096) ||
			typeof geometry.exact !== 'boolean' || !Array.isArray(geometry.rotations) || !geometry.rotations.length || geometry.rotations.length > 4 ||
			new Set(geometry.rotations).size !== geometry.rotations.length || geometry.rotations.some(value => ![0, 90, 180, 270].includes(value))))
			throw new Error('Invalid driver geometry');
		if (geometry && (!Array.isArray(geometry.sizes) || geometry.sizes.length > 16 ||
			geometry.sizes.some(size => !Array.isArray(size) || size.length !== 2 || !integer(size[0], 1, geometry.nativeWidth) || !integer(size[1], 1, geometry.nativeHeight))))
			throw new Error('Invalid driver geometry sizes');
	}
	return policy;
}

/** Reconstruct only build-relevant data from the frozen package, never source JSON. */
export function resolveHardwareBoard(hardware) {
	if (!hardware.boardPolicy) return loadBoard(hardware.target);
	const policy = validateBoardPolicy(hardware.boardPolicy);
	const board = { id: hardware.target, name: hardware.target, chip: hardware.chip, revision: hardware.revision,
		exposedPins: policy.pins.filter(pin => pin.available).map(pin => pin.number), reservedPins: {}, pins: {},
		firmware: { flashSizeMiB: policy.flashSizeMiB, ...(policy.consoleUart ? { consoleUart: { ...policy.consoleUart } } : {}) },
		drives: Object.fromEntries((hardware.drives ?? []).map(({ name, ...drive }) => [name, structuredClone(drive)])),
	};
	if (policy.version >= 3 && policy.flashSizeMiB) board.memory = { flash: { sizeMiB: policy.flashSizeMiB },
		...(policy.psram ? { psram: { ...policy.psram } } : {}) };
	if (hardware.display) {
		const display = hardware.display, connection = display.connection;
		board.defaultDisplay = { driver: display.driver, width: display.width, height: display.height, rotation: display.rotation,
			orientation: { mirrorX: display.mirrorX, mirrorY: display.mirrorY, colorOrder: display.colorOrder, invertColor: display.invertColor },
			...(policy.backlightPin !== null ? { backlightPin: policy.backlightPin } : {}) };
		if (connection) {
			const { bus, ...wiring } = connection;
			board.defaultDisplay.bus = structuredClone(hardware.buses?.[bus]);
			board.defaultDisplay.connection = wiring;
		}
	}
	return retainBoardChip(board, resolveHardwareChip(hardware));
}

export function resolveHardwareChip(hardware) {
	if (!hardware.boardPolicy) return chipForBoard(loadBoard(hardware.target));
	const policy = validateBoardPolicy(hardware.boardPolicy);
	return { id: hardware.chip,
		pins: policy.pins.map(pin => ({ number: pin.number, capabilities: PIN_CAPABILITIES.filter((_, bit) => pin.capabilities & (1 << bit)) })),
		spiPorts: policy.spiPorts, i2cPorts: policy.i2cPorts, uartPorts: policy.uartPorts,
		...(policy.version >= 2 ? { i2sPorts: policy.i2sPorts } : {}),
		cpuFrequenciesMHz: policy.cpuFrequenciesMHz, peripherals: policy.peripherals };
}
