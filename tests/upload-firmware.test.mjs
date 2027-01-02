// uVM firmware upload validation tests. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { partitionTable } from './partition-table-fixtures.mjs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { parseUpload, prepareFlashSegments, buildFlashArgs, validateConnectedBoard } from '../tools/upload-firmware.mjs';
import { firmwareFlashLayout, validateFirmwarePartitionLayout, selectFirmwareFlashLayout, validateFirmwareFlashSelection } from '../tools/firmware-layout.mjs';

test('small internal-RAM targets fit application and assets within physical flash', () => {
	for (const [flashSizeMiB, name] of [[2, 'compact-1536k'], [4, 'compact-3m']]) {
		const layout = selectFirmwareFlashLayout({}, { flashSizeMiB });
		assert.equal(layout.name, name);
		const bytes = flashSizeMiB * 1048576;
		assert.equal(layout.applicationOffset + layout.applicationBytes, layout.assetsOffset);
		assert.equal(layout.assetsOffset + layout.assetsBytes, bytes);
		validateFirmwarePartitionLayout(partitionTable(name), name, [], bytes);
		assert.throws(() => validateFirmwarePartitionLayout(partitionTable(name), name, [], bytes - 4096), /flash capacity/);
		assert.equal(selectFirmwareFlashLayout({ network: true }, { flashSizeMiB }).name, name);
		assert.equal(selectFirmwareFlashLayout({ gui: true }, { flashSizeMiB, audioDecoders: { codecs: ['mp3'] } }).name, name);
	}
});

test('reference layouts reject unknown identities and mismatched or overlapping partition tables',()=>{
	for(const name of ['reference-3m','network-4m','media-6m'])assert.doesNotThrow(()=>validateFirmwarePartitionLayout(partitionTable(name),name));
	for(const name of [undefined,'unknown','__proto__',null,{}])assert.throws(()=>firmwareFlashLayout(name),/Unknown/);
	assert.throws(()=>validateFirmwarePartitionLayout(partitionTable('reference-3m'),'network-4m'),/disagrees/);
	const overlapping=partitionTable('network-4m');overlapping.writeUInt32LE(0x310000,100);
	assert.throws(()=>validateFirmwarePartitionLayout(overlapping,'network-4m'),/disagrees/);
	assert.throws(()=>validateFirmwarePartitionLayout(Buffer.alloc(4),'network-4m'),/incomplete/);
});

test('network upload layout permits larger applications only with matching partitions and asset offsets',async()=>{
	const parent=resolve('out');await mkdir(parent,{recursive:true});const directory=await mkdtemp(join(parent,'upload-network-test-'));
	try {
		const records=[[0,'boot.bin',Buffer.from([1,2,3,4])],[0x8000,'partitions.bin',partitionTable('network-4m')],
			[0x10000,'app.bin',Buffer.alloc(0x300004,7)],[0x410000,'assets.bin',Buffer.from([9,8,7,6])]];
		const merged=Buffer.alloc(0x410004,255);
		for(const [offset,name,bytes] of records){bytes.copy(merged,offset);await writeFile(join(directory,name),bytes);}
		const manifest={format:'uvm-firmware-v1',target:'uvm-esp32s3-reference',hardware:'uvm-esp32s3-reference',flashSizeMiB:8,storage:[],flashLayout:'network-4m',externalAssetBytes:4,
			flashFiles:records.map(([offset,file])=>({offset:`0x${offset.toString(16)}`,file}))};
		await writeFile(join(directory,'firmware.json'),JSON.stringify(manifest));await writeFile(join(directory,'firmware-merged.bin'),merged);
		assert.deepEqual((await prepareFlashSegments(directory)).map(segment=>segment.offset),[0,0x8000,0x10000,0x410000]);
		manifest.flashFiles[3].offset='0x310000';await writeFile(join(directory,'firmware.json'),JSON.stringify(manifest));
		await assert.rejects(prepareFlashSegments(directory),/reference flash offset/);
		manifest.flashFiles[3].offset='0x410000';manifest.flashLayout='reference-3m';await writeFile(join(directory,'firmware.json'),JSON.stringify(manifest));
		await assert.rejects(prepareFlashSegments(directory),/disagrees/);
		manifest.flashLayout='network-4m';await writeFile(join(directory,'firmware.json'),JSON.stringify(manifest));
		await writeFile(join(directory,'app.bin'),Buffer.alloc(0x400001));await assert.rejects(prepareFlashSegments(directory),/file size/);
	}finally{assert.equal(dirname(directory),parent);await rm(directory,{recursive:true,force:true});}
});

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
	assert.throws(() => validateConnectedBoard('Chip is ESP32-S3\nDetected flash size: 8MB', 'hosyond-esp32s3-2.8cap'), /at least 16 MiB/);
	assert.equal(validateConnectedBoard('Chip is ESP32-S3\nDetected flash size: 16MB', 'hosyond-esp32s3-2.8cap').flashMiB, 16);
	assert.throws(() => validateConnectedBoard('Chip is ESP32-S3\nDetected flash size: 16MB', 'unknown'), /Unsupported firmware target/);
});

