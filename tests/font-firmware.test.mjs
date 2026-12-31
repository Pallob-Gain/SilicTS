// SilicTS fixed-AOT font provenance boundary; no ESP toolchain or device needed.
import { toolchainPaths } from '../tools/toolchain-paths.mjs';
import { CURRENT_PACKAGE_MAGIC } from '../compiler/opcodes.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { crc32 } from '../compiler/bytecode.mjs';
import { packFirmwareAssets } from '../tools/firmware.mjs';
import { isFixedImageOf, validateFixedImageLink } from '../tools/firmware-package-policy.mjs';
import { packageSections } from './package-sections.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'out');
const emitter = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, 'target'),
	'debug', process.platform === 'win32' ? 'uvm-aot.exe' : 'uvm-aot');
let temporary, regular, sequence = 0;

before(async () => {
	assert.ok(existsSync(emitter), 'Build the host emitter first: cargo build -p uvm-aot');
	await mkdir(output, { recursive: true });
	temporary = await mkdtemp(join(output, 'font-firmware-'));
	regular = await readFile(join(process.env.UVM_LVGL_SOURCE ? resolve(process.env.UVM_LVGL_SOURCE) : join(toolchainPaths().vendorRoot, 'vendor/lvgl'), 'fonts/DejaVuSans.ttf'));
});
after(async () => {
	if (temporary) {
		assert.equal(dirname(resolve(temporary)), output);
		await rm(temporary, { recursive: true, force: true });
	}
});

async function fixture(assets = 'external') {
	const directory = join(temporary, `case-${sequence++}`), device = join(directory, 'device');
	await mkdir(device, { recursive: true });
	await writeFile(join(directory, 'font.ttf'), regular);
	const artifact = compileSourceArtifact(`import font from './font.ttf';
		import {View,Text,render} from '@silicts/ui'; import {createDisplay} from '@silicts/display';
		const display=createDisplay({driver:'virtual',width:320,height:240});
		function Screen(){return <View style={{fontFamily:font}}><Text>Font provenance</Text></View>;}
		render(Screen,{display});`, { fileName: join(directory, 'main.tsx'), target: 'desktop', assets });
	const input = join(directory, 'app.uvm'), packaged = join(device, 'application.uvm');
	await writeFile(input, artifact.binary); await writeFile(packaged, artifact.binary);
	for (const asset of artifact.assets) {
		await mkdir(dirname(join(directory, asset.path)), { recursive: true });
		await writeFile(join(directory, asset.path), asset.data);
	}
	return { directory, device, artifact, input, packaged,
		descriptors: artifact.assets.map(asset => ({ storage: 'external', path: asset.path, byteLength: asset.data.length, crc32: asset.crc32 })) };
}

function emit(input, directory, name, assetRoot) {
	const ir = join(directory, `${name}.ll`), registration = join(directory, `${name}.rs`);
	const result = spawnSync(emitter, [input, '--emit-llvm', ir, '--emit-registration', registration, '--fixed-firmware',
		...(assetRoot ? ['--asset-root', assetRoot] : [])], {
		cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024,
	});
	assert.equal(result.error, undefined);
	// Without --emit-fixed-image the stripped image sits next to the registration.
	return { ...result, ir, registration, image: join(directory, `${name}.fixed`) };
}
function rejected(result, reason) {
	assert.notEqual(result.status, 0, result.stdout);
	assert.match(result.stderr, reason);
	assert.equal(existsSync(result.registration), false, 'Rejected fonts must not publish trusted registration');
	assert.equal(existsSync(result.ir), false, 'Font checks run before native code emission');
	assert.equal(existsSync(result.image), false, 'Rejected fonts must not publish a fixed image');
}

test('fixed AOT validates the same font bytes packed in flash even after original sidecars change', async () => {
	const f = await fixture();
	const font = f.descriptors[0];
	const image = { storage: 'external', path: `assets/${'a'.repeat(64)}.rgba8`, byteLength: 3, crc32: crc32(Buffer.from([1, 2, 3])) };
	const webBytes = Buffer.from('body {color: red}');
	const web = { storage: 'external', path: `assets/${'b'.repeat(64)}.bin`, byteLength: webBytes.length, crc32: crc32(webBytes) };
	await writeFile(join(f.directory, image.path), Buffer.from([1, 2, 3]));
	await writeFile(join(f.directory, web.path), webBytes);
	const packed = await packFirmwareAssets(f.input, [image, web, font, font], f.device);
	const flash = await readFile(join(f.device, 'assets.bin'));
	const [, offset, length] = packed.entries.find(([name]) => name === font.path);
	const snapshotRoot = join(f.device, 'font-validation');
	assert.deepEqual(await readFile(join(snapshotRoot, font.path)), flash.subarray(offset, offset + length));
	assert.deepEqual(flash.subarray(offset, offset + length), regular);
	assert.equal(packed.entries.filter(([name]) => name === font.path).length, 1);
	assert.equal(existsSync(join(snapshotRoot, image.path)), false);
	assert.equal(existsSync(join(snapshotRoot, web.path)), false);

	const changed = Buffer.from(regular); changed[changed.length - 1] ^= 1;
	await writeFile(join(f.directory, font.path), changed);
	const accepted = emit(f.packaged, f.device, 'snapshot-valid', snapshotRoot);
	assert.equal(accepted.status, 0, accepted.stderr);
	const registration = await readFile(accepted.registration, 'utf8');
	assert.match(registration, /Package::from_fixed_aot_with_constants\(bytes, &FIXED_EXECUTION, &\[\], &\[\], &FIXED_CONSTANTS\)/);
	assert.match(registration, /include_bytes!\(".*snapshot-valid\.fixed"\)/);
	// External fonts stay in the asset partition; the image keeps only their path and CRC.
	const stripped = await readFile(accepted.image);
	assert.ok(isFixedImageOf(stripped, await readFile(f.packaged)));
	assert.equal(stripped.indexOf(regular.subarray(0, 256)), -1);
	assert.deepEqual(await readFile(join(snapshotRoot, font.path)), regular);
	rejected(emit(f.packaged, f.device, 'changed-original', f.directory), /font.*checksum/i);
});

