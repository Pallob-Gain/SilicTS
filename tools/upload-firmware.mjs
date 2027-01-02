#!/usr/bin/env node
// uVM explicit firmware upload command. Project license not selected.
import { lstat, open, readFile, unlink } from 'node:fs/promises';
import { dirname, resolve, join, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { withDeviceLock } from './device-lock.mjs';
import { ensureEspTools } from './setup-esp.mjs';
import { assertFirmwareOutputPath } from './firmware-validation.mjs';
import { firmwareFlashLayout, validateFirmwarePartitionLayout } from './firmware-layout.mjs';
import { firmwareCore, defaultFirmwareCore } from '../hardware/cores.mjs';
import { firmwareBoard } from './firmware-boards.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function parseUpload(args, cwd = process.cwd()) {
	const options = { directory: resolve(cwd, 'out/firmware-device'), baud: 460800, dryRun: false };
	const seen = new Set();
	for (let index = 0; index < args.length; index++) {
		const argument = args[index];
		if (argument === '--dry-run') {
			if (seen.has(argument)) throw new Error('Repeated --dry-run');
			seen.add(argument); options.dryRun = true;
		} else if (['--port', '--baud', '--directory', '--dir'].includes(argument)) {
			const key = argument === '--directory' || argument === '--dir' ? 'directory' : argument;
			if (seen.has(key)) throw new Error(key === 'directory' ? 'Specify only one firmware directory' : `Repeated ${argument}`);
			seen.add(key);
			const value = args[++index];
			if (!value || value.startsWith('-')) throw new Error(`Missing ${argument} value`);
			if (key === 'directory') {
				options.directory = resolve(cwd, value);
			} else if (argument === '--port') {
				if (!/^COM[1-9][0-9]{0,3}$/i.test(value) && (!/^\/dev\/[A-Za-z0-9._/-]+$/.test(value) || value.split('/').some(part => part === '..' || part === '.'))) throw new Error('Port must be COM36 or an explicit /dev/... serial device');
				options.port = /^COM/i.test(value) ? value.toUpperCase() : value;
			} else {
				if (!/^[0-9]+$/.test(value) || ![115200, 230400, 460800, 921600].includes(Number(value))) throw new Error('Baud must be 115200, 230400, 460800, or 921600');
				options.baud = Number(value);
			}
		} else if (argument.startsWith('-')) throw new Error(`Unknown upload option: ${argument}`);
		else {
			if (seen.has('directory')) throw new Error('Specify only one firmware directory');
			options.directory = resolve(cwd, argument); seen.add('directory');
		}
	}
	if (!options.port) throw new Error('Upload requires --port COM36 (or an explicit /dev/... device)');
	return options;
}

async function regularFile(directory, file, maximum) {
	await assertFirmwareOutputPath(directory, file);
	const metadata = await lstat(file);
	if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size < 1 || metadata.size > maximum) throw new Error(`Invalid upload file size or type: ${file}`);
	const bytes = await readFile(file);
	if (bytes.length !== metadata.size || bytes.length > maximum) throw new Error(`Upload file changed while reading: ${file}`);
	return bytes;
}

/** Validate the exact reference flash layout and its consistency with the verified merged image. */
export async function prepareFlashSegments(directory) {
	directory = resolve(directory);
	const manifest = JSON.parse((await regularFile(directory, join(directory, 'firmware.json'), 1024 * 1024)).toString('utf8'));
	if (!['uvm-firmware-v1', 'silicts-reference-v1'].includes(manifest.format) || !Array.isArray(manifest.flashFiles)) throw new Error('Upload requires an ESP32-S3 firmware manifest');
	// A C or C++ reference holds no package, so it has no frozen hardware or storage record.
	const reference = manifest.format === 'silicts-reference-v1';
	const board = firmwareBoard(reference ? manifest.target : manifest.hardware);
	if (!reference && !Array.isArray(manifest.storage)) throw new Error('Firmware manifest has no storage record');
	const flashBytes = board.firmware.flashSizeMiB * 1024 * 1024;
	if (manifest.flashSizeMiB !== board.firmware.flashSizeMiB) throw new Error('Firmware flash size disagrees with its board profile');
	const layout = firmwareFlashLayout(manifest.flashLayout);
	const bootOffset = firmwareCore(board.chip).build.bootloaderOffset;
	const layouts = new Map([
		[bootOffset, { name: 'bootloader', limit: 0x8000 - bootOffset }],
		[0x8000, { name: 'partition table', limit: 0x1000 }],
		[layout.applicationOffset, { name: 'application', limit: layout.applicationBytes }],
		[layout.assetsOffset, { name: 'assets', limit: layout.assetsBytes }],
	]);
	if (manifest.flashFiles.length < 3 || manifest.flashFiles.length > 4) throw new Error('Invalid reference flash segment count');
	const merged = await regularFile(directory, join(directory, 'firmware-merged.bin'), flashBytes);
	const segments = [], seen = new Set();
	for (const entry of manifest.flashFiles) {
		if (typeof entry.offset !== 'string' || !/^0x[0-9a-f]+$/i.test(entry.offset) || typeof entry.file !== 'string') throw new Error('Invalid flash segment descriptor');
		const offset = Number.parseInt(entry.offset.slice(2), 16), region = layouts.get(offset);
		if (!region || seen.has(offset)) throw new Error('Invalid or duplicate reference flash offset');
		seen.add(offset);
		const file = resolve(directory, entry.file);
		const bytes = await regularFile(directory, file, region.limit);
		if (offset === 0x8000) validateFirmwarePartitionLayout(bytes, layout.name, reference ? [] : manifest.storage, flashBytes, board.chip);
		if (offset + bytes.length > flashBytes || !merged.subarray(offset, offset + bytes.length).equals(bytes)) throw new Error(`Flash ${region.name} differs from the verified merged image; regenerate this firmware build before uploading`);
		segments.push({ offset, file, bytes: bytes.length, name: region.name });
	}
	for (const offset of [bootOffset, 0x8000, 0x10000]) if (!seen.has(offset)) throw new Error('Bootloader, partition table and application are required');
	if (Boolean(manifest.externalAssetBytes) !== seen.has(layout.assetsOffset)) throw new Error('External asset manifest and flash segments disagree');
	const assets = segments.find(segment => segment.offset === layout.assetsOffset);
	if (assets && assets.bytes !== manifest.externalAssetBytes) throw new Error('External asset flash length disagrees with manifest');
	return segments.sort((a, b) => a.offset - b.offset);
}

