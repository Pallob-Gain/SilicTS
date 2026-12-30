// SilicTS fixed filesystem worker selection. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { NATIVE_BINDINGS } from '../sdk/fs/bindings.mjs';
import { findClang } from '../tools/aot.mjs';
import { firmwareStorageHeader, firmwareStorageSelection, validateFirmwareStorageSelection } from '../tools/firmware-storage.mjs';

const main = resolve('platforms/esp32s3/main');
const source = readFileSync(join(main, 'uvm_filesystem.c'), 'utf8');
const storage = [{ name: 'storage', type: 'flash', partition: { label: 'storage' } }];
const imports = names => names.map(method => {
	const { id, version } = NATIVE_BINDINGS.find(binding => binding.id === 'silicts.fs.' + method);
	return { name: id, version };
});
const fixed = { mode: 'aot', nativeLibraries: [] };
const selection = names => firmwareStorageSelection({ ...fixed, nativeImports: imports(names) });

test('an unrelated native dependency does not keep filesystem mutations', () => {
	const nativeImports = imports(['mount', 'stat', 'unmount']);
	const options = { mode: 'aot', nativeImports, nativeLibraries: ['panel'],
		nativeLibraryNeeds: [{ id: 'panel', declared: true, needs: ['silicts-audio'] }] };
	const storageSelection = firmwareStorageSelection(options);
	assert.deepEqual(storageSelection, firmwareStorageSelection({ ...fixed, nativeImports }));
	validateFirmwareStorageSelection({ ...options, storage, storageSelection }, { nativeImports }, firmwareStorageHeader(storage, storageSelection));
	options.nativeLibraryNeeds[0].needs = ['silicts-fs'];
	assert.equal(firmwareStorageSelection(options), undefined);
});

test('only verified fixed SDK operations select filesystem branches without changing wire IDs', () => {
	const names = NATIVE_BINDINGS.map(binding => binding.id.slice('silicts.fs.'.length));
	const rust = readFileSync(join(main, '../src/filesystem.rs'), 'utf8').split('const FILESYSTEM_OPERATIONS:')[1].split('];')[0];
	assert.deepEqual([...rust.matchAll(/"silicts\.fs\.(\w+)"/g)].map(match => match[1]), names);
	const codes = source.match(/enum \{ FS_MOUNT=1[^}]+FS_OPERATION_END/)[0];
	assert.deepEqual([...codes.matchAll(/\bFS_([A-Z]+)\b/g)].map(match => match[1].toLowerCase()), names);
	assert.deepEqual(selection([...names].reverse()), { version: 1, operations: names });
	const nativeImports = imports(['stat', 'mount', 'stat']);
	assert.deepEqual(firmwareStorageSelection({ ...fixed, nativeImports }), { version: 1, operations: ['mount', 'stat'] });
	for (const override of [{ mode: 'vm' }, { nativeLibraries: ['ext'] }, { arduino: true }, { nativeLibraries: undefined },
		{ nativeImports: undefined }, { nativeImports: [] }, { nativeImports: [{ name: 'silicts.fs.future', version: 1 }] },
		{ nativeImports: [{ name: 'silicts.fs.stat', version: 1 }] }, { nativeImports: [{}] }])
		assert.equal(firmwareStorageSelection({ ...fixed, nativeImports, ...override }), undefined);
});

test('the verifier rejects changed operations, omitted selection and a stale generated header', () => {
	const nativeImports = imports(['mount', 'stat']);
	const storageSelection = firmwareStorageSelection({ ...fixed, nativeImports });
	const manifest = { ...fixed, storage, storageSelection };
	const header = firmwareStorageHeader(storage, storageSelection);
	validateFirmwareStorageSelection(manifest, { nativeImports }, header);
	for (const invalid of [undefined, selection(['mount']), selection(['mount', 'format', 'stat'])])
		assert.throws(() => validateFirmwareStorageSelection({ ...manifest, storageSelection: invalid }, { nativeImports }, header), /operations/);
	assert.throws(() => validateFirmwareStorageSelection(manifest, { nativeImports }, header.replace('UVM_FS_USE_FORMAT 0', 'UVM_FS_USE_FORMAT 1')), /configuration/);
	assert.throws(() => firmwareStorageHeader(storage, { version: 1, operations: ['mount', 'bogus'] }), /Invalid/);
	validateFirmwareStorageSelection({ ...fixed, mode: 'vm', storage }, { nativeImports }, firmwareStorageHeader(storage));
	validateFirmwareStorageSelection({ ...fixed, storage: [] }, { nativeImports: [] }, undefined);
});