test('fixed AOT rejects missing, corrupt and CRC-consistent malformed external fonts before publishing code', async () => {
	const f = await fixture();
	const snapshotRoot = join(f.device, 'font-validation'); await mkdir(snapshotRoot);
	rejected(emit(f.packaged, f.device, 'missing', snapshotRoot), /asset.*(?:directory|file)|font.*source/i);
	await packFirmwareAssets(f.input, f.descriptors, f.device);
	const snapshot = join(snapshotRoot, f.descriptors[0].path);
	const changed = Buffer.from(regular); changed[changed.length - 1] ^= 1;
	await writeFile(snapshot, changed);
	rejected(emit(f.packaged, f.device, 'corrupt', snapshotRoot), /font.*checksum/i);

	// A matching CRC proves byte identity, not font structure or authentication.
	const malformed = Buffer.from(regular); malformed.write('OTTO', 0, 'ascii');
	const bytes = Buffer.from(f.artifact.binary), section = packageSections(bytes).fonts;
	bytes.writeUInt32LE(crc32(malformed), section + 7);
	bytes.writeUInt32LE(crc32(bytes.subarray(16)), 12);
	await writeFile(f.packaged, bytes); await writeFile(snapshot, malformed);
	rejected(emit(f.packaged, f.device, 'malformed', snapshotRoot), /TrueType|glyf|font format/i);
});

test('embedded fonts also require structure validation before trusted AOT registration', async () => {
	const f = await fixture('embedded');
	// Named like the firmware builder's outputs, so the artifact link check applies.
	const accepted = emit(f.packaged, f.device, 'application');
	assert.equal(accepted.status, 0, accepted.stderr);
	const bytes = Buffer.from(f.artifact.binary), sections = packageSections(bytes), section = sections.fonts;
	const length = bytes.readUInt32LE(section + 3), start = section + 12;
	// This fixture has only text and singleton constants. Each text length
	// prefix is replaced with a four-byte-aligned, 20-byte fixed header.
	let growth = 0, cursor = 18;
	for (let left = bytes.readUInt16LE(16); left > 0; left--) {
		const tag = bytes[cursor++];
		if (tag === 3) {
			growth += 16 + (-(cursor + growth) & 3);
			cursor += 4 + bytes.readUInt32LE(cursor);
		} else assert.ok(tag === 0 || tag === 4, 'Unexpected constant in font fixture');
	}
	assert.equal(cursor, sections.states);
	// The fixed image omits instructions, exception handlers and the board
	// policy before the font table. Register and signature contracts follow it.
	let elided = 2 + 16 * bytes.readUInt16LE(sections.handlers), offset = sections.functions + 2;
	for (let count = bytes.readUInt16LE(sections.functions); count > 0; count--) {
		const instructions = bytes.readUInt32LE(offset + 4);
		elided += 8 * instructions; offset += 8 + 8 * instructions;
	}
	elided += sections.fonts - sections.boardPolicy;
	const image = await readFile(accepted.image);
	assert.ok(isFixedImageOf(image, bytes));
	assert.equal(image.length, sections.types + growth - elided);
	const fixedStart = start + growth - elided;
	assert.deepEqual(image.subarray(fixedStart, fixedStart + length), regular);
	// The real registration passes the link check that verify-firmware applies.
	assert.equal(validateFixedImageLink({ application: Buffer.concat([Buffer.alloc(8), image]), fixedImage: image,
		packageBytes: bytes, derived: image, registration: await readFile(accepted.registration, 'utf8') }), true);
	bytes.write('OTTO', start, 'ascii');
	bytes.writeUInt32LE(crc32(bytes.subarray(start, start + length)), section + 7);
	bytes.writeUInt32LE(crc32(bytes.subarray(16)), 12);
	await writeFile(f.packaged, bytes);
	rejected(emit(f.packaged, f.device, 'embedded-malformed'), /TrueType|glyf|font format/i);
});

test('headless fixed packages need neither font files nor a font snapshot directory', async () => {
	const directory = join(temporary, `headless-${sequence++}`), device = join(directory, 'device');
	await mkdir(device, { recursive: true });
	const artifact = compileSourceArtifact(`import unused from './missing.ttf';console.log('headless');`,
		{ fileName: join(directory, 'main.ts'), target: 'desktop', assets: 'external' });
	assert.equal(artifact.binary.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC); assert.deepEqual(artifact.assets, []);
	const input = join(directory, 'app.uvm'); await writeFile(input, artifact.binary);
	const packed = await packFirmwareAssets(input, [], device);
	assert.deepEqual(packed, { entries: [], bytes: 0 });
	assert.equal(existsSync(join(device, 'font-validation')), false);
	const accepted = emit(input, device, 'headless');
	assert.equal(accepted.status, 0, accepted.stderr);
});
