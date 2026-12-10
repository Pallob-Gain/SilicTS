// SilicTS native operation-code tables. Project license not selected.
// ESP workers switch on numeric codes; the Rust bridges map each verified binding
// name to index + 1. These checks keep the two sides and the binding tables in step.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const read = path => readFileSync(join(root, path), 'utf8').replaceAll('\r\n', '\n');

// Rust string table: names inside `const NAME: &[&str] = &[ ... ];`.
function rustTable(path, constant) {
	const source = read(path);
	const match = source.match(new RegExp(`const ${constant}: &\\[&str\\] = &\\[([\\s\\S]*?)\\];`));
	assert.ok(match, `${constant} must exist in ${path}`);
	return [...match[1].matchAll(/"([^"]+)"/g)].map(item => item[1]);
}
// C enum members in declaration order, from the first `= 1` member to `*_END`.
function cEnum(path, first, end) {
	const source = read(path);
	const start = source.indexOf(`${first}=1`) >= 0 ? source.indexOf(`${first}=1`) : source.indexOf(`${first} = 1`);
	const stop = source.indexOf(end, start);
	assert.ok(start >= 0 && stop > start, `${first}..${end} must exist in ${path}`);
	return [...source.slice(start, stop).matchAll(/\b([A-Z][A-Z0-9_]+)\b/g)].map(item => item[1]);
}
const camel = words => words.map((word, index) => index ? word[0] + word.slice(1).toLowerCase() : word.toLowerCase()).join('');
// Binding names declared in a runtime table.
function runtimeBindings(path) {
	const source = read(path);
	return new Set([...source.matchAll(/"(silicts\.[A-Za-z0-9.]+)"/g)].map(item => item[1]));
}

test('ESP network operation codes match the C enum and the runtime binding table', () => {
	const names = rustTable('platforms/esp32s3/src/network.rs', 'OPERATIONS');
	const members = cEnum('platforms/esp32s3/main/uvm_network_ops.h', 'UVM_NET_WIFI_START', 'UVM_NET_OPERATION_END');
	assert.equal(names.length, members.length);
	members.forEach((member, index) => {
		const words = member.replace(/^UVM_NET_/, '').split('_');
		const group = ['WIFI', 'TCP', 'HTTP', 'UDP', 'TLS', 'WS'].includes(words[0]) ? words.shift().toLowerCase() : 'net';
		assert.equal(names[index], `silicts.${group}.${camel(words)}`, `${member} is code ${index + 1}`);
	});
	const bindings = runtimeBindings('runtime/src/network.rs');
	assert.deepEqual(names.filter(name => !bindings.has(name)), []);
	assert.deepEqual([...bindings].filter(name => !names.includes(name) && !name.endsWith('.isSimulated')), []);
	assert.doesNotMatch(read('platforms/esp32s3/main/uvm_network.c'), /strcmp\(op,|cJSON/);
});

test('ESP filesystem operation codes match the C enum and the runtime binding table', () => {
	const names = rustTable('platforms/esp32s3/src/filesystem.rs', 'FILESYSTEM_OPERATIONS');
	const members = cEnum('platforms/esp32s3/main/uvm_filesystem.c', 'FS_MOUNT', 'FS_OPERATION_END');
	assert.deepEqual(members.map(member => 'silicts.fs.' + camel(member.replace(/^FS_/, '').split('_'))), names);
	assert.deepEqual([...runtimeBindings('runtime/src/filesystem.rs')].sort(), [...names].sort());
	assert.doesNotMatch(read('platforms/esp32s3/main/uvm_filesystem.c'), /strcmp\(op,|cJSON|\.typed/);
});

test('ESP audio operation codes match the C enum and the runtime binding table', () => {
	const names = rustTable('platforms/esp32s3/src/audio.rs', 'AUDIO_OPERATIONS');
	const members = cEnum('platforms/esp32s3/main/uvm_audio.c', 'AUDIO_OPEN', 'AUDIO_OPERATION_END');
	// AUDIO_MP3_OPEN -> mp3.open, AUDIO_ENCODED_INFO -> encoded.info.
	assert.deepEqual(members.map(member => 'silicts.audio.' + member.replace(/^AUDIO_/, '').toLowerCase().replaceAll('_', '.')), names);
	const bindings = runtimeBindings('runtime/src/audio.rs');
	assert.deepEqual([...bindings].filter(name => !name.endsWith('.isSimulated')).sort(), [...names].sort());
	assert.doesNotMatch(read('platforms/esp32s3/main/uvm_audio.c'), /strcmp\(\(const char \*\)name|\.typed"/);
});
