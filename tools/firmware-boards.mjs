// SilicTS firmware board and console configuration. Project license not selected.
import { firmwareCore } from '../hardware/cores.mjs';
import { resolveBoardMemory } from '../hardware/board-packages.mjs';
import { resolveTarget, resolveHardwareBoard } from '../hardware/catalog.mjs';

export function firmwareBoard(target) {
	let board;
	try { board = target && typeof target === 'object' ? resolveHardwareBoard(target) : resolveTarget(target); }
	catch (error) { throw new Error(`Unsupported firmware target: ${error.message}`); }
	const core = firmwareCore(board.chip);
	if (target?.chip !== undefined && board.chip !== target.chip) throw new Error('Firmware chip does not match board');
	if (!core.memory.flashMiB.includes(board.firmware?.flashSizeMiB)) throw new Error(`Unsupported firmware target: requires an ${core.name} board with ${core.memory.flashMiB.join(' or ')} MiB flash`);
	if (core.memory.requiresPsram && !resolveBoardMemory(board).psram) throw new Error(core.name + ' firmware currently requires declared PSRAM');
	return board;
}

export function firmwareConsole(mode, board) {
	const { console: config } = firmwareCore(board.chip);
	if (!config.transports.includes(mode)) throw new Error('--console must be uart, usb, or none');
	if (mode !== 'uart') return { transport: mode };
	const uart = board.firmware.consoleUart;
	if (!uart || uart.port !== config.uartPort || uart.baudRate !== config.baudRate || uart.tx === uart.rx
		|| [uart.tx, uart.rx].some(pin => !Number.isInteger(pin) || !board.exposedPins.includes(pin) || Object.hasOwn(board.reservedPins, pin))) {
		throw new Error('Invalid board console UART configuration');
	}
	return { transport: mode, ...uart };
}

export function firmwareBoardHeader(board) {
	let mask = 0n;
	for (const pin of board.exposedPins) if (!Object.hasOwn(board.reservedPins, pin)) mask |= 1n << BigInt(pin);
	return '// SilicTS generated board configuration. Project license not selected.\n#pragma once\n'
		+ `#define UVM_BOARD_ID ${JSON.stringify(board.id)}\n#define UVM_BOARD_GPIO_MASK 0x${mask.toString(16)}ULL\n`
		+ `#define UVM_BOARD_BACKLIGHT_PIN (${board.defaultDisplay?.backlightPin ?? -1})\n`;
}
