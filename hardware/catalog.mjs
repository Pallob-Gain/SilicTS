// uVM static hardware catalog and resource validation. No project license selected.

import fs from 'node:fs';
import ts from 'typescript';
import { validatePeripherals } from './peripherals.mjs';
import { resolveDrives } from './storage.mjs';
import { resolveGuiDefaults, resolveDisplayDefaults, resolveDisplayOrientation } from './gui-defaults.mjs';

// Descriptions are data expressed in TypeScript, never imported/evaluated as code.
function readDescription(relative) {
	const name = new URL(relative, import.meta.url);
	const source = fs.readFileSync(name, 'utf8');
	if (Buffer.byteLength(source) > 131072) throw new Error(`Hardware description too large: ${relative}`);
	const file = ts.createSourceFile(name.pathname, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
	if (file.parseDiagnostics.length) throw new Error(`Invalid hardware description: ${relative}`);
	function literal(node) {
		if (ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) return literal(node.expression);
		if (ts.isStringLiteral(node)) return node.text;
		if (ts.isNumericLiteral(node)) return Number(node.text);
		if (node.kind === ts.SyntaxKind.NullKeyword) return null;
		if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
		if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
		if (ts.isArrayLiteralExpression(node)) return node.elements.map(literal);
		if (ts.isObjectLiteralExpression(node)) {
			const result = Object.create(null);
			for (const property of node.properties) {
				if (!ts.isPropertyAssignment(property) || (!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name))) break;
				const key = property.name.text;
				if (Object.hasOwn(result, key)) throw new Error(`Duplicate hardware field ${key}`);
				result[key] = literal(property.initializer);
			}
			if (Object.keys(result).length === node.properties.length) return result;
		}
		throw new Error(`Hardware description ${relative} requires literal data`);
	}
	let result;
	for (const statement of file.statements) {
		if (ts.isImportDeclaration(statement) && statement.importClause?.isTypeOnly) continue;
		if (ts.isExportAssignment(statement) && !statement.isExportEquals && !result) result = literal(statement.expression);
		else throw new Error(`Unsupported statement in hardware description ${relative}`);
	}
	if (!result) throw new Error(`Missing hardware description in ${relative}`);
	return result;
}

function freeze(value) {
	if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
	return value;
}

export const CHIP_PROFILES = freeze(Object.fromEntries(['desktop', 'esp32s3'].map(id => [id, readDescription(`chips/${id}.ts`)])));
export const BOARD_PROFILES = freeze(Object.fromEntries(['desktop', 'uvm-esp32s3-reference', 'hosyond-esp32s3-2.8cap'].map(id => [id, readDescription(`boards/${id}.ts`)])));
export const DISPLAY_DRIVERS = freeze({ virtual: { transport: null }, st7789: { transport: 'spi' }, ili9341: { transport: 'spi' }, ssd1306: { transport: 'i2c' } });

export function resolveTarget(id = 'desktop') {
	if (typeof id !== 'string' || !Object.hasOwn(BOARD_PROFILES, id))
		throw new Error(`Unknown target ${String(id)}; available targets: ${Object.keys(BOARD_PROFILES).join(', ')}`);
	return BOARD_PROFILES[id];
}