// Compile the actual worker with external VFS functions so that each retained
// operation is visible as a call in the optimized IR, independent of inlining.
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
function emitWorker(selected) {
	const types = source.slice(source.indexOf('#define FS_FILES'), source.indexOf('static portMUX_TYPE'))
		.replace('#include "uvm_fs_config.h"', firmwareStorageHeader(storage, selected));
	const worker = source.slice(source.indexOf('static const char *error_code'), source.indexOf('static void worker_loop'));
	const input = `
#include <stdio.h>
#include <errno.h>
#include <ctype.h>
#include "uvm_native_transport.h"
#include "uvm_native_data.h"
typedef int wl_handle_t, sdmmc_card_t, esp_err_t;
typedef struct {bool format_if_mount_failed;int max_files;} esp_vfs_fat_mount_config_t;
#define VFS_FAT_MOUNT_DEFAULT_CONFIG() ((esp_vfs_fat_mount_config_t){0})
#define UVM_FS_FLASH 1
enum {ESP_OK=0,ESP_FAIL=-1,ESP_ERR_NOT_SUPPORTED=-2};
extern int esp_vfs_fat_spiflash_mount_rw_wl(const char*,const char*,const esp_vfs_fat_mount_config_t*,int*);
extern int esp_vfs_fat_spiflash_unmount_rw_wl(const char*,int);
extern int esp_vfs_fat_spiflash_format_rw_wl(const char*,const char*);
extern const char *esp_err_to_name(int);
#define off_t int64_t
#define ssize_t int64_t
#define S_ISDIR(mode) ((mode)&1)
#define S_ISREG(mode) (!S_ISDIR(mode))
enum { O_RDONLY=1,O_RDWR=2,O_WRONLY=4,O_CREAT=8,O_TRUNC=16,O_EXCL=32,O_APPEND=64 };
struct stat { int st_mode; int64_t st_size, st_mtime; };
enum { DT_REG=1, DT_DIR=2 };
struct dirent { unsigned char d_type; char d_name[260]; };
typedef int DIR;
extern DIR* opendir(const char*);
extern struct dirent *readdir(DIR*);
extern int readdir_r(DIR*,struct dirent*,struct dirent**);
extern int closedir(DIR*);
extern int stat(const char*,struct stat*), fstat(int,struct stat*);
extern int open(const char*,int,int), close(int), fsync(int), mkdir(const char*,int), rmdir(const char*), unlink(const char*);
extern int64_t lseek(int,int64_t,int), read(int,void*,size_t), write(int,const void*,size_t);
${types}
static uint64_t generation=1,next_file=1;
${worker}
void run(fs_job_t *job){execute(job);}
void cancel(fs_job_t *job){rollback(job);}
bool stop(void){return cleanup();}
int tracks_paths(void){return sizeof(fs_file_t)>258;}
`;
	const result = spawnSync(clang, ['-std=c11', '-I', main, '-x', 'c', '-Os', '-S', '-emit-llvm', '-o', '-', '-'],
		{ input, windowsHide: true, encoding: 'utf8', timeout: 15000 });
	if (result.error) throw result.error;
	assert.equal(result.status, 0, result.stderr);
	return result.stdout;
}

test('compiled worker retains required cleanup but drops calls and file paths unreachable from each operation set',
	{ skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 60000 }, () => {
	assert.ok(clang, missing);
	for (const active of [[], ['open','read'], ['open','write','sync'], ['stat'], ['readdir'],
		['mkdir','rmdir','rename','format'], ['open','unlink'], ['opendir'], ['opendir','dirread','closedir'],
		['opendir','rename','closedir'], ['open','read','opendir','dirread','closedir','close'], undefined]) {
		const ir = emitWorker(active && selection(['mount', ...active]));
		const used = op => !active || active.includes(op);
		const called = name => ir.includes('@' + name + '(');
		for (const operation of ['open','read','write','readdir','rename','mkdir','rmdir','unlink'])
			assert.equal(called(operation), used(operation), String(active) + ' / ' + operation);
		assert.equal(called('fsync'), used('sync'));
		assert.equal(called('stat'), used('stat') || used('open') || used('rename') || used('rmdir') || used('unlink'));
		assert.equal(called('esp_vfs_fat_spiflash_format_rw_wl'), used('format'));
		assert.ok(called('esp_vfs_fat_spiflash_mount_rw_wl'));
		assert.ok(called('esp_vfs_fat_spiflash_unmount_rw_wl'));
		assert.equal(called('close'), used('open'));
		assert.equal(called('opendir'), used('opendir') || used('readdir'));
		assert.equal(called('readdir_r'), used('dirread'));
		// Reset and cancellation must release an opened directory, even if
		// the application has no explicit close operation.
		assert.equal(called('closedir'), used('opendir') || used('readdir'));
		const handles = used('open') || used('opendir');
		assert.equal(/^@files\b.*=/m.test(ir), handles);
		assert.equal(/@tracks_paths\([^)]*\)[^{]*\{[^}]*ret i32 1/.test(ir), handles && (used('rename') || used('rmdir') || used('unlink')));
	}
});
