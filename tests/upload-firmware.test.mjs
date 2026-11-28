// uVM firmware upload validation tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { parseUpload, prepareFlashSegments, buildFlashArgs, validateConnectedBoard } from '../tools/upload-firmware.mjs';

test('upload requires an explicit serial device and bounded supported baud rate', () => {
	assert.throws(() => parseUpload([]), /requires --port/);
	const options = parseUpload(['--port', 'com36', '--dry-run']);
	assert.equal(options.port, 'COM36');
	assert.equal(options.baud, 460800);
	assert.equal(options.dryRun, true);
	assert.equal(options.directory, resolve('out/firmware-device'));
	assert.equal(parseUpload(['out/custom', '--port', '/dev/ttyACM0', '--baud', '115200']).baud, 115200);
	const cwd = resolve('out', 'application project');
	const selected = resolve(cwd, 'firmware build');
	for (const directoryArgs of [['firmware build'], ['--directory', 'firmware build'], ['--dir', 'firmware build'], ['--directory', selected]]) {
		assert.equal(parseUpload([...directoryArgs, '--port', 'COM36'], cwd).directory, selected);
	}
	for (const directoryArgs of [['one', 'two'], ['one', '--dir', 'two'], ['--directory', 'one', 'two'], ['--dir', 'one', '--directory', 'two']]) {
		assert.throws(() => parseUpload([...directoryArgs, '--port', 'COM36']), /only one firmware directory/);
	}
	assert.throws(() => parseUpload(['--directory', '--port', 'COM36']), /Missing --directory value/);
	for (const args of [['--port', 'auto'], ['--port', 'COM0'], ['--port', '/dev/../etc/file'], ['--port', 'COM36', '--baud', '0'], ['--port', 'COM36', '--erase-all'], ['--port', 'COM36', '--port', 'COM37']]) assert.throws(() => parseUpload(args));
});

test('upload preflight refuses wrong chips and undersized or unknown flash', () => {
	assert.deepEqual(validateConnectedBoard('Chip is ESP32-S3 (QFN56)\nDetected flash size: 16MB\n'), { chip: 'esp32s3', flashMiB: 16 });
	for (const output of ['Chip is ESP32-C3\nDetected flash size: 16MB', 'Chip is ESP32-S3\nDetected flash size: 4MB', 'Chip is ESP32-S3\nDetected flash size: Unknown']) assert.throws(() => validateConnectedBoard(output));
});

test('upload verifies individual flash segments and preserves unlisted NVS regions', async () => {
	const parent = resolve('out'); await mkdir(parent, { recursive: true });
	const directory = await mkdtemp(join(parent, 'upload-test-'));
	try {
		const records = [[0, 'boot.bin'], [0x8000, 'partitions.bin'], [0x10000, 'app.bin'], [0x310000, 'assets.bin']];
		const merged = Buffer.alloc(0x310004, 0xff);
		for (let index = 0; index < records.length; index++) {
			const [offset, name] = records[index], bytes = Buffer.from([index + 1, 2, 3, 4]);
			bytes.copy(merged, offset); await writeFile(join(directory, name), bytes);
		}
		const manifest = { format: 'uvm-firmware-v1', target: 'uvm-esp32s3-reference', externalAssetBytes: 4,
			flashFiles: records.map(([offset, file]) => ({ offset: `0x${offset.toString(16)}`, file })) };
		const manifestFile = join(directory, 'firmware.json');
		await writeFile(manifestFile, JSON.stringify(manifest));
		await writeFile(join(directory, 'firmware-merged.bin'), merged);
		const segments = await prepareFlashSegments(directory);
		assert.deepEqual(segments.map(segment => segment.offset), [0, 0x8000, 0x10000, 0x310000]);
		const args = buildFlashArgs(parseUpload(['--port', 'COM36']), segments);
		assert.ok(args.includes('write_flash'));
		assert.ok(!args.includes('erase_flash') && !args.includes('--erase-all') && !args.includes('0x9000'));
		assert.ok(!args.includes(join(directory, 'firmware-merged.bin')));
		await writeFile(join(directory, 'assets.bin'), Buffer.from([0, 0, 0, 0]));
		await assert.rejects(prepareFlashSegments(directory), /differs from the verified merged image/);
		manifest.flashFiles[3] = { offset: '0x9000', file: 'assets.bin' };
		await writeFile(manifestFile, JSON.stringify(manifest));
		await assert.rejects(prepareFlashSegments(directory), /reference flash offset/);
		manifest.flashFiles[3] = { offset: '0x310000', file: '../escape.bin' };
		await writeFile(manifestFile, JSON.stringify(manifest));
		await assert.rejects(prepareFlashSegments(directory), /escapes/);
	} finally { assert.equal(dirname(resolve(directory)), parent); await rm(directory, { recursive: true, force: true }); }
});
