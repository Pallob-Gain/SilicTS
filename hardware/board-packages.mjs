// SilicTS data-only board/platform discovery. Project license not selected.
import { firmwareCores } from './cores.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { validateAudio } from './audio.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const origins = new WeakMap();
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
export const PIN_CAPABILITIES = Object.freeze(['input', 'output', 'pull-up', 'pull-down', 'open-drain', 'interrupt', 'spi', 'i2c', 'uart', 'adc']);

export function freezeDescription(value) {
	if (value && typeof value === 'object') { Object.values(value).forEach(freezeDescription); Object.freeze(value); }
	return value;
}

/** Parse legacy literal TS as data. Never import or evaluate a board file. */
export function readDescription(filename) {
	const source = fs.readFileSync(filename, 'utf8');
	if (Buffer.byteLength(source) > 131072) throw new Error(`Hardware description too large: ${filename}`);
	const file = ts.createSourceFile(filename, source, ts.ScriptTarget.ES2022, true,
		filename.endsWith('.json') ? ts.ScriptKind.JSON : ts.ScriptKind.TS);
	if (file.parseDiagnostics.length) throw new Error(`Invalid hardware description: ${filename}`);
	function literal(node, depth = 0) {
		if (depth > 24) throw new Error('Hardware description exceeds nesting limit');
		if (ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) return literal(node.expression, depth);
		if (ts.isStringLiteral(node)) return node.text;
		if (ts.isNumericLiteral(node)) return Number(node.text);
		if (node.kind === ts.SyntaxKind.NullKeyword) return null;
		if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
		if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
		if (ts.isArrayLiteralExpression(node)) return node.elements.map(item => literal(item, depth + 1));
		if (ts.isObjectLiteralExpression(node)) {
			const result = Object.create(null);
			for (const property of node.properties) {
				if (!ts.isPropertyAssignment(property) || (!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name))) break;
				const key = property.name.text;
				if (Object.hasOwn(result, key)) throw new Error(`Duplicate hardware field ${key}`);
				if (['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error(`Invalid hardware field ${key}`);
				result[key] = literal(property.initializer, depth + 1);
			}
			if (Object.keys(result).length === node.properties.length) return result;
		}
		throw new Error(`Hardware description ${filename} requires literal data`);
	}
	if (filename.endsWith('.json')) {
		// JSON.parse enforces JSON syntax; the AST walk also rejects duplicate keys.
		JSON.parse(source);
		if (file.statements.length !== 1 || !ts.isExpressionStatement(file.statements[0])) throw new Error('Expected a JSON hardware object');
		return literal(file.statements[0].expression);
	}
	let result;
	for (const statement of file.statements) {
		if (ts.isImportDeclaration(statement) && statement.importClause?.isTypeOnly) continue;
		if (ts.isExportAssignment(statement) && !statement.isExportEquals && !result) result = literal(statement.expression);
		else throw new Error(`Unsupported statement in hardware description ${filename}`);
	}
	if (!result) throw new Error(`Missing hardware description in ${filename}`);
	return result;
}

function object(value, label) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
	return value;
}
function integer(value, min, max, label) {
	if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${label} must be an integer from ${min} to ${max}`);
}
function numbers(value, min, max, limit, label) {
	if (!Array.isArray(value) || value.length > limit || new Set(value).size !== value.length) throw new Error(`Invalid ${label}`);
	for (const item of value) integer(item, min, max, label);
}
/** Build-host memory contract; legacy ESP32-S3 boards retain their historical octal RAM. */
export function resolveBoardMemory(board) {
	const explicit = board.memory !== undefined;
	const legacy = board.firmware?.flashSizeMiB;
	if (legacy !== undefined && !(board.chip === 'desktop' && legacy === 0)) integer(legacy, 1, 128, 'Legacy flash size');
	if (!explicit) return {
		flash: legacy ? { sizeMiB: legacy } : null,
		psram: legacy ? structuredClone(firmwareCores.find(core => core.id === board.chip)?.memory.legacyPsram ?? null) : null,
	};
	const memory = object(board.memory, 'Board memory');
	if (Object.keys(memory).some(key => !['flash', 'psram'].includes(key))) throw new Error('Unknown board memory field');
	const flash = object(memory.flash, 'Board memory flash');
	if (Object.keys(flash).some(key => key !== 'sizeMiB')) throw new Error('Unknown board memory flash field');
	integer(flash.sizeMiB, 1, 128, 'Flash size');
	if (legacy !== undefined && legacy !== flash.sizeMiB) throw new Error('Conflicting memory.flash.sizeMiB and firmware.flashSizeMiB');
	let psram = null;
	if (memory.psram !== undefined && memory.psram !== null) {
		const value = object(memory.psram, 'Board memory PSRAM');
		if (Object.keys(value).some(key => !['sizeMiB', 'interface'].includes(key))) throw new Error('Unknown board memory PSRAM field');
		const sizes = value.interface === 'quad' ? [2, 4, 8] : value.interface === 'octal' ? [4, 8, 16, 32, 64] : [];
		if (!sizes.includes(value.sizeMiB)) throw new Error('Invalid PSRAM size or interface (quad: 2/4/8 MiB; octal: 4/8/16/32/64 MiB)');
		psram = { sizeMiB: value.sizeMiB, interface: value.interface };
	}
	return { flash: { sizeMiB: flash.sizeMiB }, psram };
}

export function validateChip(chip) {
	object(chip, 'Chip');
	if (!identifier.test(chip.id) || (chip.format !== undefined && chip.format !== 'silicts-chip-v1')) throw new Error('Invalid chip identity or format');
	if (!Array.isArray(chip.pins) || !chip.pins.length || chip.pins.length > 64) throw new Error('Invalid chip pins');
	const used = new Set();
	for (const pin of chip.pins) {
		integer(pin.number, 0, 63, 'Chip pin');
		if (used.has(pin.number)) throw new Error('Duplicate chip pin');
		used.add(pin.number);
		if (!Array.isArray(pin.capabilities) || !pin.capabilities.length || new Set(pin.capabilities).size !== pin.capabilities.length ||
			pin.capabilities.some(capability => !PIN_CAPABILITIES.includes(capability))) throw new Error('Invalid chip pin capabilities');
	}
	for (const key of ['spiPorts', 'i2cPorts', 'uartPorts']) numbers(chip[key], 0, 15, 16, key);
	if (chip.i2sPorts !== undefined) numbers(chip.i2sPorts, 0, 15, 16, 'i2sPorts');
	if (chip.cpuFrequenciesMHz) numbers(chip.cpuFrequenciesMHz, 1, 1000, 16, 'CPU frequencies');
	if (chip.peripherals) {
		object(chip.peripherals, 'Chip peripherals');
		numbers(chip.peripherals.adcPins, 0, 63, 64, 'ADC pins');
		for (const pin of chip.peripherals.adcPins) if (!chip.pins.some(p => p.number === pin && p.capabilities.includes('adc'))) throw new Error('ADC pin lacks chip capability');
		for (const key of ['ledcChannels', 'pcntUnits', 'mcpwmGroups', 'rmtTxChannels']) integer(chip.peripherals[key], 0, 64, key);
	}
	return chip;
}
export function validateBoard(board, chip) {
	object(board, 'Board');
	if (!identifier.test(board.id) || !identifier.test(board.chip) || typeof board.revision !== 'string' || board.revision.length > 128 ||
		(board.format !== undefined && board.format !== 'silicts-board-v1')) throw new Error('Invalid board identity or format');
	if (board.chip !== chip.id) throw new Error('Board/chip identity mismatch');
	numbers(board.exposedPins, 0, 63, 64, 'exposed pins');
	for (const pin of board.exposedPins) if (!chip.pins.some(p => p.number === pin)) throw new Error(`Board exposes unavailable chip GPIO${pin}`);
	for (const [key, reason] of Object.entries(object(board.reservedPins, 'Reserved pins'))) {
		if (!/^(0|[1-9][0-9]?)$/.test(key) || !chip.pins.some(p => p.number === Number(key)) || typeof reason !== 'string') throw new Error('Invalid reserved pin');
	}
	const aliases = Object.entries(object(board.pins, 'Pin aliases'));
	if (aliases.length > 256) throw new Error('Too many board pin aliases');
	for (const [key, pin] of aliases) if (!/^[A-Za-z_][A-Za-z_0-9]{0,63}$/.test(key) || !board.exposedPins.includes(pin)) throw new Error(`Invalid board pin alias ${key}`);
	if (board.firmware !== undefined) object(board.firmware, 'Firmware defaults');
	resolveBoardMemory(board);
	if (board.firmware) {
		if (board.firmware.consoleUart) {
			const uart = board.firmware.consoleUart;
			if (!chip.uartPorts.includes(uart.port)) throw new Error('Invalid console UART port');
			for (const pin of [uart.tx, uart.rx]) if (!board.exposedPins.includes(pin) || Object.hasOwn(board.reservedPins, pin)) throw new Error('Console UART pin is unavailable');
			integer(uart.baudRate, 1, 5000000, 'Console baud rate');
			if (uart.tx === uart.rx) throw new Error('Console UART TX and RX must differ');
		}
	}
	validateAudio(board, chip);
	return board;
}

function directories(kind, project = process.cwd()) {
	return [...new Set([path.join(project, '.uvm', kind), path.join(project, kind), path.join(project, 'hardware', kind), path.join(root, kind)])];
}
function locate(kind, name, { project = process.cwd(), baseDir = project } = {}) {
	if (typeof name !== 'string' || !name.length) throw new Error(`Invalid ${kind} selection`);
	if (path.isAbsolute(name) || /[\\/]/.test(name) || /\.(json|ts)$/.test(name)) {
		const file = path.resolve(baseDir, name);
		if (!/\.(json|ts)$/.test(file) || !fs.existsSync(file)) throw new Error(`Hardware definition not found: ${file}`);
		return file;
	}
	if (!identifier.test(name)) throw new Error(`Invalid ${kind} identifier ${name}`);
	for (const directory of directories(kind, project)) {
		for (const relative of [`${name}.json`, `${name}/${kind === 'boards' ? 'board' : 'chip'}.json`, `${name}.ts`]) {
			const file = path.join(directory, relative);
			if (fs.existsSync(file)) return file;
		}
	}
	throw new Error(`Unknown ${kind === 'boards' ? 'target' : 'chip'} ${name}`);
}
export function loadChip(name, options) {
	const file = locate('chips', name, options), chip = validateChip(readDescription(file));
	origins.set(chip, { file, directory: path.dirname(file) });
	return freezeDescription(chip);
}
function boardDescription(file, options, seen = new Set()) {
	if (seen.size >= 8) throw new Error('Cyclic or excessively nested board alias');
	const board = readDescription(file);
	if (board.format !== 'silicts-board-alias-v1') return { board, file };
	const identity = fs.realpathSync(file);
	if (seen.has(identity)) throw new Error('Cyclic or excessively nested board alias');
	seen.add(identity);
	if (!identifier.test(board.id) || typeof board.target !== 'string' || !board.target.length ||
		Object.keys(board).some(key => !['format', 'id', 'target'].includes(key))) throw new Error('Invalid board alias');
	const selected = locate('boards', board.target, { ...options, baseDir: path.dirname(file) });
	const resolved = boardDescription(selected, options, seen);
	// Keep the alias's package identity for existing commands and legacy packages.
	// Relative chip/driver paths continue to belong to the canonical definition.
	return { board: { ...resolved.board, id: board.id }, file: resolved.file };
}
export function loadBoard(name = 'desktop', options = {}) {
	return readBoard(locate('boards', name, options), options);
}
function readBoard(selectionFile, options, catalog) {
	const { board, file } = boardDescription(selectionFile, options);
	if (board.referenceOnly === true) {
		if (catalog) {
			const { id, name, chip, referenceReasons = ['Verify the chip and memory configuration before building.'] } = board;
			if (typeof id !== 'string' || !identifier.test(id) || typeof name !== 'string' || typeof chip !== 'string' || !identifier.test(chip) ||
				!Array.isArray(referenceReasons) || !referenceReasons.length ||
				referenceReasons.some(reason => typeof reason !== 'string' || !reason.trim()))
				throw new Error('Invalid reference-only board description: ' + file);
			if (catalog.references) catalog.references[id] ??= { id, name, chip, referenceOnly: true, referenceReasons };
			return null;
		}
		throw new Error(`Board ${board.id} is reference only. ${board.referenceReasons?.join(' ') ?? 'Verify the chip and memory configuration before building.'}`);
	}
	// One immutable chip per ID per catalog scan. Explicit definition paths
	// remain relative to their board and normal builds always read fresh data.
	const chips = board.chipDefinition === undefined && identifier.test(board.chip) && !/\.(json|ts)$/.test(board.chip)
		? catalog?.chips : undefined;
	let chip = chips?.get(board.chip);
	if (!chip) {
		chip = loadChip(board.chipDefinition ?? board.chip, { ...options, baseDir: path.dirname(file) });
		chips?.set(board.chip, chip);
	}
	validateBoard(board, chip);
	// Retain the build-tool compatibility alias without mutating already validated/frozen boards.
	if (board.memory !== undefined) board.firmware = { ...board.firmware, flashSizeMiB: resolveBoardMemory(board).flash.sizeMiB };
	origins.set(board, { file, selectionFile, directory: path.dirname(file), chip });
	return freezeDescription(board);
}
export function boardOrigin(board) { return origins.get(board); }
export function chipForBoard(board) { return origins.get(board)?.chip ?? loadChip(board.chip); }
export function retainBoardChip(board, chip) { origins.set(board, { chip }); return board; }

/** JSON directory discovery has no source-code-maintained list of board IDs. */
export function descriptionCatalog(kind, project = process.cwd(), references) {
	const result = Object.create(null);
	const catalog = { chips: new Map(), references };
	for (const directory of directories(kind, project)) {
		if (!fs.existsSync(directory)) continue;
		for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const file = entry.isFile() && entry.name.endsWith('.json') ? path.join(directory, entry.name) :
				entry.isDirectory() ? path.join(directory, entry.name, kind === 'boards' ? 'board.json' : 'chip.json') : null;
			if (!file || (entry.isDirectory() && !fs.existsSync(file))) continue;
			const description = kind === 'boards' ? readBoard(file, { project }, catalog) : loadChip(file, { project });
			if (!description) continue;
			if (!Object.hasOwn(result, description.id)) result[description.id] = description;
		}
	}
	return freezeDescription(result);
}
