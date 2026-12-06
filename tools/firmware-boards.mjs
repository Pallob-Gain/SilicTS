// SilicTS firmware board and console configuration. Project license not selected.
import { resolveBoardMemory } from '../hardware/board-packages.mjs';
import { resolveTarget, resolveHardwareBoard, usesOnboardDisplay } from '../hardware/catalog.mjs';

// Packages before explicit touch metadata inherited the onboard controller.
// An explicit null means display-only, even on a board with integrated touch.
export function firmwareLegacyTouch(hardware, board) {
	if (!hardware?.display || Object.hasOwn(hardware, 'touch')) return null;
	board ??= hardware.target ? resolveHardwareBoard(hardware) : null;
	return board && usesOnboardDisplay(board, hardware.display, hardware.buses ?? []) ? board.defaultTouch ?? null : null;
}

export function firmwareBoard(target) {
	let board;
	try { board = target && typeof target === 'object' ? resolveHardwareBoard(target) : resolveTarget(target); }
	catch (error) { throw new Error(`Unsupported firmware target: ${error.message}`); }
	if (board.chip !== 'esp32s3' || ![8, 16].includes(board.firmware?.flashSizeMiB)) throw new Error('Unsupported firmware target: requires an ESP32-S3 board with 8 or 16 MiB flash');
	if (!resolveBoardMemory(board).psram) throw new Error('ESP32-S3 firmware currently requires declared PSRAM');
	return board;
}

export function firmwareConsole(mode, board) {
	if (!['uart', 'usb', 'none'].includes(mode)) throw new Error('--console must be uart, usb, or none');
	if (mode !== 'uart') return { transport: mode };
	const uart = board.firmware.consoleUart;
	if (!uart || uart.port !== 0 || uart.baudRate !== 115200 || uart.tx === uart.rx
		|| [uart.tx, uart.rx].some(pin => !Number.isInteger(pin) || !board.exposedPins.includes(pin) || Object.hasOwn(board.reservedPins, pin))) {
		throw new Error('Invalid board console UART configuration');
	}
	return { transport: mode, ...uart };
}

export function firmwareBoardHeader(board) {
	let mask = 0n;
	for (const pin of board.exposedPins) if (!Object.hasOwn(board.reservedPins, pin)) mask |= 1n << BigInt(pin);
	const touch = board.defaultTouch;
	return '// SilicTS generated board configuration. Project license not selected.\n#pragma once\n'
		+ `#define UVM_BOARD_ID ${JSON.stringify(board.id)}\n#define UVM_BOARD_GPIO_MASK 0x${mask.toString(16)}ULL\n`
		+ `#define UVM_BOARD_BACKLIGHT_PIN (${board.defaultDisplay?.backlightPin ?? -1})\n`
		+ ['port', 'sda', 'scl', 'reset', 'interrupt', 'address'].map(key =>
			`#define UVM_BOARD_TOUCH_${key === 'interrupt' ? 'INT' : key.toUpperCase()} (${touch?.[key] ?? (key === 'address' ? 0 : -1)})`).join('\n') + '\n';
}
