// SilicTS portable ES8311 behavior against the original pinned codec. MIT licensed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { findClang, runTool } from '../tools/clang.mjs';
import { AUDIO_CODEC_VERSION, AUDIO_CODEC_SHA256, prepareAudioCodec } from '../tools/audio-codec.mjs';
import { toolchainPaths } from '../tools/toolchain-paths.mjs';

const root = resolve(import.meta.dirname, '..');
const cache = join(toolchainPaths().vendorRoot, 'audio-codec', 'esp_codec_dev-' + AUDIO_CODEC_VERSION);
const archive = cache + '.zip';
const cached = existsSync(archive) || existsSync(cache + '-' + AUDIO_CODEC_SHA256.slice(0, 12));
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }

test('ES8311 needs only the SilicTS HAL and propagates the first I2C failure', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 60000,
}, async t => {
	assert.ok(clang, missing);
	const out = join(root, 'out');
	mkdirSync(out, { recursive: true });
	const dir = mkdtempSync(join(out, 'es8311-trace-'));
	t.after(() => {
		assert.equal(dirname(dir), out);
		rmSync(dir, { recursive: true, force: true });
	});
	function trace(name, flags) {
		const exe = join(dir, name + (process.platform === 'win32' ? '.exe' : ''));
		runTool(clang, ['-std=c11', '-I.', ...flags, join(root, 'tests/fixtures/es8311-parity.c'), '-o', exe], { cwd: dir });
		return runTool(exe, [], { cwd: dir, timeout: 5000 }).trim().split(/\r?\n/);
	}
	writeFileSync(join(dir, 'mock.h'), `
static inline int silicts_i2c_read_reg8(silicts_i2c_t device, uint8_t reg, uint8_t *value, uint32_t timeout_ms) {
    assert(device == &bus && timeout_ms == 100);
    return transfer(false, reg, value);
}
static inline int silicts_i2c_write_reg8(silicts_i2c_t device, uint8_t reg, uint8_t value, uint32_t timeout_ms) {
    assert(device == &bus && timeout_ms == 100);
    return transfer(true, reg, &value);
}
`);
	const actual = trace('portable', ['-Wall', '-Wextra', '-Werror', '-DSILICTS_HAL_AUDIO=1',
		'-DSILICTS_DETAIL_CHIP="mock"', '-DSILICTS_DETAIL_PLATFORM="mock"', '-DSILICTS_DETAIL_DRIVER_HEADER="mock.h"',
		'-I' + join(root, 'native/include'), '-I' + join(root, 'hardware/drivers/audio/es8311')]);
	// Normalized trace from esp_codec_dev 1.3.6, including 27 mode/rate cases and all
	// 2,525 level/gain combinations. Fresh checkouts need no network or vendor SDK.
	const referenceHash = '45a8d3d8ba6b5fd98c783df973f6dd4a1c2b3fba01fa3f621b206ec9e9780c51';
	if (cached) await t.test('all register reads and writes match the cached reference', async () => {
		// The reference builds separately, so its headers cannot leak into the portable driver.
		const codec = await prepareAudioCodec({ archive });
		writeFileSync(join(dir, 'esp_log.h'), '#include <stdlib.h>\n#define ESP_LOGE(...)\n#define ESP_LOGD(...)\n#define ESP_LOGI(...)\n');
		writeFileSync(join(dir, 'esp_err.h'), '#pragma once\nenum { ESP_FAIL = -1, ESP_ERR_INVALID_ARG = 1, ESP_ERR_NO_MEM, ESP_ERR_NOT_SUPPORTED, ESP_ERR_NOT_FOUND, ESP_ERR_INVALID_STATE };\n');
		const expected = trace('reference', ['-DREFERENCE', ...codec.includeDirectories.map(dir => '-I' + dir),
			...codec.sources.filter(file => !file.endsWith('esp_codec_dev_os.c')), ...(process.platform === 'win32' ? [] : ['-lm'])]);
		for (let i = 0; i < Math.max(actual.length, expected.length); i++)
			assert.equal(actual[i], expected[i], 'Register trace line ' + (i + 1));
	});
	assert.equal(createHash('sha256').update(actual.join('\n')).digest('hex'), referenceHash);
});
