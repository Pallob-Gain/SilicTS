// SilicTS ESP filesystem range, cursor and namespace fault injection. No license selected.
import { toolchainPaths } from '../tools/toolchain-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';
const root = resolve('.'), json = join(process.env.UVM_ESP_IDF || resolve(toolchainPaths().packages, 'esp-idf'), 'components/json/cJSON');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
if (!existsSync(join(json, 'cJSON.c'))) missing = 'Pinned ESP-IDF cJSON is not cached';
test('ESP filesystem rejects namespace aliases, preserves file positions and streams bounded directory batches', { skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 30000 }, () => {
	assert.ok(!missing, missing);
	const output = join(root, 'out'); mkdirSync(output, { recursive: true }); const directory = mkdtempSync(join(output, 'filesystem-native-test-'));
	try {
		const source = readFileSync(join(root, 'platforms/esp-idf/main/uvm_filesystem.c'), 'utf8');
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
#include "uvm_native_data.h"
typedef struct {unsigned position;} DIR;
enum { DT_REG=1, DT_DIR=2 };
struct dirent {unsigned char d_type;char d_name[256];};
typedef int wl_handle_t;
typedef struct {} sdmmc_card_t;
typedef int32_t fs_test_offset;
typedef long long fs_test_size;
#define off_t fs_test_offset
#define ssize_t fs_test_size
struct stat { off_t st_size; };
` + types + String.raw`
static uint64_t generation=4,next_file=1;
static unsigned writes, reads;
static off_t cursor=7;
static bool mock_append;
static bool allocation_fail,unmount_fail;
static unsigned mounts,unmounts,closes;
static unsigned dir_opens,dir_reads,dir_closes;
static bool fail_dirread;
static DIR *opendir(const char *name){
    assert(!strcmp(name,"/storage/music"));dir_opens++;return calloc(1,sizeof(DIR));
}
static int closedir(DIR *dir){assert(dir);free(dir);dir_closes++;return 0;}
static int readdir_r(DIR *dir,struct dirent *entry,struct dirent **out){
    if(fail_dirread)return EIO;
    *out=NULL;
    if(dir->position>=1003)return 0;
    unsigned index=dir->position++;
    dir_reads++;*out=entry;entry->d_type=index<3?DT_DIR:DT_REG;
    if(index<3)strcpy(entry->d_name,index==0?".":index==1?"..":"folder");
    else snprintf(entry->d_name,sizeof(entry->d_name),"song-%u.mp3",index-3);
    return 0;
}
static const unsigned char data[]="abcdefghijklmnop";
static off_t lseek(int fd,off_t position,int origin){assert(fd==42);if(origin==SEEK_SET)cursor=position;else if(origin==SEEK_CUR)cursor+=position;else assert(false);return cursor;}
static int fstat(int fd,struct stat *s){assert(fd==42);s->st_size=16;return 0;}
static ssize_t read(int fd,void *bytes,size_t count){assert(fd==42);reads++;if(cursor>=FS_FILE_LIMIT){assert(count<=(size_t)(INT32_MAX-cursor));memset(bytes,42,count);cursor+=count;return count;}if(count>(size_t)(16-cursor))count=16-cursor;memcpy(bytes,data+cursor,count);cursor+=count;return count;}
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
static fs_job_t open_cursor(void){
    const char *name="/storage/music";
    uvm_native_argument arg={.tag=UVM_NATIVE_STRING,.length=(uint32_t)strlen(name),.value.bytes=(const uint8_t*)name};
    fs_job_t j={.created_mount=-1};
    j.arguments=uvm_native_copy_arguments(&arg,1,256,8192,malloc,&j.input,&j.input_length);
    assert(j.arguments);open_directory(&j);return j;
}
static void check_directory(void){
    fs_job_t j=open_cursor();
    assert(j.kind==4&&j.created_file==1&&dir_opens==1&&dir_reads==0);
    assert(affected_file("/storage/music"));
    release(&j);
    j=operation(8,0);file_io(&j,false);assert(j.kind==5&&!reads);release(&j);
    for(int amount=0;amount<=17;amount+=17){
        j=operation(amount,0);read_directory(&j);assert(j.kind==5&&!dir_reads);release(&j);
    }
    // The first read requests only two entries and skips dot names.
    j=operation(2,0);read_directory(&j);
    assert(j.kind==6&&j.output[5]==2&&dir_reads==4);
    uvm_data_writer expected=uvm_data_begin();uvm_data_array(&expected,2);
    for(int n=0;n<2;n++){
        uvm_data_object(&expected,3);
        uvm_data_field_string(&expected,"name",n?"song-0.mp3":"folder");
        uvm_data_field_bool(&expected,"isFile",n==1);
        uvm_data_field_bool(&expected,"isDirectory",n==0);
    }
    assert(!expected.failed&&j.output_length==expected.length&&!memcmp(j.output,expected.bytes,expected.length));
    free(expected.bytes);release(&j);
    fail_dirread=true;j=operation(1,0);read_directory(&j);assert(j.kind==5&&j.output_length>=4&&!memcmp(j.output,"EIO:",4));release(&j);
    fail_dirread=false;
    for(unsigned left=999;left;){
        unsigned n=left<16?left:16;
        j=operation(16,0);read_directory(&j);
        assert(j.kind==6&&j.output[5]==n&&j.output[6]==0);
        release(&j);left-=n;
    }
    assert(dir_reads==1003&&dir_opens==1);
    j=operation(1,0);read_directory(&j);assert(j.kind==6&&j.output_length==7&&j.output[5]==0);release(&j);
    j=operation(1,0);fs_file_t *f=file_handle(&j,true);assert(f&&release_handle(f)==0);release(&j);
    assert(dir_closes==1&&!affected_file("/storage/music"));
    j=operation(1,0);read_directory(&j);assert(j.kind==5);release(&j);
    // Cancellation before delivery rolls back exactly the new directory.
    j=open_cursor();rollback(&j);release(&j);assert(dir_closes==2);
    for(int i=0;i<FS_FILES;i++){j=open_cursor();assert(j.kind==4);release(&j);}
    j=open_cursor();assert(j.kind==5&&dir_opens==FS_FILES+2);release(&j);
    assert(cleanup()&&dir_closes==dir_opens&&!closes);
}
int main(void){
    drives[0].mounted=true;drives[0].wl=1;
    check_directory();
    generation=4;unmounts=0;drives[0].mounted=true;
    expect_path("/storage",true,"");expect_path("/storage/folder/file.txt",true,"");
    const char *invalid[]={"storage/file","/storage/..","/storage/.","/storage//file","/storage/file/","/storage/file.","/storage/file ","/storage/CON.txt","/storage/com1","/storage/x:y","/storage/x\\y","/storage/x?y","/storage/x\ny"};
    for(unsigned i=0;i<sizeof(invalid)/sizeof(invalid[0]);i++)expect_path(invalid[i],false,"EINVAL:");
    expect_path("/unknown/file",false,"ENODEV:");drives[0].mounted=false;expect_path("/storage/file",false,"ENODEV:");drives[0].mounted=true;
    expect_path("/storage/a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q",false,"EINVAL:");
    char long_name[150];memset(long_name,'a',sizeof(long_name));memcpy(long_name,"/storage/",9);long_name[149]=0;expect_path(long_name,false,"EINVAL:");
    files[0]=(fs_file_t){.fd=42,.id=1,.used=true,.readable=true,.writable=true};
    strcpy(files[0].path,"/storage/folder/test.txt");assert(affected_file("/storage/folder"));assert(affected_file("/storage/FOLDER/TEST.TXT"));assert(!affected_file("/storage/other"));
    fs_job_t j=operation(3,2);read_directory(&j);assert(j.kind==5);release(&j);
    j=operation(3,2);file_io(&j,false);assert(j.kind==3&&j.output_length==3&&!memcmp(j.output,"cde",3)&&cursor==7);release(&j);
    allocation_fail=true;j=operation(3,2);file_io(&j,false);assert(j.kind==5&&cursor==7);release(&j);
    j=operation(2,-1);file_io(&j,false);assert(j.kind==3&&j.output_length==2&&!memcmp(j.output,"hi",2)&&cursor==9);release(&j);
    files[0].append=true;mock_append=true;j=operation(2,1);file_io(&j,false);assert(j.kind==3&&!memcmp(j.output,"bc",2)&&cursor==9);release(&j);
    j=operation(0,1);j.input=(uint8_t*)"ok";j.input_length=2;file_io(&j,true);assert(j.kind==5&&writes==0);release(&j);
    j=operation(0,-1);j.input=(uint8_t*)"ok";j.input_length=2;file_io(&j,true);assert(j.kind==1&&j.number==2&&cursor==18);release(&j);
    files[0].append=false;mock_append=false;cursor=7;j=operation(0,2);j.input=(uint8_t*)"ok";j.input_length=2;file_io(&j,true);assert(j.kind==1&&j.number==2&&cursor==7);release(&j);
    unsigned previous_writes=writes;j=operation(0,FS_FILE_LIMIT);j.input=(uint8_t*)"x";j.input_length=1;file_io(&j,true);assert(j.kind==5&&writes==previous_writes);release(&j);
    j=operation(1,17);file_io(&j,false);assert(j.kind==3&&!j.output_length&&cursor==7);release(&j);
    j=operation(1,FS_FILE_LIMIT+1);file_io(&j,false);assert(j.kind==5&&cursor==7);release(&j);
    files[0].writable=false;
    j=operation(4096,INT32_MAX-1);file_io(&j,false);assert(j.kind==3&&j.output_length==1&&j.output[0]==42&&cursor==7);release(&j);
    j=operation(4096,INT32_MAX);file_io(&j,false);assert(j.kind==3&&!j.output_length&&cursor==7);release(&j);
    cursor=INT32_MAX-2;
    j=operation(4096,-1);file_io(&j,false);assert(j.kind==3&&j.output_length==2&&cursor==INT32_MAX);release(&j);
    j=operation(1,-1);file_io(&j,false);assert(j.kind==3&&!j.output_length&&cursor==INT32_MAX);release(&j);
    files[0].writable=true;cursor=7;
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
		const build = spawnSync(clang, ['-std=c11', '-I', json, '-I', directory, '-I', join(root, 'platforms/esp-idf/main'), join(directory, 'harness.c'), join(json, 'cJSON.c'), '-o', executable], { windowsHide: true, encoding: 'utf8', timeout: 20000 });
		assert.equal(build.error, undefined); assert.equal(build.status, 0, build.stdout + build.stderr);
		const run = spawnSync(executable, [], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
		assert.equal(run.error, undefined); assert.equal(run.status, 0, run.stdout + run.stderr);
	} finally { assert.equal(dirname(directory), output); rmSync(directory, { recursive: true, force: true }); }
});
