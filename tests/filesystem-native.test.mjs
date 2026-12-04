// SilicTS ESP filesystem range, cursor and namespace fault injection. No license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';
const root = resolve('.'), json = join(root, '.cache/esp/esp-idf/components/json/cJSON');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
if (!existsSync(join(json, 'cJSON.c'))) missing = 'Pinned ESP-IDF cJSON is not cached';
test('ESP filesystem rejects namespace aliases and preserves explicit-position file cursors', { skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 30000 }, () => {
	assert.ok(!missing, missing);
	const output = join(root, 'out'); mkdirSync(output, { recursive: true }); const directory = mkdtempSync(join(output, 'filesystem-native-test-'));
	try {
		const source = readFileSync(join(root, 'platforms/esp32s3/main/uvm_filesystem.c'), 'utf8');
		const types = source.slice(source.indexOf('#define FS_FILES'), source.indexOf('static portMUX_TYPE'));
		const validation = source.slice(source.indexOf('static const char *error_code'), source.indexOf('static bool root_path'));
		const handle = source.slice(source.indexOf('static fs_file_t *file_handle'), source.indexOf('static bool file_flags'));
		const io = source.slice(source.indexOf('static void file_io'), source.indexOf('static void inspect'));
		const mounting = source.slice(source.indexOf('static bool root_path'), source.indexOf('static fs_file_t *file_handle'));
		const cleanup = source.slice(source.indexOf('static void rollback'), source.indexOf('static void worker_loop'));
		writeFileSync(join(directory, 'uvm_fs_config.h'), '#define UVM_FS_DRIVE_COUNT 1\nstatic const fs_config_t uvm_fs_config[]={{"storage","storage",1,0,0,0,{0}}};\n');
		writeFileSync(join(directory, 'harness.c'), String.raw`
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <ctype.h>
#include <math.h>
#include <errno.h>
#include "cJSON.h"
#include "uvm_native_transport.h"
typedef int wl_handle_t;
typedef struct {} sdmmc_card_t;
typedef long long fs_test_offset;
typedef long long fs_test_size;
#define off_t fs_test_offset
#define ssize_t fs_test_size
struct stat { off_t st_size; };
` + types + String.raw`
static uint64_t generation=4;
static unsigned writes, reads;
static off_t cursor=7;
static bool mock_append;
static bool allocation_fail,unmount_fail;
static unsigned mounts,unmounts,closes;
static const unsigned char data[]="abcdefghijklmnop";
static off_t lseek(int fd,off_t position,int origin){assert(fd==42);if(origin==SEEK_SET)cursor=position;else if(origin==SEEK_CUR)cursor+=position;else assert(false);return cursor;}
static int fstat(int fd,struct stat *s){assert(fd==42);s->st_size=16;return 0;}
static ssize_t read(int fd,void *bytes,size_t count){assert(fd==42);reads++;if(count>(size_t)(16-cursor))count=16-cursor;memcpy(bytes,data+cursor,count);cursor+=count;return count;}
static ssize_t write(int fd,const void *bytes,size_t count){assert(fd==42);assert(bytes||!count);writes++;if(mock_append)cursor=16;cursor+=count;return count;}
static int close(int fd){assert(fd==42);closes++;return 0;}
static void *injected_malloc(size_t size){if(allocation_fail){allocation_fail=false;return NULL;}return malloc(size);}
#define UVM_FS_FLASH
#define ESP_OK 0
#define ESP_FAIL -1
#define ESP_ERR_NOT_SUPPORTED -2
typedef int esp_err_t;
typedef struct {bool format_if_mount_failed;int max_files;} esp_vfs_fat_mount_config_t;
#define VFS_FAT_MOUNT_DEFAULT_CONFIG() ((esp_vfs_fat_mount_config_t){0})
static esp_err_t esp_vfs_fat_spiflash_mount_rw_wl(const char *base,const char *label,const esp_vfs_fat_mount_config_t *cfg,wl_handle_t *wl){assert(!strcmp(base,"/storage")&&!strcmp(label,"storage")&&!cfg->format_if_mount_failed&&cfg->max_files==8);mounts++;*wl=1;return ESP_OK;}
static esp_err_t esp_vfs_fat_spiflash_unmount_rw_wl(const char *base,wl_handle_t wl){assert(!strcmp(base,"/storage")&&wl==1);unmounts++;return unmount_fail?ESP_FAIL:ESP_OK;}
static const char *esp_err_to_name(esp_err_t error){(void)error;return "injected mount error";}
` + validation + mounting + handle + '#define malloc injected_malloc\n' + io + '\n#undef malloc\n' + cleanup + String.raw`
static void release(fs_job_t *j){free(j->arguments);free(j->output);memset(j,0,sizeof(*j));}
static void expect_path(const char *value,bool success,const char *error){fs_job_t j={0};char out[258];int drive=-1;assert(path(&j,value,out,&drive)==success);if(success){assert(drive==0&&!strcmp(value,out));}else assert(j.kind==5&&j.output_length>=strlen(error)&&!memcmp(j.output,error,strlen(error)));release(&j);}
static fs_job_t operation(int count,int position){
    uvm_native_argument values[3]={{.tag=UVM_NATIVE_HANDLE,.value.handle={.kind=17,.id=1,.generation=4}},
        {.tag=UVM_NATIVE_NUMBER,.value.number=count},{.tag=UVM_NATIVE_NUMBER,.value.number=position}};
    fs_job_t j={0};j.arguments=uvm_native_copy_arguments(values,3,256,8192,malloc,&j.input,&j.input_length);assert(j.arguments);return j;
}
int main(void){
    drives[0].mounted=true;
    expect_path("/storage",true,"");expect_path("/storage/folder/file.txt",true,"");
    const char *invalid[]={"storage/file","/storage/..","/storage/.","/storage//file","/storage/file/","/storage/file.","/storage/file ","/storage/CON.txt","/storage/com1","/storage/x:y","/storage/x\\y","/storage/x?y","/storage/x\ny"};
    for(unsigned i=0;i<sizeof(invalid)/sizeof(invalid[0]);i++)expect_path(invalid[i],false,"EINVAL:");
    expect_path("/unknown/file",false,"ENODEV:");drives[0].mounted=false;expect_path("/storage/file",false,"ENODEV:");drives[0].mounted=true;
    expect_path("/storage/a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q",false,"EINVAL:");
    char long_name[150];memset(long_name,'a',sizeof(long_name));memcpy(long_name,"/storage/",9);long_name[149]=0;expect_path(long_name,false,"EINVAL:");
    files[0]=(fs_file_t){.fd=42,.id=1,.used=true,.readable=true,.writable=true};
    strcpy(files[0].path,"/storage/folder/test.txt");assert(affected_file("/storage/folder"));assert(affected_file("/storage/FOLDER/TEST.TXT"));assert(!affected_file("/storage/other"));
    fs_job_t j=operation(3,2);file_io(&j,false);assert(j.kind==3&&j.output_length==3&&!memcmp(j.output,"cde",3)&&cursor==7);release(&j);
    allocation_fail=true;j=operation(3,2);file_io(&j,false);assert(j.kind==5&&cursor==7);release(&j);
    j=operation(2,-1);file_io(&j,false);assert(j.kind==3&&j.output_length==2&&!memcmp(j.output,"hi",2)&&cursor==9);release(&j);
    files[0].append=true;mock_append=true;j=operation(2,1);file_io(&j,false);assert(j.kind==3&&!memcmp(j.output,"bc",2)&&cursor==9);release(&j);
    j=operation(0,1);j.input=(uint8_t*)"ok";j.input_length=2;file_io(&j,true);assert(j.kind==5&&writes==0);release(&j);
    j=operation(0,-1);j.input=(uint8_t*)"ok";j.input_length=2;file_io(&j,true);assert(j.kind==1&&j.number==2&&cursor==18);release(&j);
    files[0].append=false;mock_append=false;cursor=7;j=operation(0,2);j.input=(uint8_t*)"ok";j.input_length=2;file_io(&j,true);assert(j.kind==1&&j.number==2&&cursor==7);release(&j);
    unsigned previous_writes=writes;j=operation(0,FS_FILE_LIMIT);j.input=(uint8_t*)"x";j.input_length=1;file_io(&j,true);assert(j.kind==5&&writes==previous_writes);release(&j);
    unsigned previous_reads=reads;j=operation(4097,0);file_io(&j,false);assert(j.kind==5&&reads==previous_reads);release(&j);
    files[0].used=false;j=operation(1,0);file_io(&j,false);assert(j.kind==5&&reads==previous_reads);release(&j);
    files[0].used=true;generation++;j=operation(1,0);file_io(&j,false);assert(j.kind==5&&reads==previous_reads);release(&j);
    files[0].used=false;drives[0].mounted=false;
    j=(fs_job_t){.created_mount=-1};mount_drive(&j,0);assert(j.kind==0&&mounts==1&&drives[0].mounted&&j.created_mount==0);
    rollback(&j);assert(unmounts==1&&!drives[0].mounted);release(&j);
    j=(fs_job_t){.created_mount=-1};mount_drive(&j,0);files[0].used=true;files[0].drive=0;
    rollback(&j);assert(drives[0].mounted&&unmounts==1);release(&j);
    j=(fs_job_t){.created_mount=-1};mount_drive(&j,0);assert(j.kind==5);release(&j);
    assert(cleanup());assert(closes==1&&unmounts==2&&!drives[0].mounted);
    j=(fs_job_t){.created_mount=-1};mount_drive(&j,0);unmount_fail=true;assert(!cleanup());assert(drives[0].poisoned);unsigned count=unmounts;assert(!cleanup());assert(unmounts==count);release(&j);
    /* A driver may unmount its volume and then fail to release the host bus.
     * Poisoned, already-unmounted storage must never reach IDF mount again. */
    drives[0].mounted=false;unsigned previous_mounts=mounts;
    j=(fs_job_t){.created_mount=-1};mount_drive(&j,0);assert(j.kind==5&&j.output_length>=4&&!memcmp(j.output,"EIO:",4)&&mounts==previous_mounts&&!drives[0].mounted);release(&j);
    return 0;
}
`);
		const executable = join(directory, process.platform === 'win32' ? 'filesystem.exe' : 'filesystem');
		const build = spawnSync(clang, ['-std=c11', '-I', json, '-I', directory, '-I', join(root, 'platforms/esp32s3/main'), join(directory, 'harness.c'), join(json, 'cJSON.c'), '-o', executable], { windowsHide: true, encoding: 'utf8', timeout: 20000 });
		assert.equal(build.error, undefined); assert.equal(build.status, 0, build.stdout + build.stderr);
		const run = spawnSync(executable, [], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
		assert.equal(run.error, undefined); assert.equal(run.status, 0, run.stdout + run.stderr);
	} finally { assert.equal(dirname(directory), output); rmSync(directory, { recursive: true, force: true }); }
});
