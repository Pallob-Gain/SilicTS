// SilicTS data-only board import from the pinned Arduino-ESP32 source. MIT licensed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ESP_VERSIONS, toolchainPaths } from './toolchain-paths.mjs';
import { firmwareCores } from '../hardware/cores.mjs';
import { loadBoard, loadChip, validateBoard } from '../hardware/board-packages.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const boardsDirectory = path.join(project, 'hardware/boards');
const read = file => fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');
const validId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const validAlias = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

// The first entry of each menu is Arduino's default. Only consume data fields.
// Never execute a recipe, evaluate a preprocessor expression or copy build flags.
export function boardDefaults(text) {
	const fields = new Map();
	for (const line of text.split(/\r?\n/)) {
		const item = /^([^.#\s]+)\.([^=]+)=(.*)$/.exec(line);
		if (!item) continue;
		const [, id, key, value] = item;
		if (!fields.has(id)) fields.set(id, new Map());
		fields.get(id).set(key, value.trim());
	}
	const results = [];
	for (const [id, properties] of fields) {
		if (!properties.has('name')) continue;
		if (!validId.test(id)) throw new Error('Invalid board ID ' + id);
		const defaults = new Map(), build = new Map(properties);
		for (const key of properties.keys()) {
			const option = /^menu\.([^.]+)\.([^.]+)$/.exec(key);
			if (option && !defaults.has(option[1])) defaults.set(option[1], option[2]);
		}
		for (const [key, value] of properties) {
			const item = /^menu\.([^.]+)\.([^.]+)\.(build\..+)$/.exec(key);
			if (item && defaults.get(item[1]) === item[2]) build.set(item[3], value);
		}
		results.push({ id, name: properties.get('name'), build, defaults });
	}
	return results;
}

const pinMacro = /^(?:(?:TX|RX|SDA|SCL|SCK|SS|MISO|MOSI|A|D|T|IO|GPIO|LED|BUTTON|BTN|SW|DAC)\d*|BUILTIN_LED|LED_BUILTIN|LED_RED|LED_BLUE|LED_GREEN|BUTTON_BUILTIN|BUILTIN_BUTTON|USER_BUTTON|RGB_BUILTIN|PIN_RGB_LED|PIN_NEOPIXEL|PIN_[A-Z]+_\w+|(?:[A-Z0-9]+_)*(?:SDA|SCL|TX|RX|CS|SCK|CLK|MOSI|MISO|RESET|RST|IRQ|BUTTON|LED|PIN))$/;
const nonPins = /(?:^|_)(?:WIDTH|HEIGHT|BRIGHTNESS|NUM_PIXELS|COUNT|ADDRESS|FREQUENCY|PCA|LEVEL|INVERTED|ACTIVE|ACTIVE_LOW|ACTIVE_HIGH)(?:_|$)/;

// Recognize only unconditional, single-valued GPIO constants. Arduino uses
// synthetic RGB IDs such as SOC_GPIO_PIN_COUNT + GPIO; these are not pins.
export function pinAliases(text) {
	const values = new Map(), candidates = new Set(), ambiguous = new Set();
	let conditional = 0;
	const clean = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
	for (const raw of clean.split('\n')) {
		const line = raw.trim();
		if (/^#\s*if(?:n?def)?\b/.test(line)) {
			if (conditional || !/^#\s*ifndef\s+(?:Pins_Arduino_h|_D32_CORE_H_)$/.test(line)) conditional++;
			continue;
		}
		if (/^#\s*endif\b/.test(line)) { conditional = Math.max(conditional - 1, 0); continue; }
		if (conditional) continue;
		const typed = /^static\s+(?:const|constexpr)\s+(?:uint8_t|int|gpio_num_t)\s+(\w+)\s*=\s*([^;]+);$/.exec(line);
		const item = typed ?? /^#\s*define\s+(\w+)\s+(.+)$/.exec(line);
		if (!item) continue;
		const name = item[1], expression = item[2].trim().replace(/^\(([^()]+)\)$/, '$1').trim();
		if (name === expression || !validAlias.test(name) || nonPins.test(name)) continue;
		if (typed || pinMacro.test(name)) candidates.add(name);
		if (values.has(name) && values.get(name) !== expression) ambiguous.add(name);
		values.set(name, expression);
	}
	const result = Object.create(null);
	function physicalPin(value) {
		const seen = new Set();
		while (values.has(value) && !ambiguous.has(value) && !seen.has(value)) {
			seen.add(value);
			value = values.get(value);
		}
		const match = /^(?:GPIO_NUM_)?(0|[1-9]\d*|0x[\da-f]+)[uU]?$/.exec(value);
		if (match && Number(match[1]) < 64) return Number(match[1]);
	}
	for (const name of [...candidates].sort(compare)) {
		const pin = physicalPin(name);
		if (pin !== undefined) result[name] = pin;
	}
	// Only a named RGB data line may be recovered from the synthetic LED
	// identifier. A WS2812 data pin cannot drive the simple Blink template.
	for (const name of ['RGB_BUILTIN', 'LED_BUILTIN']) {
		if (ambiguous.has(name)) continue;
		const rgb = /^(?:SOC_GPIO_PIN_COUNT\s*\+\s*(\w+)|(\w+)\s*\+\s*SOC_GPIO_PIN_COUNT)$/.exec(values.get(name));
		if (!rgb) continue;
		const data = physicalPin(rgb[1] ?? rgb[2]);
		if (data !== undefined) result.PIN_RGB_LED ??= data;
	}
	return result;
}

function readVariant(base, variant) {
	if (!validId.test(variant ?? '')) throw new Error('Invalid variant ' + variant);
	const file = path.join(base, 'variants', variant, 'pins_arduino.h');
	if (!fs.existsSync(file)) return '';
	let header = read(file);
	// Use the literal hardware-numbered branch, never Arduino's sequential Dx values.
	if (variant === 'arduino_nano_nora') {
		const mapping = /^#if defined\(BOARD_HAS_PIN_REMAP\) && !defined\(BOARD_USES_HW_GPIO_NUMBERS\)\n[\s\S]*?^#else\n([\s\S]*?)^#endif\s*$/m;
		header = header.replace(mapping, '$1');
	}
	// The pinned D32 variants share literal constants in this one local header.
	return /^#include <(?:\.\.\/d32\/)?d32_core\.h>/m.test(header)
		? read(path.join(base, 'variants/d32/d32_core.h')) + '\n' + header : header;
}

function sourceMemory(name, build, settings, reasons) {
	const flash = /^(\d+)MB(?:\s+\(\d+Mb\))?$/i.exec(build.get('build.flash_size'));
	if (!flash) { reasons.push('No verified default flash size.'); return; }
	const memory = { flash: { sizeMiB: Number(flash[1]) } };
	const psram = build.get('build.psram_type');
	const mode = psram === 'qspi' ? 'quad' : psram === 'opi' ? 'octal' : undefined;
	if (settings.psramDefaultEnabled) {
		if (mode) settings.psramInterface = mode;
		const size = /\b(\d+)\s*MB?\s+PSRAM\b/i.exec(name) ?? /\bESP32-S3R(\d+)N\d+\b/i.exec(name);
		// Arduino ABX00083 data sheet confirms the module's 8 MiB of embedded PSRAM.
		const sizeMiB = settings.variant === 'arduino_nano_nora' ? 8 : Number(size?.[1]);
		if (sizeMiB && mode) memory.psram = { sizeMiB, interface: mode };
		else settings.notes.push('SilicTS leaves PSRAM disabled because its size or interface is unspecified.');
	}
	return memory;
}

function profile(base, { id, name, build, defaults }, definitions) {
	const chip = build.get('build.mcu'), variant = build.get('build.variant');
	const reasons = [], facts = definitions.get(chip);
	if (!facts) reasons.push('Unsupported chip ' + chip + '.');
	const header = readVariant(base, variant);
	if (!header) reasons.push('Missing pin definitions.');
	const remapped = header.includes('BOARD_HAS_PIN_REMAP');
	if (remapped) reasons.push('Arduino logical pin numbering requires a verified GPIO mapping.');
	const aliases = remapped ? {} : pinAliases(header);
	// The NoU3 header only names its strapping LED. Its hardware guide
	// documents S1-S4 and G8/G9 as direct GPIOs. See hardware/boards/README.md.
	if (variant === 'alfredo-nou3') Object.assign(aliases, { S1: 4, S2: 5, S3: 6, S4: 7, G8: 8, G9: 9 });
	const settings = { id, version: ESP_VERSIONS.arduino, variant, notes: [],
		psramDefaultEnabled: /\bBOARD_HAS_PSRAM\b/.test((build.get('build.defines') ?? '').replaceAll('-D', ' ') + ' ' +
			(build.get('build.psram') ?? '').replaceAll('-D', ' ')),
		flashMode: build.get('build.flash_mode'), flashFrequency: build.get('build.flash_freq'),
		partitions: build.get('build.partitions'), menu: Object.fromEntries([...defaults].filter(([key]) =>
			['FlashSize', 'FlashMode', 'PSRAM', 'Revision', 'CDCOnBoot', 'UploadMode'].includes(key))) };
	const memory = sourceMemory(name, build, settings, reasons);
	if (facts && memory) {
		const capability = facts.core.memory;
		if (!capability.flashMiB.includes(memory.flash.sizeMiB)) reasons.push('Unsupported default flash size: ' + memory.flash.sizeMiB + ' MiB.');
		if (memory.psram && !capability.supportsPsram && !capability.requiresPsram) {
			settings.notes.push('SilicTS leaves PSRAM disabled because the core does not support it.');
			delete memory.psram;
		}
		if (capability.requiresPsram && !memory.psram) reasons.push('This core requires verified PSRAM settings.');
	}
	const pins = Object.create(null);
	for (const [key, pin] of Object.entries(aliases)) {
		if (!facts || facts.io.has(pin)) pins[key] = pin;
	}
	for (const [from, to] of [['TX', 'UART_TX'], ['RX', 'UART_RX'], ['SDA', 'I2C_SDA'], ['SCL', 'I2C_SCL'],
		['LED_BUILTIN', 'STATUS_LED'], ['BUILTIN_LED', 'STATUS_LED'], ['BUTTON_BUILTIN', 'BUTTON'], ['BUILTIN_BUTTON', 'BUTTON']]) {
		if (to === 'STATUS_LED' && pins[from] === pins.PIN_RGB_LED) continue;
		if (pins[from] !== undefined) pins[to] ??= pins[from];
	}
	const exposedPins = [...new Set(Object.values(pins))].sort((a, b) => a - b);
	const reservedPins = {};
	for (const pin of exposedPins) {
		pins['GPIO' + pin] = pin;
		if (!facts) continue;
		const reason = facts.reference.reservedPins[pin];
		if (reason) reservedPins[pin] = reason;
		else if (!facts.reference.exposedPins.includes(pin)) reservedPins[pin] = 'Reserved or unavailable on the chip reference profile';
	}
	const { TX: tx, RX: rx } = pins;
	let firmware;
	if (facts && tx !== rx && !reservedPins[tx] && !reservedPins[rx] &&
		facts.io.get(tx)?.includes('output') && facts.io.get(rx)?.includes('input')) {
		const { uartPort: port, baudRate } = facts.core.console;
		firmware = { consoleUart: { port, tx, rx, baudRate } };
	} else if (facts) settings.notes.push('SilicTS omits the console UART because TX and RX could not both be confirmed.');
	// Never combine half a variant pair with a generic UART pin. Also protect
	// bootloader UART pads even if a variant uses a different application UART.
	if (facts) {
		const boot = facts.reference.firmware?.consoleUart;
		for (const pin of [tx, rx, boot?.tx, boot?.rx]) {
			if (exposedPins.includes(pin) && (!firmware || (pin !== tx && pin !== rx))) {
				reservedPins[pin] ??= 'UART pin';
			}
		}
	}
	// A verified console pair is enough for a headless program. Keep the
	// protections on every other pin, even if the variant calls it an LED.
	if (!exposedPins.some(pin => !reservedPins[pin] && pin !== tx && pin !== rx)) {
		if (firmware?.consoleUart) settings.notes.push('Only the UART console pins are available. Use the Hello starter.');
		else reasons.push('No confirmed free GPIO pins.');
	}
	if (!settings.notes.length) delete settings.notes;
	return { format: 'silicts-board-v1', id, name, chip, module: variant, revision: '1',
		arduino: settings, ...(reasons.length ? { referenceOnly: true, referenceReasons: reasons } : {}),
		memory, firmware, exposedPins, reservedPins, pins };
}

export function generateBoards(base) {
	if (JSON.parse(read(path.join(base, 'package.json'))).version !== ESP_VERSIONS.arduino)
		throw new Error('Expected Arduino-ESP32 ' + ESP_VERSIONS.arduino);
	const definitions = new Map();
	for (const core of firmwareCores.filter(core => core.platform === 'esp-idf')) {
		const chip = loadChip(core.id, { project });
		const reference = loadBoard('uvm-' + core.id + '-reference', { project });
		definitions.set(core.id, { core, chip, reference, io: new Map(chip.pins.map(pin => [pin.number, pin.capabilities])) });
	}
	const result = [];
	for (const source of boardDefaults(read(path.join(base, 'boards.txt')))) {
		if (source.id === 'esp32_family' && source.build.get('hide') === 'true' && !source.build.has('build.mcu')) continue;
		const board = profile(base, source, definitions);
		if (!board.referenceOnly) validateBoard(board, definitions.get(board.chip).chip);
		result.push(board);
	}
	if (new Set(result.map(b => b.id.toLowerCase())).size !== result.length) throw new Error('Board IDs collide');
	return result;
}

function main(args) {
	const check = args.includes('--check'), positional = args.filter(arg => arg !== '--check');
	if (positional.length > 1) throw new Error('Usage: node tools/import-arduino-boards.mjs [ARDUINO_ESP32] [--check]');
	const source = positional[0] ?? path.join(toolchainPaths().packages, 'arduino-esp32');
	const boards = generateBoards(path.resolve(source));
	const outputs = boards.map(board => {
		const file = path.join(boardsDirectory, board.id + '.json');
		const existing = fs.existsSync(file) ? read(file) : '';
		if (existing && JSON.parse(existing).arduino?.id !== board.id) throw new Error('Manually maintained board: ' + file);
		const text = JSON.stringify(board, null, '\t') + '\n';
		return { file, text, changed: text !== existing };
	});
	for (const { file, text, changed } of outputs) if (changed) {
		if (check) throw new Error('Outdated board reference: ' + file);
		fs.writeFileSync(file, text);
	}
	const count = boards.filter(board => board.referenceOnly).length;
	console.log(boards.length + ' Arduino-ESP32 boards: ' + (boards.length - count) + ' buildable, ' + count + ' reference only');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
