// SilicTS native target discovery and compilation tests. MIT licensed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { findClang, runTool } from '../tools/clang.mjs';
import { bindLibrary, prepareNativeBuild } from '../tools/libraries.mjs';

let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
const options = { skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 60000 };

function fixture(t, header) {
	assert.ok(clang, missing);
	const output = resolve(import.meta.dirname, '../out');
	mkdirSync(output, { recursive: true });
	const project = mkdtempSync(join(output, 'native-target-'));
	t.after(() => {
		assert.equal(dirname(resolve(project)), output);
		rmSync(project, { recursive: true, force: true });
	});
	writeFileSync(join(project, 'target.h'), '#include <SilicTS.h>\n' + header);
	return project;
}

test('native header discovery, wrapper and library all use the selected core', options, async t => {
	const project = fixture(t, String.raw`
#if !defined(SILICTS_HAS_I2C) || !defined(SILICTS_HAS_SPI) || !defined(SILICTS_HAS_I2S)
# error Missing peripheral capabilities
#endif
#if (SILICTS_CHIP_HOST + SILICTS_CHIP_ESP32S3 + SILICTS_CHIP_ESP32C3 + SILICTS_CHIP_IMXRT1062) != 1
# error Expected exactly one active chip
#endif
#if SILICTS_CHIP_HOST
# if !SILICTS_HOST || !SILICTS_PLATFORM_HOST || SILICTS_HAS_I2C || SILICTS_HAS_SPI || SILICTS_HAS_I2S
#  error Wrong host capabilities
# endif
static_assert(SILICTS_POINTER_BITS == sizeof(void*) * 8);
#elif SILICTS_CHIP_ESP32S3
# if SILICTS_HOST || !SILICTS_PLATFORM_ESP_IDF || !SILICTS_VENDOR_ESPRESSIF || !SILICTS_ARCH_XTENSA
#  error Wrong ESP32-S3 target
# endif
# if !SILICTS_HAS_I2C || !SILICTS_HAS_SPI || !SILICTS_HAS_I2S || SILICTS_POINTER_BITS != 32
#  error Wrong ESP32-S3 capabilities
# endif
#elif SILICTS_CHIP_ESP32C3
# if SILICTS_HOST || !SILICTS_PLATFORM_ESP_IDF || !SILICTS_VENDOR_ESPRESSIF || !SILICTS_ARCH_RISCV32 || SILICTS_POINTER_BITS != 32
#  error Wrong ESP32-C3 target
# endif
#elif SILICTS_CHIP_IMXRT1062
# if SILICTS_HOST || !SILICTS_PLATFORM_TEENSY || !SILICTS_VENDOR_NXP || !SILICTS_ARCH_ARM || SILICTS_POINTER_BITS != 32
#  error Wrong Teensy target
# endif
#else
# error Missing target
#endif
int sample(int value);
`);
	writeFileSync(join(project, 'target.cpp'), String.raw`
#include "target.h"
#ifndef EXPECTED_CHIP
#define EXPECTED_CHIP "host"
#define EXPECTED_PLATFORM "host"
#endif
static_assert(__builtin_strcmp(SILICTS_CHIP_NAME, EXPECTED_CHIP) == 0);
static_assert(__builtin_strcmp(SILICTS_PLATFORM_NAME, EXPECTED_PLATFORM) == 0);
int sample(int value) { return value + SILICTS_HAS_SPI; }
`);
	const targets = ['host', 'esp32s3', 'esp32c3', 'imxrt1062'];
	const manifest = await bindLibrary(project, { header: 'target.h', sources: ['target.cpp'], clang, targets });
	assert.deepEqual(manifest.exports.map(symbol => symbol.name), ['sample']);
	const usedImports = [manifest.exports[0].id];
	for (const target of targets) {
		const directory = join(project, target);
		const build = await prepareNativeBuild(project, { target, directory, clang, usedImports });
		assert.deepEqual(build.bindings, usedImports);
		assert.equal(build.sources.length, 2);
		if (target === 'host') {
			assert.equal(build.objects.length, 2);
			continue;
		}
		// Check both translation units with the actual build inputs, without linking an MCU image.
		const platform = target === 'imxrt1062' ? 'teensy' : 'esp-idf';
		runTool(clang, ['-std=c++17', '-fsyntax-only', ...build.includeDirectories.flatMap(dir => ['-I', dir]),
			...build.defines.map(value => '-D' + value), '-DEXPECTED_CHIP="' + target + '"',
			'-DEXPECTED_PLATFORM="' + platform + '"', ...build.sources]);
	}
});

test('unused libraries add no flags and a library cannot override target selection', options, async t => {
	const project = fixture(t, 'int sample(int x);\n');
	await assert.rejects(bindLibrary(project, { header: 'target.h', clang, targets: ['esp32s3'],
		defines: ['SILICTS_PLATFORM_TEENSY=1'] }), /reserved/);
	const build = await prepareNativeBuild(project, { target: 'esp32s3', directory: join(project, 'empty') });
	assert.deepEqual(build.defines, []);
	assert.deepEqual(build.sources, []);
});

test('binding rejects incompatible target signatures before installing the library', options, async t => {
	const project = fixture(t, String.raw`
#if SILICTS_CHIP_ESP32S3
float scale(float input);
#else
int scale(int input);
#endif
`);
	await assert.rejects(bindLibrary(project, { header: 'target.h', clang, language: 'c', targets: ['host', 'esp32s3'] }),
		/different native signatures/i);
	assert.equal(existsSync(join(project, 'uvm.lock.json')), false);
	assert.equal(existsSync(join(project, '.uvm/libraries/target/binding.json')), false);
});
