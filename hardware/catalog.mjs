// uVM static hardware catalog and resource validation. No project license selected.

import { validatePeripherals } from './peripherals.mjs';
import { resolveDrives } from './storage.mjs';
import { resolveAudio } from './audio.mjs';
import { resolveGuiDefaults, resolveDisplayDefaults, resolveDisplayEdge, resolveDisplayOrientation } from './gui-defaults.mjs';
import { descriptionCatalog, freezeDescription, loadBoard, chipForBoard, boardOrigin } from './board-packages.mjs';
import { resolveDriver } from './drivers.mjs';
import { createPolicy, resolveHardwareBoard, resolveHardwareChip } from './board-policy.mjs';
export { resolveHardwareBoard, resolveHardwareChip } from './board-policy.mjs';

export const CHIP_PROFILES = descriptionCatalog('chips');
const references = Object.create(null);
export const BOARD_PROFILES = descriptionCatalog('boards', process.cwd(), references);
export const BOARD_REFERENCES = freezeDescription(references);

export function listTargets({ all = false, registered = {} } = {}) {
	const boards = { ...BOARD_PROFILES };
	for (const [id, item] of Object.entries(registered)) boards[id] = item.board;
	if (all) for (const [id, board] of Object.entries(BOARD_REFERENCES)) boards[id] ??= board;
	return Object.values(boards).map(({ id, name, chip, defaultDisplay, defaultTouch, referenceOnly, referenceReasons }) => ({
		id, name, chip, display: Boolean(defaultDisplay), touch: Boolean(defaultTouch),
		...(all && { referenceOnly: !!referenceOnly, referenceReasons: referenceReasons ?? [] }),
	}));
}
export function resolveTarget(id = 'desktop') { return loadBoard(id); }
const selectedDrivers = new WeakMap();
export function createBoardPolicy(board, hardware) {
	if (typeof board === 'string') board = resolveTarget(board);
	return createPolicy(board, hardware, { onboard: usesOnboardDisplay(board, hardware.display, hardware.buses), drivers: selectedDrivers.get(hardware) });
}

