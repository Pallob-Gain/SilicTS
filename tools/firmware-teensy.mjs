// SilicTS PJRC image build and verification. MIT licensed.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectEmitter } from './ownership-audit.mjs';
import { firmwareCore } from '../hardware/cores.mjs';
import { ensureTeensyTools } from './setup-teensy.mjs';
import { assertFirmwareOutputPath, validateFirmwareHardware } from './firmware-validation.mjs';
import { firmwareBoard } from './firmware-boards.mjs';
import { lowerTeensy } from '../platforms/teensy/lowering.mjs';
import { linkTeensy } from './firmware-teensy-link.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const check = (ok, message) => { if (!ok) throw new Error('Teensy 4.1: ' + message); };

// PJRC uses extended linear addresses. Check every record's checksum, the
// actual program interval and the boot ROM IVT before handing off to the loader.
export function checkTeensyHex(data) {
	const capacity = firmwareCore('imxrt1062').build.applicationBytes;
	let base = 0, end = false, lowest = Infinity, highest = 0, ivt = false;
	for (const line of data.toString('ascii').trimEnd().split(/\r?\n/)) {
		check(!end && /^:(?:[0-9a-fA-F]{2}){5,260}$/.test(line), 'invalid Intel HEX record');
		const record = Buffer.from(line.slice(1), 'hex');
		check(record.length === record[0] + 5 && record.reduce((a, b) => a + b, 0) % 256 === 0, 'invalid HEX checksum or size');
		const offset = record.readUInt16BE(1), count = record[0];
		switch (record[3]) {
		case 0: {
			const address = base + offset;
			check(count && address >= 0x60000000 && address + count <= 0x60000000 + capacity, 'record outside application flash');
			lowest = Math.min(lowest, address);
			highest = Math.max(highest, address + count);
			if (address === 0x60001000 && count >= 4 && record.readUInt32LE(4) === 0x432000d1) ivt = true;
			break;
		}
		case 1: check(count === 0 && !offset, 'invalid EOF'); end = true; break;
		case 4: check(count === 2 && !offset, 'invalid base'); base = record.readUInt16BE(4) * 65536; break;
		case 5: check(count === 4 && !offset, 'invalid entry'); break;
		default: throw new Error('Unsupported Teensy HEX record');
		}
	}
	check(end && lowest === 0x60000000 && ivt, 'missing boot image or NXP vector table');
	return { usedBytes: highest - lowest, capacityBytes: capacity, percent: (highest - lowest) * 100 / capacity };
}

export async function buildTeensy({ directory, binary, description, board, options, tools }) {
	check(board.id === 'teensy41' && board.chip === 'imxrt1062', 'unsupported board or boot image');
	check((options.mode ?? 'aot') === 'aot' && !options.testMode && !options.profile && !options.usbDfuOnBoot &&
		(!options.performanceProfile || options.performanceProfile === 'baseline') && !options.icache && (!options.opt || options.opt === '2') &&
		!options.hardwareLoops && !options.asyncHotPath && !options.integerLoops && !options.flashLists &&
		(!options.console || options.defaultConsole || options.console === 'usb') &&
		(!options.cpuFrequency || options.cpuFrequency === 'highest' || options.cpuFrequency === '600'),
		'this target uses native AOT, USB serial, 600 MHz and the standard PJRC optimization profile');
	validateFirmwareHardware(description, {}, 'usb');
	const source = lowerTeensy(description);
	tools ??= await ensureTeensyTools({ setup: options.setup });
	const { elf, hex } = await linkTeensy({ tools, outputDir: directory, source });
	const [image, executable] = await Promise.all([readFile(hex), readFile(elf)]);
	const flash = checkTeensyHex(image);
	const manifest = {
		format: 'uvm-firmware-v1', backend: 'teensy', target: board.id, hardware: description.application,
		mode: 'aot', sourceSha256: sha(source), console: { transport: 'usb' }, packageSha256: sha(binary), packageBytes: binary.length,
		applicationSha256: sha(image), elfSha256: sha(executable), elfBytes: executable.length,
		applicationBytes: flash.usedBytes, sizeReport: { flash }, physicalValidation: false,
	};
	await writeFile(join(directory, 'firmware.json'), JSON.stringify(manifest, null, '\t') + '\n');
	console.log('Built Teensy 4.1 native firmware:', hex);
	console.log('Program flash: ' + flash.usedBytes + ' / ' + flash.capacityBytes + ' bytes (' + flash.percent.toFixed(2) + '%)');
	return { manifest, appBin: hex, mergedBin: hex, elf };
}

export async function verifyTeensy(directory, manifest, tools) {
	const board = firmwareBoard(manifest.hardware);
	check(manifest.format === 'uvm-firmware-v1' && manifest.backend === 'teensy' && manifest.mode === 'aot' &&
		manifest.target === 'teensy41' && board.id === manifest.target && board.chip === 'imxrt1062' &&
		manifest.console?.transport === 'usb', 'incorrect firmware target or options');
	tools ??= await ensureTeensyTools({ setup: false });
	check(tools.coreId === board.chip, 'toolchain mismatch');
	const local = async name => assertFirmwareOutputPath(directory, join(directory, name));
	const elf = await local('firmware.elf');
	const [binary, image, executable] = await Promise.all([readFile(await local('application.uvm')),
		readFile(await local('firmware.hex')), readFile(elf)]);
	check(sha(binary) === manifest.packageSha256 && sha(image) === manifest.applicationSha256 &&
		sha(executable) === manifest.elfSha256 && executable.length === manifest.elfBytes &&
		binary.length === manifest.packageBytes, 'firmware files changed since build');
	check(executable.subarray(0, 6).equals(Buffer.from([127, 69, 76, 70, 1, 1])) &&
		executable.readUInt16LE(18) === firmwareCore(board.chip).build.elfMachine, 'expected 32-bit ARM ELF');
	const root = fileURLToPath(new URL('../', import.meta.url));
	const { emitter } = await selectEmitter(resolve(root, process.env.CARGO_TARGET_DIR || 'target'), true, {});
	const description = JSON.parse(execFileSync(emitter, [join(directory, 'application.uvm'), '--describe',
		'--target-triple', firmwareCore(board.chip).build.targetTriple], { windowsHide: true, maxBuffer: 32 * 1024 * 1024 }));
	check(JSON.stringify(description.application) === JSON.stringify(manifest.hardware), 'package hardware mismatch');
	validateFirmwareHardware(description, {}, 'usb');
	check(sha(lowerTeensy(description)) === manifest.sourceSha256, 'generated application mismatch');
	const flash = checkTeensyHex(image);
	check(flash.usedBytes === manifest.applicationBytes && JSON.stringify(flash) === JSON.stringify(manifest.sizeReport?.flash),
		'inconsistent flash size');
	const temp = await mkdtemp(join(tmpdir(), 'silicts-hex-'));
	try {
		const hex = join(temp, 'firmware.hex');
		execFileSync(tools.objcopy, ['-O', 'ihex', '-R', '.eeprom', elf, hex], { env: tools.env, windowsHide: true });
		check(image.equals(await readFile(hex)), 'image differs from linked ELF');
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
	return { ...manifest, directory };
}