test('upload verifies individual flash segments and preserves unlisted NVS regions', async () => {
	const parent = resolve('out'); await mkdir(parent, { recursive: true });
	const directory = await mkdtemp(join(parent, 'upload-test-'));
	try {
		const records = [[0, 'boot.bin'], [0x8000, 'partitions.bin'], [0x10000, 'app.bin'], [0x310000, 'assets.bin']];
		const merged = Buffer.alloc(0x310004, 0xff);
		for (let index = 0; index < records.length; index++) {
			const [offset, name] = records[index], bytes = offset === 0x8000 ? partitionTable('reference-3m') : Buffer.from([index + 1, 2, 3, 4]);
			bytes.copy(merged, offset); await writeFile(join(directory, name), bytes);
		}
		const manifest = { format: 'uvm-firmware-v1', target: 'uvm-esp32s3-reference', hardware: 'uvm-esp32s3-reference', flashSizeMiB: 8, storage: [], flashLayout: 'reference-3m', externalAssetBytes: 4,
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
		manifest.target = manifest.hardware = 'hosyond-esp32s3-2.8cap'; manifest.flashSizeMiB = 16;
		await writeFile(manifestFile, JSON.stringify(manifest));
		assert.deepEqual((await prepareFlashSegments(directory)).map(segment => segment.offset), [0, 0x8000, 0x10000, 0x310000]);
		manifest.flashSizeMiB = 8; await writeFile(manifestFile, JSON.stringify(manifest));
		await assert.rejects(prepareFlashSegments(directory), /flash size disagrees/);
		manifest.flashSizeMiB = 16;
		for (const key of ['hardware', 'flashSizeMiB', 'storage', 'flashLayout']) {
			await writeFile(manifestFile, JSON.stringify({ ...manifest, [key]: undefined }));
			await assert.rejects(prepareFlashSegments(directory), Error, key);
		}
		// A reference image has no package, hence no hardware or storage record.
		await writeFile(manifestFile, JSON.stringify({ ...manifest, format: 'silicts-reference-v1', hardware: undefined, storage: undefined }));
		assert.equal((await prepareFlashSegments(directory)).length, 4);
		await writeFile(manifestFile, JSON.stringify(manifest));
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


test('GUI media partition selection preserves the fixed 8 MiB storage boundary',()=>{
	const mp3={codecs:['mp3']},jpeg={jpeg:true};
	assert.equal(selectFirmwareFlashLayout({gui:false,network:false},{audioDecoders:mp3}).name,'reference-3m');
	assert.equal(selectFirmwareFlashLayout({gui:true,network:true}).name,'network-4m');
	assert.equal(selectFirmwareFlashLayout({gui:true,network:false}).name,'reference-3m');
	assert.equal(selectFirmwareFlashLayout({gui:true,network:false},{videoDecoder:jpeg}).name,'reference-3m');
	assert.equal(selectFirmwareFlashLayout({gui:true,network:true},{videoDecoder:jpeg}).name,'network-4m');
	for(const selections of [{audioDecoders:mp3},{audioDecoders:mp3,videoDecoder:jpeg}])for(const network of [false,true]) {
		const layout=selectFirmwareFlashLayout({gui:true,network},selections);
		assert.equal(layout.name,'media-6m');
		assert.equal(layout.applicationOffset+layout.applicationBytes,layout.assetsOffset);
		assert.equal(layout.assetsOffset+layout.assetsBytes,0x800000);
		assert.doesNotThrow(()=>validateFirmwareFlashSelection(layout.name,{gui:true,network},selections));
		assert.throws(()=>validateFirmwareFlashSelection(network?'network-4m':'reference-3m',{gui:true,network},selections),/disagrees/);
	}
	assert.throws(()=>validateFirmwareFlashSelection('media-6m',{gui:false,network:false}),/disagrees/);
});

test('media upload accepts selected 6 MiB image and never flashes a filesystem partition',async()=>{
	const parent=resolve('out');await mkdir(parent,{recursive:true});const directory=await mkdtemp(join(parent,'upload-media-test-'));
	try {
		// Storage is checked by the same partition validator for all layouts.
		const records=[[0,'boot.bin',Buffer.from([1,2,3,4])],[0x8000,'partitions.bin',partitionTable('media-6m')],
			[0x10000,'app.bin',Buffer.alloc(0x469cb0,7)],[0x610000,'assets.bin',Buffer.alloc(1905768,9)]];
		const merged=Buffer.alloc(0x610000+1905768,255);
		for(const [offset,name,bytes] of records){bytes.copy(merged,offset);await writeFile(join(directory,name),bytes);}
		const manifest={format:'uvm-firmware-v1',target:'ES3C28P',hardware:'ES3C28P',flashSizeMiB:16,storage:[],flashLayout:'media-6m',externalAssetBytes:1905768,
			flashFiles:records.map(([offset,file])=>({offset:`0x${offset.toString(16)}`,file}))};
		await writeFile(join(directory,'firmware.json'),JSON.stringify(manifest));await writeFile(join(directory,'firmware-merged.bin'),merged);
		const segments=await prepareFlashSegments(directory);
		assert.deepEqual(segments.map(s=>s.offset),[0,0x8000,0x10000,0x610000]);
		assert.ok(segments.every(s=>s.offset+s.bytes<=0x800000));
		manifest.flashFiles[3].offset='0x800000';await writeFile(join(directory,'firmware.json'),JSON.stringify(manifest));
		await assert.rejects(prepareFlashSegments(directory),/reference flash offset/);
		manifest.flashFiles[3].offset='0x610000';await writeFile(join(directory,'firmware.json'),JSON.stringify(manifest));
		await writeFile(join(directory,'app.bin'),Buffer.alloc(0x600001));await assert.rejects(prepareFlashSegments(directory),/file size/);
	}finally{assert.equal(dirname(directory),parent);await rm(directory,{recursive:true,force:true});}
});
