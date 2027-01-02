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
	const { psram } = resolveBoardMemory(board);
	if (core.memory.requiresPsram && !psram) throw new Error(core.name + ' firmware currently requires declared PSRAM');
	if (psram && !core.memory.supportsPsram) throw new Error(core.name + ' firmware supports internal RAM only. Verify the board memory configuration.');
	return board;
}

// Check the reachable features both before linking and during independent verification.
export function validateEspMemoryProfile(board, features, { mode, usbDfuOnBoot, icache } = {}) {
	const core = firmwareCore(board.chip);
	// A missing driver is a property of the core. Heap capacity depends on the
	// application's actual allocations and on the final linked sections.
	const unavailable = [];
	if (features.gui && !core.features.displayInterface) unavailable.push('display');
	if (features.audio && !core.features.audio) unavailable.push('audio');
	if (features.filesystem && !core.features.storage) unavailable.push('storage');
	if (features.network && !core.features.wifi) unavailable.push('Wi-Fi');
	if (core.build.backend === 'esp-idf-basic') {
		if (mode && mode !== 'aot') unavailable.push('interpreter mode');
		if (usbDfuOnBoot) unavailable.push('USB DFU on boot');
		if (icache) unavailable.push('custom instruction cache');
	}
	if (unavailable.length) throw new Error(board.id + ' (' + core.name +
		') has no firmware support for ' + unavailable.join(', ') + '.');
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