function integer(value, min, max, label) {
	if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${label} must be an integer from ${min} to ${max}`);
	return value;
}

/** Validate normalized compiler descriptors and produce the application record. */
export function validateHardwareConfig({ target = 'desktop', chip: chipId, revision, boardPolicy, buses = [], gpios = [], uarts = [], peripherals = [], display = null, touch, drives, audio, hardwareRequirements = [] }) {
	const hardware = { target, chip: chipId, revision, boardPolicy, display, touch, buses, drives, audio };
	const board = boardPolicy ? resolveHardwareBoard(hardware) : target && typeof target === 'object' ? target : resolveTarget(target);
	if (drives !== undefined && !Array.isArray(drives)) throw new Error('Storage metadata must be an array');
	const chip = boardPolicy ? resolveHardwareChip(hardware) : chipForBoard(board);
	const driverLookup = (kind, id) => {
		if (boardPolicy) {
			const item = boardPolicy.drivers.find(driver => driver.kind === kind && driver.id === id);
			if (!item) throw new Error(`Unsupported ${kind} driver ${id} in frozen board policy`);
			return { ...item, defaults: { address: item.address }, geometry: item.geometry };
		}
		try { return resolveDriver(kind, id, { chip: board.chip, baseDir: boardOrigin(board)?.directory }); }
		catch (error) { throw new Error(`Unsupported ${kind} driver ${id}: ${error.message}`); }
	};
	const selected = [];
	buses = structuredClone(buses); gpios = structuredClone(gpios); uarts = structuredClone(uarts);
	display = structuredClone(display); touch = structuredClone(touch);
	({ display, touch } = resolveGuiDefaults(board, buses, display, touch, driverLookup));
	if (buses.length > 16 || gpios.length > 64 || !Array.isArray(uarts) || uarts.length > 3) throw new Error('Hardware resource limit exceeded');
	const claimed = new Map();
	function pin(value, label, capability, optional = false) {
		if (optional && (value === null || value === undefined)) return null;
		integer(value, 0, 63, label);
		const description = chip.pins.find(item => item.number === value);
		if (!description || !board.exposedPins.includes(value)) throw new Error(`${label}: GPIO${value} is not exposed by ${board.id}`);
		if (Object.hasOwn(board.reservedPins, value)) throw new Error(`${label}: GPIO${value} is reserved (${board.reservedPins[value]})`);
		for (const required of Array.isArray(capability) ? capability : [capability])
			if (!description.capabilities.includes(required)) throw new Error(`${label}: GPIO${value} does not support ${required}`);
		if (claimed.has(value)) throw new Error(`${label}: GPIO${value} conflicts with ${claimed.get(value)}`);
		claimed.set(value, label);
		return value;
	}
	const ports = new Set();
	buses = buses.map((bus, id) => {
		if (!['spi', 'i2c'].includes(bus.kind)) throw new Error('Unsupported bus kind');
		const available = bus.kind === 'spi' ? chip.spiPorts : chip.i2cPorts;
		if (!available.includes(bus.port)) throw new Error(`Unavailable ${bus.kind} port ${bus.port}`);
		const key = `${bus.kind}${bus.port}`;
		if (ports.has(key)) throw new Error(`Controller ${key} is already open; share its bus handle`);
		ports.add(key);
		const prefix = `Bus ${id}`;
		if (bus.kind === 'spi') return { kind: bus.kind, port: bus.port, pins: {
			sck: pin(bus.pins.sck, `${prefix} SCK`, ['output', 'spi']),
			mosi: pin(bus.pins.mosi, `${prefix} MOSI`, ['output', 'spi']),
			miso: pin(bus.pins.miso, `${prefix} MISO`, ['input', 'spi'], true),
		}, frequencyHz: 0 };
		return { kind: bus.kind, port: bus.port, pins: {
			sda: pin(bus.pins.sda, `${prefix} SDA`, ['input', 'output', 'open-drain', 'i2c']),
			scl: pin(bus.pins.scl, `${prefix} SCL`, ['input', 'output', 'open-drain', 'i2c']),
		}, frequencyHz: integer(bus.frequencyHz ?? 400000, 1, 1000000, 'I2C frequency') };
	});
	gpios = gpios.map((gpio, id) => {
		if (!['input', 'output'].includes(gpio.direction)) throw new Error('Unsupported GPIO direction');
		const pull = gpio.pull ?? 'none';
		if (!['none', 'up', 'down'].includes(pull) || (gpio.direction === 'output' && pull !== 'none')) throw new Error('Invalid GPIO pull configuration');
		const initial = gpio.initial ?? (gpio.direction === 'input' && pull === 'up');
		if (typeof initial !== 'boolean' || (gpio.direction === 'input' && initial !== (pull === 'up'))) throw new Error('Invalid initial GPIO value');
		let interrupt = {};
		if (gpio.onChange != null) {
			if (gpio.direction !== 'input') throw new Error('GPIO onChange requires an input resource');
			if (!['rising', 'falling', 'both'].includes(gpio.edge)) throw new Error('Invalid GPIO interrupt edge');
			interrupt = { onChange: integer(gpio.onChange, 0, 4095, 'GPIO callback function'), edge: gpio.edge,
				debounceMs: integer(gpio.debounceMs, 0, 60000, 'GPIO debounceMs') };
		}
		const capabilities = [gpio.direction, ...(pull === 'none' ? [] : [`pull-${pull}`]), ...(gpio.onChange != null ? ['interrupt'] : [])];
		return { pin: pin(gpio.pin, `GPIO resource ${id}`, capabilities), direction: gpio.direction, initial, pull, ...interrupt };
	});
	peripherals = validatePeripherals(peripherals, chip, pin);
	uarts = uarts.map((uart, id) => {
		if (!uart || !uart.pins || !chip.uartPorts.includes(uart.port)) throw new Error(`Unavailable UART port ${uart?.port}`);
		const key = `uart${uart.port}`;
		if (ports.has(key)) throw new Error(`Controller ${key} is already open; share its UART handle`);
		ports.add(key);
		const parity = uart.parity ?? 'none';
		if (!['none', 'odd', 'even'].includes(parity)) throw new Error('Invalid UART parity');
		if (uart.onReadable != null && uart.onData != null) throw new Error('A UART cannot declare both onReadable and onData callbacks');
		return { port: uart.port, pins: {
			tx: pin(uart.pins.tx, `UART ${id} TX`, ['output', 'uart']),
			rx: pin(uart.pins.rx, `UART ${id} RX`, ['input', 'uart']),
		}, baudRate: integer(uart.baudRate ?? 115200, 1, 5000000, 'UART baud rate'),
		dataBits: integer(uart.dataBits ?? 8, 5, 8, 'UART data bits'), parity,
		stopBits: integer(uart.stopBits ?? 1, 1, 2, 'UART stop bits'),
		onReadable: uart.onReadable == null ? null : integer(uart.onReadable, 0, 4095, 'UART callback function'),
		...(Object.hasOwn(uart, 'onData') ? { onData: uart.onData == null ? null : integer(uart.onData, 0, 4095, 'UART onData callback function') } : {}) };
	});
	if (display) {
		const manifest = driverLookup('display', display.driver);
		selected.push(manifest);
		const driver = manifest.id;
		display.driver = driver;
		const defaults = usesOnboardDisplay(board, display, buses) ||
			(manifest.transport === 'virtual' && board.defaultDisplay?.driver && driverLookup('display', board.defaultDisplay.driver).id === driver && !display.connection)
			? board.defaultDisplay : undefined;
		resolveDisplayDefaults(display, defaults, board.id);
		const width = integer(display.width, 1, 4096, 'Display width');
		const height = integer(display.height, 1, 4096, 'Display height');
		let connection = display.connection ?? null;
		if (manifest.transport === 'virtual' && (board.chip !== 'desktop' || connection)) throw new Error('Virtual displays require the desktop target and no physical connection');
		if (!connection && board.chip !== 'desktop') throw new Error('Hardware displays require a connection');
		if (connection) {
			const bus = buses[integer(connection.bus, 0, buses.length - 1, 'Display bus')];
			if (bus.kind !== manifest.transport || (connection.kind && connection.kind !== bus.kind)) throw new Error(`${driver} does not support this display connection`);
			if (bus.kind === 'spi') connection = { kind: 'spi', bus: connection.bus,
				cs: pin(connection.cs, 'Display CS', 'output', true),
				dc: pin(connection.dc, 'Display DC', 'output'),
				reset: pin(connection.reset, 'Display reset', 'output', true),
				frequencyHz: integer(connection.frequencyHz ?? 20000000, 1, 80000000, 'SPI frequency'),
				mode: integer(connection.mode ?? 0, 0, 3, 'SPI mode'),
			};
			else connection = { kind: 'i2c', bus: connection.bus,
				address: integer(connection.address, 0x08, 0x77, 'I2C address'),
				reset: pin(connection.reset, 'Display reset', 'output', true),
			};
		}
		const calibration = usesOnboardDisplay(board, { ...display, connection }, buses) ? board.defaultDisplay.orientation : undefined;
		const orientation = resolveDisplayOrientation(display, calibration, manifest);
		display = { driver, width, height, connection, ...orientation, ...resolveDisplayEdge(display, defaults) };
		if (usesOnboardDisplay(board, display, buses)) {
			if (board.defaultDisplay.backlightPin != null) pin(board.defaultDisplay.backlightPin, 'Onboard display backlight', 'output');
		}
	}
	if (touch) {
		if (!display) throw new Error('A touch controller requires a rendered display');
		const manifest = driverLookup('touch', touch.driver);
		selected.push(manifest);
		if (manifest.transport === 'virtual') {
			if (board.chip !== 'desktop' || touch.connection) throw new Error('Virtual touch requires the desktop target and no physical connection');
			touch = { driver: manifest.id, connection: null };
		} else if (manifest.transport === 'i2c') {
			validateTouchGeometry(manifest, display.width, display.height);
			const connection = touch.connection;
			if (!connection || connection.kind !== 'i2c') throw new Error(`${manifest.id.toUpperCase()} touch requires an I2C connection`);
			const bus = buses[integer(connection.bus, 0, buses.length - 1, 'Touch bus')];
			if (bus.kind !== 'i2c' || bus.frequencyHz > manifest.maxFrequencyHz) throw new Error(`${manifest.id.toUpperCase()} touch requires an I2C bus at up to ${manifest.maxFrequencyHz} Hz`);
			connection.address ??= manifest.defaults?.address;
			integer(connection.address, 0x08, 0x77, 'Touch I2C address');
			if (manifest.address != null && connection.address !== manifest.address) throw new Error(`${manifest.id.toUpperCase()} touch requires I2C address 0x${manifest.address.toString(16)}`);
			if (display.connection?.kind === 'i2c' && display.connection.bus === connection.bus && display.connection.address === connection.address)
				throw new Error('Touch I2C address conflicts with the display');
			touch = { driver: manifest.id, connection: { kind: 'i2c', bus: connection.bus, address: connection.address,
				reset: pin(connection.reset, 'Touch reset', 'output', true),
				interrupt: pin(connection.interrupt, 'Touch interrupt', 'input', true) },
				...(touch.orientation ? { orientation: touch.orientation } : {}) };
		} else throw new Error(`Unsupported touch driver ${touch.driver}`);
	}
	const selectedAudio = hardwareRequirements.includes('audio') || audio ? resolveAudio(board, chip, { pin, ports, buses, display, touch, driverLookup, selected }, audio) : null;
	const storage = hardwareRequirements.includes('drives') || drives?.length ? resolveDrives(board, chip, { pin, ports }, drives) : [];
	const result = { target: board.id, chip: board.chip, revision: board.revision, buses, gpios, display,
		...(boardPolicy ? { boardPolicy } : {}),
		...(storage.length ? { drives: storage } : {}),
		...(selectedAudio ? { audio: selectedAudio } : {}),
		...(touch !== undefined ? { touch } : {}), ...(uarts.length ? { uarts } : {}), ...(peripherals.length ? { peripherals } : {}) };
	selectedDrivers.set(result, selected);
	return result;
}

/** A touch panel covers the display in one of its two axis orders. */
function validateTouchGeometry(manifest, width, height) {
	const geometry = manifest.geometry;
	if (!geometry) return;
	const dimensions = (a, b) => (geometry.exact ? a === geometry.nativeWidth && b === geometry.nativeHeight : a <= geometry.nativeWidth && b <= geometry.nativeHeight) &&
		(!geometry.sizes?.length || geometry.sizes.some(([w, h]) => w === a && h === b));
	const canSwap = geometry.rotations.includes(90) || geometry.rotations.includes(270);
	if (!dimensions(width, height) && !(canSwap && dimensions(height, width)))
		throw new Error(`${manifest.id.toUpperCase()} dimensions require ${geometry.nativeWidth}x${geometry.nativeHeight} geometry`);
}

/** Physical auxiliaries activate only for the board's complete onboard wiring. */
export function usesOnboardDisplay(board, display, buses) {
	const defaults = board.defaultDisplay;
	if (!defaults?.bus || !display || display.connection?.kind !== defaults.bus.kind) return false;
	if (display.driver !== defaults.driver && display.driver !== resolveDriver('display', defaults.driver, { chip: board.chip, baseDir: boardOrigin(board)?.directory }).id) return false;
	const connection = display.connection, bus = buses[connection.bus];
	const pins = defaults.bus.kind === 'spi' ? ['sck', 'mosi', 'miso'] : ['sda', 'scl'];
	const signals = defaults.bus.kind === 'spi' ? ['cs', 'dc', 'reset'] : ['address', 'reset'];
	return bus?.kind === defaults.bus.kind && bus.port === defaults.bus.port &&
		pins.every(key => (bus.pins[key] ?? null) === (defaults.bus.pins[key] ?? null)) &&
		signals.every(key => (connection[key] ?? null) === (defaults.connection[key] ?? null));
}
