// SilicTS native Teensy 4.1 linker integration. MIT licensed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ensureTeensyTools, teensySupported } from '../tools/setup-teensy.mjs';
import { linkTeensy } from '../tools/firmware-teensy-link.mjs';

test('Teensy linking rejects unrelated cores, missing applications and cancellation before staging', async () => {
	await assert.rejects(linkTeensy({ tools: { coreId: 'esp32s3' }, source: 'void setup() {}' }), /Teensy 4.1/);
	await assert.rejects(linkTeensy({ tools: { coreId: 'imxrt1062' }, source: '  ' }), /generated C\+\+/);
	await assert.rejects(linkTeensy({ signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('PJRC linker emits reproducible ARM firmware and reuses only the pinned core across projects',
	{ skip: !teensySupported && 'PJRC package currently targets Windows x64', timeout: 180000 }, async t => {
		let tools;
		try { tools = await ensureTeensyTools({ setup: false, readOnly: true }); }
		catch (error) {
			if (error.code === 'TEENSY_TOOLS_MISSING') return t.skip(error.message);
			throw error;
		}
		const temp = await mkdtemp(join(tmpdir(), 'silicts teensy link '));
		t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }));
		const source = `void setup() {
			pinMode(13, OUTPUT);
			Serial.begin(115200);
			Serial.println("SilicTS smoke");
		}
		void loop() { digitalToggleFast(13); delay(250); }`;
		const outputDir = join(temp, 'first project');
		const files = await linkTeensy({ tools, outputDir, source });
		assert.deepEqual(files, { elf: join(outputDir, 'firmware.elf'), hex: join(outputDir, 'firmware.hex') });
		assert.deepEqual((await readdir(outputDir)).sort(), ['firmware.elf', 'firmware.hex']);
		const elf = await readFile(files.elf), hex = await readFile(files.hex, 'ascii');
		assert.equal(elf.readUInt16LE(18), 40); // ELF EM_ARM
		assert.match(hex, /^:0200000460009A\r?$/m);
		assert.ok(hex.trimEnd().endsWith(':00000001FF'));
		const symbols = execFileSync(tools.nm, ['--defined-only', files.elf],
			{ env: tools.env, encoding: 'utf8', windowsHide: true });
		assert.match(symbols, /^60001000 \w ImageVectorTable\r?$/m);
		for (const name of ['ResetHandler', 'setup', 'loop', 'main'])
			assert.match(symbols, new RegExp(' T ' + name + '\\r?$', 'm'));
		const second = await linkTeensy({ tools, outputDir: join(temp, 'other'), source });
		assert.ok((await readFile(second.elf)).equals(elf));
		assert.equal(await readFile(second.hex, 'ascii'), hex);
		await linkTeensy({ tools, outputDir, source: source.replace('delay(250)', 'delay(500)') });
		const changed = await readFile(files.hex, 'ascii');
		assert.notEqual(changed, hex);
		await assert.rejects(linkTeensy({ tools, outputDir, source: '#error invalid application' }), /invalid application/);
		assert.equal(await readFile(files.hex, 'ascii'), changed);
		assert.deepEqual((await readdir(outputDir)).sort(), ['firmware.elf', 'firmware.hex']);
	});