export function buildFlashArgs(options, segments, core = defaultFirmwareCore) {
	return ['-m', 'esptool', '--chip', core.id, '--port', options.port, '--baud', String(options.baud),
		'--before', 'default_reset', '--after', 'hard_reset', 'write_flash', '--flash_mode', 'keep', '--flash_freq', 'keep', '--flash_size', 'keep',
		...segments.flatMap(segment => [`0x${segment.offset.toString(16)}`, segment.file])];
}

export function validateConnectedBoard(output, target = 'uvm-esp32s3-reference') {
	const board = firmwareBoard(target), core = firmwareCore(board.chip);
	const model = /Chip (?:is|type:)\s*([A-Z0-9-]+)/i.exec(output)?.[1];
	if (model?.toUpperCase() !== core.name.toUpperCase()) throw new Error('The selected serial port did not report an ' + core.name);
	const match = /Detected flash size:\s*(\d+)\s*MB/i.exec(output);
	const required = board.firmware.flashSizeMiB;
	if (!match || Number(match[1]) < required) throw new Error(`${board.id} firmware requires at least ${required} MiB of detected flash`);
	return { chip: core.id, flashMiB: Number(match[1]) };
}

function run(file, args, env, capture = false) {
	const result = spawnSync(file, args, { cwd: root, env, windowsHide: true, encoding: 'utf8',
		stdio: capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit'], timeout: 300000, maxBuffer: 8 * 1024 * 1024 });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`${basename(file)} failed (${result.status}): ${result.stderr || result.stdout || ''}`);
	return result.stdout ?? '';
}

/** Explicit upload only: builds never call this function and no serial device is selected implicitly. */
export async function uploadFirmware(options, frozen) {
	const directory = resolve(options.directory);
	const lockPath = join(directory, '.build.lock');
	await assertFirmwareOutputPath(directory, lockPath);
	const lock = await open(lockPath, 'wx').catch(error => {
		if (error.code === 'EEXIST') throw new Error(`Firmware is being built or uploaded: ${directory}. Check for another process before removing .build.lock.`);
		throw error;
	});
	try {
		await lock.writeFile(String(process.pid));
		options.signal?.throwIfAborted();
		const log = options.quiet ? () => {} : console.log;
		const manifest = JSON.parse((await regularFile(directory, join(directory, 'firmware.json'), 1024 * 1024)).toString('utf8'));
		const { format } = manifest;
		if (options.expectedTarget !== undefined && format !== 'uvm-firmware-v1') throw new Error('Expected a SilicTS application build');
		const checkSelection = build => {
			if (options.expectedTarget !== undefined && options.expectedTarget !== build.target)
				throw new Error('Firmware target differs from the selected board. Rebuild before upload.');
			if (options.packageSha256 !== undefined && options.packageSha256 !== build.packageSha256)
				throw new Error('Stale firmware. Rebuild the current project before uploading.');
		};
		checkSelection(manifest);
		const core = firmwareCore(firmwareBoard(format === 'silicts-reference-v1' ? manifest.target : manifest.hardware).chip);
		if (core.build.backend === 'teensy') {
			if (frozen || manifest.backend !== 'teensy') throw new Error('Expected a native Teensy build');
			const { ensureTeensyTools } = await import('./setup-teensy.mjs');
			const { verifyTeensy } = await import('./firmware-teensy.mjs');
			const tools = options.tools ?? await ensureTeensyTools({ setup: false });
			const verification = await verifyTeensy(directory, manifest, tools);
			checkSelection(verification);
			if (!tools.upload) throw new Error('Missing PJRC uploader. Repair the Teensy core before upload.');
			const segments = [{ name: 'firmware.hex', bytes: verification.applicationBytes }];
			const args = ['-file=firmware', '-path=' + directory, '-tools=' + dirname(tools.upload),
				'-board=TEENSY41', '-reboot', '-port=' + options.port, '-portlabel=' + options.port, '-portprotocol=serial'];
			if (options.dryRun) {
				log('Dry run: no device opened. PJRC Loader command:', JSON.stringify([tools.upload, ...args]));
				return { verification, segments, uploaded: false };
			}
			return await withDeviceLock({ python: tools.python, port: options.port }, async check => {
				options.signal?.throwIfAborted();
				check();
				run(tools.upload, args, tools.env, options.quiet);
				log('Sent image to Teensy Loader. Confirm completion in its progress window.');
				return { verification, segments, board: verification.target, uploaded: true };
			});
		}
		const tools = options.tools ?? await ensureEspTools({ core });
		if (tools.coreId !== undefined && tools.coreId !== core.id) throw new Error('Firmware and toolchain chip mismatch');
		const segments = await prepareFlashSegments(directory);
		// Pinned controls use their own verifier. ABI and prelude identities
		// must match the revision that actually built each image.
		// A C or C++ benchmark reference holds no package and has its own check.
		const [tool, check] = format === 'silicts-reference-v1' ? ['reference-firmware.mjs', 'verifyReference'] :
			['verify-firmware.mjs', 'verifyFirmware'];
		let tree = root;
		if (frozen) {
			const { sourceTree } = await import('./board-kit-images.mjs');
			tree = sourceTree(frozen.record.spec);
		}
		const { [check]: verify } = await import(pathToFileURL(join(tree, 'tools', tool)).href);
		const verification = await verify(directory, tools);
		checkSelection(verification);
		options.signal?.throwIfAborted();
		const args = buildFlashArgs(options, segments, core);
		log(`Verified ${verification.mode} firmware: ${directory}`);
		if (options.expectedTarget) log('Package SHA-256:', verification.packageSha256);
		log(`Board: ${verification.target}; console: ${verification.console.transport} (configured during firmware build)`);
		for (const segment of segments) log(`  ${segment.name}: 0x${segment.offset.toString(16)}, ${segment.bytes} bytes`);
		if (options.dryRun) {
			log('Dry run: no serial device opened and no flash written.');
			log(JSON.stringify({ executable: tools.python, arguments: args }, null, '\t'));
			return { verification, segments, uploaded: false };
		}
		// Board-kit owns the port across its entire upload/capture session.
		const flash = async check => {
			if (frozen) {
				if (verification.target !== frozen.record.spec.target) throw new Error('Unexpected board revision');
				await frozen.check();
			}
			check();
			options.signal?.throwIfAborted();
			log(`Checking ${core.name} on ${options.port}...`);
			const probe = run(tools.python, ['-m', 'esptool', '--chip', core.id, '--port', options.port, '--after', 'no_reset', 'flash_id'], tools.env, true);
			if (!frozen && !options.quiet) process.stdout.write(probe);
			const board = validateConnectedBoard(probe, verification.hardware ?? verification.target);
			log(`Uploading to ${options.port} at ${options.baud} baud; only the listed flash regions are replaced.`);
			// The kit checks every segment and the USB identity again while
			// this uploader still holds the output lock, immediately before I/O.
			if (frozen) await frozen.check();
			check();
			options.signal?.throwIfAborted();
			run(tools.python, args, tools.env, Boolean(frozen || options.quiet));
			log(`Firmware uploaded and verified on ${options.port}; board reset requested.`);
			return { verification, segments, board, uploaded: true };
		};
		if (frozen) return await flash(() => {});
		return await withDeviceLock({ python: tools.python, port: options.port }, flash);
	} finally { await lock.close(); await unlink(lockPath); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	if (process.argv.length === 3 && ['--help', '-h'].includes(process.argv[2])) {
		console.log('Usage: node tools/upload-firmware.mjs [BUILD_DIRECTORY] --port COM36 [--baud 460800] [--dry-run]\nUse --directory PATH (or --dir PATH) instead of the positional BUILD_DIRECTORY.\nThe directory is the complete generated firmware build, including firmware.json and its binaries.\nRelative and absolute paths are accepted; quote paths containing spaces.\nDefault build: out/firmware-device. Uploads existing artifacts without rebuilding or erasing the entire flash.');
	} else {
		try { await uploadFirmware(parseUpload(process.argv.slice(2))); }
		catch (error) { console.error(`uVM upload: ${error.message}`); process.exitCode = 1; }
	}
}
