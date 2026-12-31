// SilicTS native source snapshot tests. Project license not selected.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { nativeInputs, snapshotNative } from '../tools/native-snapshot.mjs';

function fixture(t) {
	const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'SilicTS native snapshot '));
	t.after(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 }));
	const root = path.join(folder, 'project'), stage = path.join(folder, 'stage');
	fs.mkdirSync(stage);
	const write = (name, body) => {
		const file = path.join(root, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, body);
	};
	write('api/library.h', '#include <stdint.h>\n');
	write('src/main.cpp', '#include "library.h"\n');
	return { root, stage, write, options: { header: 'api/library.h', sources: ['src/main.cpp'] } };
}

test('snapshot includes only transitive project sources, with a stable portable input list and layout', t => {
	const { root, stage, write, options } = fixture(t);
	write('api/library.h', '#pragma once\n#include <stdint.h>\n#include /* header */ \\\r\n <chip/defs.hpp>\n');
	write('include/chip/defs.hpp', '#include "../external.h"\n#include "library.h"\n');
	write('include/external.h', '#if ESP_PLATFORM\n# include "chip/target.h"\n#endif\n');
	write('include/chip/target.h', '#include <freertos/FreeRTOS.h>\n');
	write('src/main.cpp', '#include "library.h"\n#include "nearby.h"\n');
	write('src/nearby.h', '/*\n#include "hidden.h"\n*/\nconst char* s = R"data(\n#include "hidden.h"\n)data";\n');
	write('src/hidden.h', 'private');
	write('api/nearby.h', 'unrelated');
	write('include/config.ts', 'private');
	write('include/chip/unused.h', 'unused');
	write('include/empty/unrelated.txt', 'unrelated');
	const settings = { ...options, header: './api\\library.h', includeDirectories: ['./include', 'include/empty'], defines: ['OPT=1'] };
	const files = ['api/library.h', 'include/chip/defs.hpp', 'include/chip/target.h', 'include/external.h', 'src/main.cpp', 'src/nearby.h'];
	assert.deepEqual(nativeInputs(root, settings), files);
	const result = snapshotNative(root, stage, settings);
	assert.deepEqual(result, { ...settings, header: options.header, includeDirectories: ['include', 'include/empty'] });
	assert.deepEqual(nativeInputs(stage, result), files);
	for (const file of files) assert.deepEqual(fs.readFileSync(path.join(stage, file)), fs.readFileSync(path.join(root, file)));
	const copied = fs.readdirSync(stage, { recursive: true }).filter(entry => fs.statSync(path.join(stage, entry)).isFile());
	assert.deepEqual(copied.map(name => name.replaceAll('\\', '/')).sort(), files);
	assert.throws(() => snapshotNative(root, stage, settings), /must be empty/);
});

test('rejects missing or nonliteral includes before any file is staged', t => {
	const { root, stage, write, options } = fixture(t);
	write('api/library.h', '#include "missing.h"');
	assert.throws(() => snapshotNative(root, stage, options), /missing.h.*--include/);
	write('api/library.h', '#define DEP "x.h"\n#include DEP\n');
	assert.throws(() => snapshotNative(root, stage, options), /literal #include/);
	assert.deepEqual(fs.readdirSync(stage), []);
});

test('refuses paths outside the project, non-native files and linked sources', t => {
	const { root, stage, write, options } = fixture(t);
	write('config.ts', 'private');
	for (const header of ['../other.h', 'C:\\secrets.h', '/secrets.h', 'config.ts', '.git/config.h', 'api/library.h:stream'])
		assert.throws(() => nativeInputs(root, { ...options, header }), /project|native/);
	write('api/library.h', '#include "../../secret.h"');
	assert.throws(() => snapshotNative(root, stage, options), /escapes/);
	write('api/library.h', '#include "link/secret.h"');
	fs.symlinkSync(stage, path.join(root, 'api/link'), process.platform === 'win32' ? 'junction' : 'dir');
	assert.throws(() => snapshotNative(root, stage, options), /links/);
	fs.linkSync(path.join(root, 'api/library.h'), path.join(root, 'another.h'));
	assert.throws(() => nativeInputs(root, { ...options, header: 'another.h' }), /links/);
});

test('ABI and device headers stay with the toolchain while local matches are preserved', t => {
	const { root, stage, write, options } = fixture(t);
	write('src/main.cpp', '#include "uvm_native.h"\n#include "esp_heap_caps.h"\n#include "freertos/FreeRTOS.h"\n#include "esp_sensor.h"\n');
	write('api/esp_sensor.h', '// my sensor');
	assert.throws(() => nativeInputs(root, options), /esp_heap_caps.h/);
	const installed = snapshotNative(root, stage, { ...options, targets: ['esp32s3'] });
	assert.deepEqual(nativeInputs(stage, installed), ['api/esp_sensor.h', 'api/library.h', 'src/main.cpp']);
});
