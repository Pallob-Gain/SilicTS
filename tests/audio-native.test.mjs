// SilicTS native audio ownership, deadlines and cancellation tests. No license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';
const root=resolve('.');let clang,missing;try{clang=findClang();}catch(error){missing=error.message;}
test('native PCM audio owns copied payloads, bounds work and retires stale capabilities',{skip:missing&&process.env.UVM_REQUIRE_LLVM!=='1'?missing:false},()=>{
	assert.ok(!missing,missing);const out=join(root,'out');mkdirSync(out,{recursive:true});const dir=mkdtempSync(join(out,'audio-native-'));
	try{
		mkdirSync(join(dir,'freertos'));
		writeFileSync(join(dir,'esp_err.h'),`#pragma once\ntypedef int esp_err_t;\n#define ESP_OK 0\n#define ESP_FAIL -1\n#define ESP_ERR_NO_MEM 1\n#define ESP_ERR_TIMEOUT 2\n#define ESP_ERR_INVALID_ARG 3\n#define ESP_ERR_NOT_SUPPORTED 4\nconst char *esp_err_to_name(int e);\n`);
		writeFileSync(join(dir,'freertos/FreeRTOS.h'),`#pragma once\n#include <stdint.h>\ntypedef int portMUX_TYPE;\ntypedef void *TaskHandle_t;\n#define portMUX_INITIALIZER_UNLOCKED 0\n#define portENTER_CRITICAL(p) ((void)(p))\n#define portEXIT_CRITICAL(p) ((void)(p))\n#define pdTRUE 1\n#define pdPASS 1\n#define portMAX_DELAY 0xffffffffu\n#define pdMS_TO_TICKS(n) (n)\n`);
		writeFileSync(join(dir,'freertos/task.h'),`#pragma once\nint xTaskCreate(void (*fn)(void*),const char *,unsigned,void*,unsigned,TaskHandle_t*);\nvoid xTaskNotifyGive(TaskHandle_t);\nvoid vTaskDelay(unsigned);\nvoid taskYIELD(void);\nvoid ulTaskNotifyTake(int,unsigned);\n`);
		writeFileSync(join(dir,'esp_timer.h'),'#pragma once\n#include <stdint.h>\nint64_t esp_timer_get_time(void);\n');
		writeFileSync(join(dir,'uvm_audio_config.h'),'#define UVM_AUDIO_SELECTED_DRIVER uvm_audio_es8311_driver\nstatic const uvm_audio_config uvm_audio_board={.port=0,.mclk=4,.bclk=5,.ws=7,.data_out=8,.data_in=6,.control_port=0,.sda=16,.scl=15,.address=24,.control_hz=400000,.amplifier_pin=1,.amplifier_active_low=true};\n');
		writeFileSync(join(dir,'test.c'),String.raw`
#include <assert.h>
#include <stdlib.h>
#include <string.h>
#include "uvm_audio.c"
void uvm_owner_notify(void) {}
struct uvm_audio_device { int live; };
static unsigned opens,closes,writes,reads,drained;
static bool drain_test,cancel_drain,no_speaker;
static bool close_fail,open_fail,timeout_io,partial_io,odd_io;
static int64_t clock_us;
static uint8_t written[4096];
int64_t esp_timer_get_time(void){return clock_us;}
const char *esp_err_to_name(int e){(void)e;return "mock error";}
int xTaskCreate(void (*fn)(void*),const char *n,unsigned size,void *p,unsigned priority,TaskHandle_t *h){(void)fn;(void)n;(void)p;(void)priority;assert(size<=6144);*h=(void*)1;return pdPASS;}
void xTaskNotifyGive(TaskHandle_t h){(void)h;}
void vTaskDelay(unsigned ms){clock_us+=(int64_t)ms*1000;}
void taskYIELD(void){}
void ulTaskNotifyTake(int b,unsigned t){(void)b;(void)t;}
static esp_err_t mock_open(const uvm_audio_config *c,uint32_t rate,uint32_t channels,uint32_t volume,uvm_audio_device **d){
 assert(c->data_out==8&&c->data_in==6&&c->amplifier_active_low);assert(rate==16000&&channels==1&&volume==40);opens++;
 if(open_fail)return ESP_FAIL;*d=calloc(1,sizeof(**d));(*d)->live=1;return ESP_OK;
}
static esp_err_t mock_close(uvm_audio_device **d){if(close_fail)return ESP_FAIL;if(*d){assert((*d)->live);free(*d);*d=NULL;closes++;}return ESP_OK;}
static esp_err_t mock_volume(uvm_audio_device *d,uint32_t v){assert(d->live&&v<=100);return ESP_OK;}
static uint32_t gain_db=99;
static esp_err_t mock_gain(uvm_audio_device *d,uint32_t db){assert(d->live&&db<=24);gain_db=db;return ESP_OK;}
static esp_err_t mock_read(uvm_audio_device *d,void *bytes,size_t count,size_t *actual,uint32_t wait){
 assert(d->live&&count<=4096&&wait<=20);reads++;clock_us+=(int64_t)wait*1000;
 *actual=timeout_io?0:odd_io?1:partial_io?2:count;memset(bytes,0x42,*actual);return timeout_io||partial_io?ESP_ERR_TIMEOUT:ESP_OK;
}
static esp_err_t mock_write(uvm_audio_device *d,const void *bytes,size_t count,size_t *actual,uint32_t wait){
 assert(d->live&&count<=4096&&wait<=20);writes++;if(drain_test){for(size_t n=0;n<count;n++)assert(((const uint8_t*)bytes)[n]==0);drained+=count;}if(cancel_drain){cancel_drain=false;for(int n=0;n<AUDIO_JOBS;n++)if(jobs[n]&&jobs[n]->operation==AUDIO_DRAIN)jobs[n]->abort_io=true;}clock_us+=(int64_t)wait*1000;*actual=timeout_io?0:count;memcpy(written,bytes,*actual);return timeout_io?ESP_ERR_TIMEOUT:ESP_OK;
}
static unsigned reserves;
static esp_err_t mock_reserve(const uvm_audio_config *c){assert(c->data_out==8&&c->data_in==6&&c->port==0);reserves++;return ESP_FAIL;}
static esp_err_t mock_capacity(uvm_audio_device*d,size_t*bytes){assert(d->live);if(no_speaker)return ESP_ERR_NOT_SUPPORTED;*bytes=8192;return ESP_OK;}
const uvm_audio_driver *uvm_audio_es8311_driver(void){static const uvm_audio_driver drv={mock_open,mock_read,mock_write,mock_volume,mock_close,mock_capacity,mock_gain,mock_reserve};return &drv;}
static uvm_native_argument num(double n){uvm_native_argument a={.tag=UVM_NATIVE_NUMBER,.value.number=n};return a;}
static uvm_native_argument cap(uint64_t id,uint64_t gen){uvm_native_argument a={.tag=UVM_NATIVE_HANDLE,.value.handle={.id=id,.generation=gen,.kind=18}};return a;}
static int result_kind(uint64_t wanted,uint8_t *bytes,uint32_t *size,double *number){uint64_t token=0;int kind=0;assert(uvm_audio_next(&token,&kind,number,bytes,4096,size)==1&&token==wanted);return kind;}
static void ack(uint64_t token){uvm_audio_acknowledge(token);worker_step();}
int main(void){
 uint8_t bytes[4096];uint32_t size;double value;
 uvm_native_argument args[3]={num(16000),num(1),num(40)};
 // Startup reserves the board's I2S resources once; a failed reservation is not fatal.
 assert(uvm_audio_prepare()==0&&reserves==1&&opens==0);
 assert(uvm_audio_submit(1,(uint8_t*)"silicts.audio.open",args,3)==0);args[0]=num(48000);worker_step();
 assert(result_kind(1,bytes,&size,&value)==4&&size==17&&bytes[0]==18&&opens==1);uint64_t id=handle,gen=generation;ack(1);
 args[0]=cap(id,gen);args[1]=(uvm_native_argument){.tag=UVM_NATIVE_BUFFER,.length=4,.value.bytes=(uint8_t*)"abcd"};args[2]=num(100);
 assert(uvm_audio_submit(2,(uint8_t*)"silicts.audio.write",args,3)==0);args[1].value.bytes=(uint8_t*)"xxxx";worker_step();
 assert(result_kind(2,bytes,&size,&value)==1&&value==4&&!memcmp(written,"abcd",4));ack(2);
 args[1]=num(4096);args[2]=num(20);partial_io=true;assert(!uvm_audio_submit(3,(uint8_t*)"silicts.audio.read",args,3));worker_step();
 assert(result_kind(3,bytes,&size,&value)==3&&size==2&&bytes[0]==0x42);ack(3);partial_io=false;
 timeout_io=true;args[2]=num(0);assert(!uvm_audio_submit(4,(uint8_t*)"silicts.audio.read",args,3));worker_step();
 assert(result_kind(4,bytes,&size,&value)==5&&!memcmp(bytes,"ETIMEDOUT",9));ack(4);timeout_io=false;
 args[1]=num(4095);assert(!uvm_audio_submit(5,(uint8_t*)"silicts.audio.read",args,3));unsigned before=reads;worker_step();
 assert(result_kind(5,bytes,&size,&value)==5&&!memcmp(bytes,"EINVAL",6)&&reads==before);ack(5);
 args[1]=num(4096);args[2]=num(60000);assert(!uvm_audio_submit(6,(uint8_t*)"silicts.audio.read",args,3));
 assert(!uvm_audio_submit(7,(uint8_t*)"silicts.audio.close",args,1));worker_step();assert(result_kind(6,bytes,&size,&value)==5&&!memcmp(bytes,"ECANCELED",9)&&reads==before);
 ack(6);assert(result_kind(7,bytes,&size,&value)==0&&closes==1&&!device);ack(7);
 assert(!uvm_audio_submit(8,(uint8_t*)"silicts.audio.read",args,3));worker_step();assert(result_kind(8,bytes,&size,&value)==5&&!memcmp(bytes,"EBADF",5));ack(8);
 args[0]=num(16000);args[1]=num(1);args[2]=num(40);assert(!uvm_audio_submit(9,(uint8_t*)"silicts.audio.open",args,3));worker_step();uvm_audio_cancel(9);worker_step();assert(closes==2&&!device);
 for(unsigned n=10;n<18;n++)assert(!uvm_audio_submit(n,(uint8_t*)"silicts.audio.open",args,3));
 assert(uvm_audio_submit(18,(uint8_t*)"silicts.audio.open",args,3)==-1);
 for(unsigned n=10;n<18;n++)uvm_audio_cancel(n);worker_step();assert(opens==2);
 assert(!uvm_audio_submit(19,(uint8_t*)"silicts.audio.open",args,3));worker_step();assert(result_kind(19,bytes,&size,&value)==4);ack(19);
 args[0]=cap(handle,generation);args[1]=num(18);assert(!uvm_audio_submit(180,(uint8_t*)"silicts.audio.gain",args,2));worker_step();
 assert(result_kind(180,bytes,&size,&value)==0&&gain_db==18);ack(180);
 args[1]=num(25);assert(!uvm_audio_submit(181,(uint8_t*)"silicts.audio.gain",args,2));worker_step();
 assert(result_kind(181,bytes,&size,&value)==5&&!memcmp(bytes,"EINVAL",6)&&gain_db==18);ack(181);
 args[1]=num(1.5);assert(!uvm_audio_submit(182,(uint8_t*)"silicts.audio.gain",args,2));worker_step();
 assert(result_kind(182,bytes,&size,&value)==5&&!memcmp(bytes,"EINVAL",6));ack(182);
 assert(uvm_audio_submit(183,(uint8_t*)"silicts.audio.gain",args,1)==-1);
 args[0]=cap(handle,generation);args[1]=num(1000);drain_test=true;
 assert(!uvm_audio_submit(190,(uint8_t*)"silicts.audio.drain",args,2));worker_step();
 assert(result_kind(190,bytes,&size,&value)==0&&drained==8192);ack(190);
 args[1]=num(10);assert(!uvm_audio_submit(191,(uint8_t*)"silicts.audio.drain",args,2));worker_step();
 assert(result_kind(191,bytes,&size,&value)==5&&!memcmp(bytes,"ETIMEDOUT",9));ack(191);
 args[1]=num(1000);cancel_drain=true;assert(!uvm_audio_submit(192,(uint8_t*)"silicts.audio.drain",args,2));worker_step();
 assert(result_kind(192,bytes,&size,&value)==5&&!memcmp(bytes,"ECANCELED",9));ack(192);
 no_speaker=true;assert(!uvm_audio_submit(193,(uint8_t*)"silicts.audio.drain",args,2));worker_step();
 assert(result_kind(193,bytes,&size,&value)==5&&!memcmp(bytes,"ENOTSUP",7));ack(193);no_speaker=false;
 args[1]=num(0);assert(!uvm_audio_submit(194,(uint8_t*)"silicts.audio.drain",args,2));worker_step();
 assert(result_kind(194,bytes,&size,&value)==5&&!memcmp(bytes,"EINVAL",6));ack(194);
 args[1]=num(1000);assert(!uvm_audio_submit(195,(uint8_t*)"silicts.audio.drain",args,2));
 assert(!uvm_audio_submit(196,(uint8_t*)"silicts.audio.close",args,1));before=writes;worker_step();
 assert(result_kind(195,bytes,&size,&value)==5&&!memcmp(bytes,"ECANCELED",9)&&writes==before);ack(195);
 assert(result_kind(196,bytes,&size,&value)==0&&!device);ack(196);drain_test=false;
 args[0]=num(16000);args[1]=num(1);args[2]=num(40);assert(!uvm_audio_submit(197,(uint8_t*)"silicts.audio.open",args,3));worker_step();assert(result_kind(197,bytes,&size,&value)==4);ack(197);
 close_fail=true;stopping=true;worker_step();assert(!uvm_audio_ready()&&device&&cleanup_failed);
 close_fail=false;worker_step();assert(uvm_audio_ready()&&!device&&generation!=gen);
 args[0]=cap(id,gen);args[1]=num(2);args[2]=num(1);assert(!uvm_audio_submit(20,(uint8_t*)"silicts.audio.read",args,3));worker_step();assert(result_kind(20,bytes,&size,&value)==5);ack(20);
 assert(uvm_audio_submit(21,(uint8_t*)"silicts.audio.noSuchOperation",args,3)==-1);
 audio_job unsupported={0};fail_driver(&unsupported,ESP_ERR_NOT_SUPPORTED,"unsupported endpoint");assert(unsupported.kind==5&&!strncmp(unsupported.error,"ENOTSUP:",8));
 return 0;
}
`);
		const exe=join(dir,process.platform==='win32'?'audio.exe':'audio');
		const build=spawnSync(clang,['-std=c11','-Wall','-Wextra','-Werror','-I',dir,'-I',join(root,'platforms/esp32s3/main'),join(dir,'test.c'),'-o',exe],{encoding:'utf8',windowsHide:true,timeout:30000});
		assert.equal(build.error,undefined);assert.equal(build.status,0,build.stdout+build.stderr);
		const run=spawnSync(exe,[],{encoding:'utf8',windowsHide:true,timeout:5000});assert.equal(run.error,undefined);assert.equal(run.status,0,run.stdout+run.stderr);
	}finally{assert.equal(dirname(dir),out);rmSync(dir,{recursive:true,force:true});}
});