function integer(value, min, max, label) {
	if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${label} must be an integer from ${min} to ${max}`);
	return value;
}

/** Validate normalized compiler descriptors and produce the application record. */
export function validateHardwareConfig({ target = 'desktop', buses = [], gpios = [], uarts = [], peripherals = [], display = null, touch, drives, hardwareRequirements = [] }) {
	const board = resolveTarget(target);
	if (drives !== undefined && !Array.isArray(drives)) throw new Error('Storage metadata must be an array');
	const chip = CHIP_PROFILES[board.chip];
	buses = structuredClone(buses); gpios = structuredClone(gpios); uarts = structuredClone(uarts);
	display = structuredClone(display); touch = structuredClone(touch);
	({ display, touch } = resolveGuiDefaults(board, buses, display, touch));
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
		if (!Object.hasOwn(DISPLAY_DRIVERS, display.driver)) throw new Error(`Unsupported display driver ${display.driver}`);
		const { driver } = display;
		const defaults = usesOnboardDisplay(board, display, buses) ||
			(driver === 'virtual' && board.defaultDisplay?.driver === 'virtual' && !display.connection)
			? board.defaultDisplay : undefined;
		resolveDisplayDefaults(display, defaults, board.id);
		const width = integer(display.width, 1, 4096, 'Display width');
		const height = integer(display.height, 1, 4096, 'Display height');
		if (driver === 'st7789' && (Math.max(width, height) > 320 || Math.min(width, height) > 240)) throw new Error('ST7789 display must fit 240x320 or 320x240');
		if (driver === 'ili9341' && !((width === 240 && height === 320) || (width === 320 && height === 240))) throw new Error('ILI9341 display requires 240x320 or 320x240');
		if (driver === 'ssd1306' && (width !== 128 || ![32, 64].includes(height))) throw new Error('SSD1306 supports 128x32 or 128x64 in this prototype');
		let connection = display.connection ?? null;
		if (driver === 'virtual' && (board.chip !== 'desktop' || connection)) throw new Error('Virtual displays require the desktop target and no physical connection');
		if (!connection && board.chip !== 'desktop') throw new Error('Hardware displays require a connection');
		if (connection) {
			const bus = buses[integer(connection.bus, 0, buses.length - 1, 'Display bus')];
			if (bus.kind !== DISPLAY_DRIVERS[driver].transport || (connection.kind && connection.kind !== bus.kind)) throw new Error(`${driver} does not support this display connection`);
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
		const orientation = resolveDisplayOrientation(display, calibration);
		display = { driver, width, height, connection, ...orientation };
		if (usesOnboardDisplay(board, display, buses)) {
			if (board.defaultDisplay.backlightPin != null) pin(board.defaultDisplay.backlightPin, 'Onboard display backlight', 'output');
			// Metadata from packages before UVM16 omitted touch entirely. Preserve
			// their implicit onboard controller; explicit null means display-only.
			const legacyTouch = touch === undefined ? board.defaultTouch : null;
			if (legacyTouch?.driver === 'ft6336g') {
				if (ports.has(`i2c${legacyTouch.port}`)) throw new Error('Onboard touch requires its dedicated I2C controller');
				pin(legacyTouch.sda, 'Onboard touch SDA', ['input', 'output', 'i2c']);
				pin(legacyTouch.scl, 'Onboard touch SCL', ['output', 'i2c']);
				pin(legacyTouch.reset, 'Onboard touch reset', 'output');
				pin(legacyTouch.interrupt, 'Onboard touch interrupt', 'input');
			}
		}
	}
	if (touch) {
		if (!display) throw new Error('A touch controller requires a rendered display');
		if (touch.driver === 'virtual') {
			if (board.chip !== 'desktop' || touch.connection) throw new Error('Virtual touch requires the desktop target and no physical connection');
			touch = { driver: 'virtual', connection: null };
		} else if (touch.driver === 'ft6336g') {
			if (!((display.width === 240 && display.height === 320) || (display.width === 320 && display.height === 240)))
				throw new Error('FT6336G touch requires a 240x320 or 320x240 display');
			const connection = touch.connection;
			if (!connection || connection.kind !== 'i2c') throw new Error('FT6336G touch requires an I2C connection');
			const bus = buses[integer(connection.bus, 0, buses.length - 1, 'Touch bus')];
			if (bus.kind !== 'i2c' || bus.frequencyHz > 400000) throw new Error('FT6336G touch requires an I2C bus at up to 400000 Hz');
			if (connection.address !== 0x38) throw new Error('FT6336G touch requires I2C address 0x38');
			if (display.connection?.kind === 'i2c' && display.connection.bus === connection.bus && display.connection.address === connection.address)
				throw new Error('Touch I2C address conflicts with the display');
			touch = { driver: 'ft6336g', connection: { kind: 'i2c', bus: connection.bus, address: connection.address,
				reset: pin(connection.reset, 'Touch reset', 'output', true),
				interrupt: pin(connection.interrupt, 'Touch interrupt', 'input', true) },
				...(touch.orientation ? { orientation: touch.orientation } : {}) };
		} else throw new Error(`Unsupported touch driver ${touch.driver}`);
	}
	const storage = hardwareRequirements.includes('drives') || drives?.length ? resolveDrives(board, chip, { pin, ports }, drives) : [];
	return { target: board.id, chip: board.chip, revision: board.revision, buses, gpios, display,
		...(storage.length ? { drives: storage } : {}),
		...(touch !== undefined ? { touch } : {}), ...(uarts.length ? { uarts } : {}), ...(peripherals.length ? { peripherals } : {}) };
}

/** Physical auxiliaries activate only for the board's complete onboard wiring. */
export function usesOnboardDisplay(board, display, buses) {
	const defaults = board.defaultDisplay;
	if (!defaults?.bus || display?.driver !== defaults.driver || display.connection?.kind !== 'spi') return false;
	const connection = display.connection, bus = buses[connection.bus];
	return bus?.kind === defaults.bus.kind && bus.port === defaults.bus.port &&
		bus.pins.sck === defaults.bus.pins.sck && bus.pins.mosi === defaults.bus.pins.mosi &&
		(bus.pins.miso ?? null) === defaults.bus.pins.miso &&
		(connection.cs ?? null) === defaults.connection.cs && connection.dc === defaults.connection.dc &&
		(connection.reset ?? null) === defaults.connection.reset;
}
