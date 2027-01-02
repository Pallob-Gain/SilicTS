// SilicTS native compressed audio framing, ownership and control tests. No license selected.
import { toolchainPaths } from '../tools/toolchain-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';
import { prepareAudioDecoders } from '../tools/firmware-audio-decoders.mjs';
const root=resolve('.');
const archive=join(toolchainPaths().vendorRoot, 'audio-decoders/esp_audio_codec-2.6.2.zip');
const codec=existsSync(archive)?(await prepareAudioDecoders()).directory:join(toolchainPaths().vendorRoot, 'audio-decoders/esp_audio_codec-2.6.2-97ef6143d23a');
let clang,missing;try{clang=findClang();}catch(error){missing=error.message;}
test('compressed audio native framing, fragmented feed, downmix, pause, EOF and reset',{skip:process.platform!=='win32'?'Windows worker harness':missing??(!existsSync(codec)?'Pinned decoder headers not installed':false)},()=>{
	const out=join(root,'out');mkdirSync(out,{recursive:true});const dir=mkdtempSync(join(out,'audio-decode-native-'));
	try{
		mkdirSync(join(dir,'freertos'));
		writeFileSync(join(dir,'esp_err.h'),`#pragma once\ntypedef int esp_err_t;\n#define ESP_OK 0\n#define ESP_FAIL -1\n#define ESP_ERR_NO_MEM 1\n#define ESP_ERR_TIMEOUT 2\n#define ESP_ERR_INVALID_ARG 3\n#define ESP_ERR_NOT_SUPPORTED 4\n#define ESP_ERR_INVALID_STATE 5\n#define ESP_ERR_INVALID_SIZE 6\nconst char *esp_err_to_name(int);\n`);
		writeFileSync(join(dir,'freertos/FreeRTOS.h'),`#pragma once\n#include <windows.h>\n#include <stdint.h>\ntypedef SRWLOCK portMUX_TYPE;\ntypedef struct mock_task *TaskHandle_t;\n#define portMUX_INITIALIZER_UNLOCKED SRWLOCK_INIT\n#define portENTER_CRITICAL(p) AcquireSRWLockExclusive(p)\n#define portEXIT_CRITICAL(p) ReleaseSRWLockExclusive(p)\n#define pdTRUE 1\n#define pdPASS 1\n#define portMAX_DELAY INFINITE\n#define pdMS_TO_TICKS(n) (n)\n`);
		writeFileSync(join(dir,'freertos/task.h'),`#pragma once\nint xTaskCreate(void (*fn)(void*),const char *,unsigned,void*,unsigned,TaskHandle_t*);\nvoid xTaskNotifyGive(TaskHandle_t);\nvoid vTaskDelay(unsigned);\nvoid taskYIELD(void);\nvoid ulTaskNotifyTake(int,unsigned);\nunsigned uxTaskGetStackHighWaterMark(void *);\n`);
		writeFileSync(join(dir,'esp_timer.h'),'#pragma once\n#include <stdint.h>\nint64_t esp_timer_get_time(void);\n');
		writeFileSync(join(dir,'esp_heap_caps.h'),'#pragma once\n#include <stdlib.h>\n#define MALLOC_CAP_SPIRAM 1\n#define MALLOC_CAP_INTERNAL 2\n#define MALLOC_CAP_8BIT 4\nstatic inline void *heap_caps_malloc(size_t n,unsigned caps){(void)caps;return malloc(n);}\nstatic inline void *heap_caps_calloc(size_t n,size_t s,unsigned caps){(void)caps;return calloc(n,s);}\n');
		writeFileSync(join(dir,'test.c'),String.raw`
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "uvm_audio_decode.c"
_Static_assert(sizeof(uvm_audio_status)==180,"fixed status descriptor size");
_Static_assert(offsetof(uvm_audio_status,error)==84,"fixed error offset");
struct mock_task { HANDLE thread,event;void (*fn)(void *);void *arg; };
static _Thread_local struct mock_task *self;
static LONG created,opens,closes,writes,worker_delays;
static bool close_fail;
static DWORD WINAPI run_task(void *arg){self=arg;self->fn(self->arg);return 0;}
int xTaskCreate(void (*fn)(void*),const char *name,unsigned stack,void *arg,unsigned priority,TaskHandle_t *handle){
 (void)name;assert(stack==8192&&priority==5);struct mock_task*t=calloc(1,sizeof(*t));t->fn=fn;t->arg=arg;t->event=CreateEvent(NULL,FALSE,FALSE,NULL);*handle=t;t->thread=CreateThread(NULL,0,run_task,t,0,NULL);assert(t->thread);InterlockedIncrement(&created);return pdPASS;
}
void xTaskNotifyGive(TaskHandle_t t){SetEvent(t->event);}
void ulTaskNotifyTake(int clear,unsigned timeout){(void)clear;assert(self);WaitForSingleObject(self->event,timeout);}
void vTaskDelay(unsigned ms){if(self)InterlockedIncrement(&worker_delays);Sleep(ms);}
void taskYIELD(void){Sleep(0);}
unsigned uxTaskGetStackHighWaterMark(void*p){(void)p;return DECODE_STACK_BYTES-288;}
int64_t esp_timer_get_time(void){return (int64_t)GetTickCount64()*1000;}
const char *esp_err_to_name(int e){(void)e;return "mock error";}
struct uvm_audio_device { unsigned rate; };
static esp_err_t driver_open(const uvm_audio_config*c,uint32_t rate,uint32_t channels,uint32_t volume,uvm_audio_device**d){
 assert(c->data_in==-1&&c->data_out==8&&channels==1&&volume<=100);assert(rate==44100||rate==48000);*d=calloc(1,sizeof(**d));(*d)->rate=rate;InterlockedIncrement(&opens);return ESP_OK;
}
static esp_err_t driver_close(uvm_audio_device**d){if(close_fail)return ESP_FAIL;if(*d){free(*d);*d=NULL;InterlockedIncrement(&closes);}return ESP_OK;}
static esp_err_t driver_volume(uvm_audio_device*d,uint32_t volume){assert(d&&volume<=100);return ESP_OK;}
static esp_err_t driver_write(uvm_audio_device*d,const void*bytes,size_t n,size_t*actual,uint32_t timeout){
 assert(d&&n<=4096&&!(n&1)&&timeout==20);const int16_t*p=bytes;
 if(d->rate==44100)for(size_t i=0;i<n/2;i++)assert(p[i]==0); /* Opposite stereo waves average safely to zero. */
 *actual=n;InterlockedIncrement(&writes);Sleep(1);return ESP_OK;
}
static esp_err_t driver_capacity(uvm_audio_device*d,size_t*n){assert(d);*n=8192;return ESP_OK;}
static const uvm_audio_driver drv={.open=driver_open,.write=driver_write,.volume=driver_volume,.close=driver_close,.playback_capacity=driver_capacity};
esp_audio_err_t esp_mp3_dec_open(void*c,uint32_t n,void**d){assert(!c&&!n);*d=malloc(1);return ESP_AUDIO_ERR_OK;}
esp_audio_err_t esp_aac_dec_open(void*c,uint32_t n,void**d){esp_aac_dec_cfg_t*cfg=c;assert(n==sizeof(*cfg)&&!cfg->aac_plus_enable&&!cfg->no_adts_header);*d=malloc(1);return ESP_AUDIO_ERR_OK;}
esp_audio_err_t esp_mp3_dec_close(void*d){free(d);return ESP_AUDIO_ERR_OK;}
esp_audio_err_t esp_aac_dec_close(void*d){free(d);return ESP_AUDIO_ERR_OK;}
esp_audio_err_t esp_mp3_dec_decode(void*d,esp_audio_dec_in_raw_t*in,esp_audio_dec_out_frame_t*out,esp_audio_dec_info_t*info){
 assert(d&&in->len==417&&in->buffer[0]==255&&out->len>=4608);in->consumed=in->len;out->decoded_size=4608;*info=(esp_audio_dec_info_t){.sample_rate=44100,.channel=2,.bits_per_sample=16};
 int16_t*p=(int16_t*)out->buffer;for(unsigned n=0;n<1152;n++){p[n*2]=32767;p[n*2+1]=-32767;}return ESP_AUDIO_ERR_OK;
}
esp_audio_err_t esp_aac_dec_decode(void*d,esp_audio_dec_in_raw_t*in,esp_audio_dec_out_frame_t*out,esp_audio_dec_info_t*info){
 assert(d&&in->len==12&&out->len>=2048);in->consumed=in->len;out->decoded_size=2048;*info=(esp_audio_dec_info_t){.sample_rate=48000,.channel=1,.bits_per_sample=16};
 int16_t*p=(int16_t*)out->buffer;for(unsigned n=0;n<1024;n++)p[n]=16384;return ESP_AUDIO_ERR_OK;
}
static uvm_audio_config config={.data_in=6,.data_out=8};
static bool yes(void*p){(void)p;return true;}
int main(void){
 size_t n=0;uint8_t mp3[417]={255,251,144,0};
 for(size_t k=0;k<4;k++)assert(uvm_audio_frame_header(1,mp3,k,&n)==0);
 assert(uvm_audio_frame_header(1,mp3,4,&n)==1&&n==417);
 uint8_t id3[10]={'I','D','3',4,0,0,0,0,0,17};assert(uvm_audio_frame_header(1,id3,10,&n)==2&&n==27);id3[6]=0x80;assert(uvm_audio_frame_header(1,id3,10,&n)==-1);
 uint8_t aac[12]={255,241,76,64,1,159,252};assert(uvm_audio_frame_header(2,aac,7,&n)==1&&n==12);
 aac[2]|=0x80;assert(uvm_audio_frame_header(2,aac,7,&n)==-1);aac[2]=76;
 uvm_audio_decoder*s=NULL;assert(uvm_audio_decode_prepare()==ESP_OK&&created==1);
 assert(uvm_audio_decode_open(1,&drv,&config,30,&s)==ESP_OK&&s&&created==1);
 assert(uvm_audio_decode_pause(s,true,NULL,NULL)==ESP_OK);
 uint8_t data[417*80];for(unsigned i=0;i<80;i++)memcpy(data+i*417,mp3,417);
 /* Fragment headers and frames across unrelated source packet boundaries. */
 for(size_t i=0;i<sizeof(data);){size_t take=137;if(take>sizeof(data)-i)take=sizeof(data)-i;assert(uvm_audio_decode_write(s,data+i,take,&n,1000,NULL,NULL)==ESP_OK&&n==take);i+=take;}
 assert(writes==0);uvm_audio_status info;assert(uvm_audio_decode_snapshot(s,&info)==ESP_OK&&info.state==2);
 assert(uvm_audio_decode_volume(s,20,NULL,NULL)==ESP_OK);
 assert(uvm_audio_decode_pause(s,false,NULL,NULL)==ESP_OK);
 assert(uvm_audio_decode_finish(s,5000,NULL,NULL)==ESP_OK);
 assert(s->decoded==1152*80&&s->submitted==s->decoded&&s->channels==2&&s->sample_rate==44100&&s->ended&&opens==1);
 assert(uvm_audio_decode_snapshot(s,&info)==ESP_OK);for(int i=0;i<8;i++)assert(info.levels[i]==0);
 assert(uvm_audio_decode_close(&s)==ESP_OK&&!s&&closes==1);
 /* AAC-LC is separately selected; a short file starts at EOF belowprebuffer. */
 assert(uvm_audio_decode_open(2,&drv,&config,25,&s)==ESP_OK&&created==1);
 assert(uvm_audio_decode_write(s,aac,sizeof(aac),&n,1,NULL,NULL)==ESP_OK&&n==12);
 assert(uvm_audio_decode_finish(s,5000,NULL,NULL)==ESP_OK&&s->decoded==1024);
 assert(uvm_audio_decode_snapshot(s,&info)==ESP_OK);for(int i=0;i<8;i++)assert(info.levels[i]==50);
 close_fail=true;assert(uvm_audio_decode_close(&s)==ESP_FAIL&&s);close_fail=false;assert(uvm_audio_decode_close(&s)==ESP_OK&&!s);
 /* Full paused ring applies backpressure. Cancellation/close need no producer. */
 assert(uvm_audio_decode_open(1,&drv,&config,30,&s)==ESP_OK);assert(uvm_audio_decode_pause(s,true,NULL,NULL)==ESP_OK);
 uint8_t zeros[4096]={0};for(unsigned i=0;i<16;i++)assert(uvm_audio_decode_write(s,zeros,4096,&n,1,NULL,NULL)==ESP_OK&&n==4096);
 assert(uvm_audio_decode_write(s,zeros,4096,&n,0,NULL,NULL)==ESP_ERR_TIMEOUT&&n==0);
 assert(uvm_audio_decode_write(s,zeros,4096,&n,1000,yes,NULL)==ESP_ERR_INVALID_STATE&&n==0);
 assert(uvm_audio_decode_close(&s)==ESP_OK&&!s&&created==1);
 /* An incomplete packet is starvation too, even with bytes in the ring. */
 assert(uvm_audio_decode_open(1,&drv,&config,30,&s)==ESP_OK);
 for(size_t offset=0;offset<417*40+4;){size_t chunk=417*40+4-offset;if(chunk>4096)chunk=4096;assert(uvm_audio_decode_write(s,data+offset,chunk,&n,1000,NULL,NULL)==ESP_OK&&n==chunk);offset+=chunk;}
 unsigned starvation=0;size_t pending=0;int64_t deadline=esp_timer_get_time()+2000000;
 while(!starvation&&esp_timer_get_time()<deadline){Sleep(1);portENTER_CRITICAL(&s->mux);starvation=s->underruns;pending=s->used;portEXIT_CRITICAL(&s->mux);}
 assert(starvation==1&&pending==4);Sleep(30);portENTER_CRITICAL(&s->mux);starvation=s->underruns;portEXIT_CRITICAL(&s->mux);assert(starvation==1);
 assert(uvm_audio_decode_close(&s)==ESP_OK&&!s);
 /* EOF with partial frame is a terminal error, not endlesswaiting. */
 assert(uvm_audio_decode_open(1,&drv,&config,30,&s)==ESP_OK);assert(uvm_audio_decode_write(s,mp3,4,&n,1,NULL,NULL)==ESP_OK);
 assert(uvm_audio_decode_finish(s,1000,NULL,NULL)==ESP_FAIL);assert(uvm_audio_decode_snapshot(s,&info)==ESP_OK&&info.state==4&&strstr(info.error,"Truncated compressed"));assert(uvm_audio_decode_close(&s)==ESP_OK&&!s);
 /* Malformed input is bounded and yields every 256 skipped bytes, so the
  * decoder cannot starve lower-priority work while searching the 64 KiB limit. */
 LONG delays_before=InterlockedCompareExchange(&worker_delays,0,0);
 assert(uvm_audio_decode_open(1,&drv,&config,30,&s)==ESP_OK);
 for(unsigned i=0;i<17;i++)assert(uvm_audio_decode_write(s,zeros,sizeof(zeros),&n,2000,NULL,NULL)==ESP_OK&&n==sizeof(zeros));
 assert(uvm_audio_decode_finish(s,5000,NULL,NULL)==ESP_FAIL);
 assert(uvm_audio_decode_snapshot(s,&info)==ESP_OK&&strstr(info.error,"sync search exceeded"));
 assert(InterlockedCompareExchange(&worker_delays,0,0)-delays_before>=256);
 assert(uvm_audio_decode_close(&s)==ESP_OK&&!s);
 return 0;
}
`);
		const exe=join(dir,'audio-decode.exe');
		const build=spawnSync(clang,['-std=c11','-Wall','-Wextra','-Werror','-DUVM_AUDIO_MP3=1','-DUVM_AUDIO_AAC=1','-I',dir,'-I',join(root,'platforms/esp-idf/main'),'-I',join(root,'platforms/esp-idf/hal/i2s'),...['include','include/decoder','include/decoder/impl'].flatMap(p=>['-I',join(codec,p)]),join(dir,'test.c'),'-o',exe],{encoding:'utf8',windowsHide:true,timeout:30000});
		assert.equal(build.error,undefined);assert.equal(build.status,0,build.stdout+build.stderr);
		const run=spawnSync(exe,[],{encoding:'utf8',windowsHide:true,timeout:15000});assert.equal(run.error,undefined);assert.equal(run.status,0,run.stdout+run.stderr);
	}finally{assert.equal(dirname(dir),out);rmSync(dir,{recursive:true,force:true});}
});

test('compressed producer backpressure preserves byte order while info, pause and close remain responsive',{skip:missing&&process.env.UVM_REQUIRE_LLVM!=='1'?missing:false},()=>{
	assert.ok(!missing,missing);const out=join(root,'out');mkdirSync(out,{recursive:true});const dir=mkdtempSync(join(out,'audio-decode-queue-'));
	try{
		mkdirSync(join(dir,'freertos'));
		writeFileSync(join(dir,'esp_err.h'),`#pragma once\ntypedef int esp_err_t;\n#define ESP_OK 0\n#define ESP_FAIL -1\n#define ESP_ERR_NO_MEM 1\n#define ESP_ERR_TIMEOUT 2\n#define ESP_ERR_INVALID_ARG 3\n#define ESP_ERR_NOT_SUPPORTED 4\n#define ESP_ERR_INVALID_STATE 5\nconst char *esp_err_to_name(int);\n`);
		writeFileSync(join(dir,'freertos/FreeRTOS.h'),`#pragma once\n#include <stdint.h>\ntypedef int portMUX_TYPE;\ntypedef void *TaskHandle_t;\n#define portMUX_INITIALIZER_UNLOCKED 0\n#define portENTER_CRITICAL(p) ((void)(p))\n#define portEXIT_CRITICAL(p) ((void)(p))\n#define pdTRUE 1\n#define pdPASS 1\n#define portMAX_DELAY 0xffffffffu\n#define pdMS_TO_TICKS(n) (n)\n`);
		writeFileSync(join(dir,'freertos/task.h'),`#pragma once\nint xTaskCreate(void (*fn)(void*),const char *,unsigned,void*,unsigned,TaskHandle_t*);\nvoid xTaskNotifyGive(TaskHandle_t);\nvoid vTaskDelay(unsigned);\nvoid taskYIELD(void);\nvoid ulTaskNotifyTake(int,unsigned);\n`);
		writeFileSync(join(dir,'esp_timer.h'),'#pragma once\n#include <stdint.h>\nint64_t esp_timer_get_time(void);\n');
		writeFileSync(join(dir,'uvm_audio_config.h'),'const uvm_audio_driver *uvm_audio_es8311_driver(void);\n#define UVM_AUDIO_SELECTED_DRIVER uvm_audio_es8311_driver\nstatic const uvm_audio_config uvm_audio_board={.data_out=8};\n');
		writeFileSync(join(dir,'test.c'),String.raw`
#include <assert.h>
#include <stdlib.h>
#include <string.h>
#include "uvm_audio.c"
void uvm_owner_notify(void) {}
struct uvm_audio_decoder{bool paused;};
static int64_t now;static unsigned room,consumed,finished,closed;static uint8_t result[64];
int64_t esp_timer_get_time(void){return now;}
const char *esp_err_to_name(int e){(void)e;return "mock";}
int xTaskCreate(void(*fn)(void*),const char*n,unsigned stack,void*p,unsigned priority,TaskHandle_t*h){(void)fn;(void)n;(void)p;(void)priority;assert(stack==6144);*h=(void*)1;return pdPASS;}
void xTaskNotifyGive(TaskHandle_t t){(void)t;}void vTaskDelay(unsigned ms){now+=ms*1000;}void taskYIELD(void){}void ulTaskNotifyTake(int c,unsigned t){(void)c;(void)t;}
const uvm_audio_driver *uvm_audio_es8311_driver(void){static uvm_audio_driver drv;return &drv;}
esp_err_t uvm_audio_decode_prepare(void){return ESP_OK;}
esp_err_t uvm_audio_decode_open(unsigned format,const uvm_audio_driver*d,const uvm_audio_config*c,unsigned volume,uvm_audio_decoder**s){assert(format==1&&d&&c&&volume==25);*s=calloc(1,sizeof(**s));return ESP_OK;}
esp_err_t uvm_audio_decode_close(uvm_audio_decoder**s){if(*s){closed++;free(*s);*s=NULL;}return ESP_OK;}
esp_err_t uvm_audio_decode_write(uvm_audio_decoder*s,const uint8_t*bytes,size_t n,size_t*actual,uint32_t timeout,uvm_audio_cancel_fn cancel,void*context){
 assert(s&&!timeout&&!cancel(context));*actual=n<room?n:room;memcpy(result+consumed,bytes,*actual);consumed+=*actual;room-=*actual;return *actual?ESP_OK:ESP_ERR_TIMEOUT;
}
esp_err_t uvm_audio_decode_finish(uvm_audio_decoder*s,uint32_t timeout,uvm_audio_cancel_fn cancel,void*context){assert(s&&!timeout&&!cancel(context));finished++;return ESP_ERR_TIMEOUT;}
esp_err_t uvm_audio_decode_snapshot(uvm_audio_decoder*s,uvm_audio_status*out){assert(s);*out=(uvm_audio_status){.abi=1,.state=0,.buffered_bytes=4};return ESP_OK;}
esp_err_t uvm_audio_decode_pause(uvm_audio_decoder*s,bool pause,uvm_audio_cancel_fn cancel,void*context){assert(s&&!cancel(context));s->paused=pause;return ESP_OK;}
esp_err_t uvm_audio_decode_volume(uvm_audio_decoder*s,unsigned volume,uvm_audio_cancel_fn cancel,void*context){assert(s&&volume<=100&&!cancel(context));return ESP_OK;}
static uvm_native_argument num(double n){uvm_native_argument a={.tag=UVM_NATIVE_NUMBER,.value.number=n};return a;}
static uvm_native_argument cap(void){uvm_native_argument a={.tag=UVM_NATIVE_HANDLE,.value.handle={.id=handle,.generation=generation,.kind=18}};return a;}
static uvm_native_argument bytes(const char*p){uvm_native_argument a={.tag=UVM_NATIVE_BUFFER,.length=4,.value.bytes=(const uint8_t*)p};return a;}
static int take(uint64_t expected,double*value){uint8_t b[4096];uint32_t n;uint64_t t;int k;assert(uvm_audio_next(&t,&k,value,b,sizeof(b),&n)==1&&t==expected);return k;}
static void step(void){now+=2000;worker_step();}
int main(void){
 double value;uvm_native_argument a[3]={num(25)};assert(!uvm_audio_submit(1,AUDIO_MP3_OPEN,a,1));step();assert(take(1,&value)==4);uvm_audio_acknowledge(1);step();
 a[0]=cap();assert(!uvm_audio_submit(9,AUDIO_ENCODED_INFO,a,1));step();assert(take(9,&value)==6);uvm_audio_acknowledge(9);step();
 /* Output gain belongs to PCM devices; a decoder handle is refused. */
 a[0]=cap();a[1]=num(6);assert(!uvm_audio_submit(10,AUDIO_GAIN,a,2));step();assert(take(10,&value)==5);uvm_audio_acknowledge(10);step();
 a[0]=cap();a[1]=bytes("ABCD");a[2]=num(1000);room=2;assert(!uvm_audio_submit(2,AUDIO_ENCODED_WRITE,a,3));step();assert(consumed==2&&!uvm_audio_completion_size());
 a[1]=bytes("EFGH");assert(!uvm_audio_submit(3,AUDIO_ENCODED_WRITE,a,3));
 a[1]=num(1000);assert(!uvm_audio_submit(4,AUDIO_ENCODED_FINISH,a,2));
 assert(!uvm_audio_submit(5,AUDIO_ENCODED_INFO,a,1));
 /* The old write retries once; its deferred turn lets info through. Later
  * writes/finish stay ordered behind it, so byte packets cannot interleave. */
 step();worker_step();assert(take(5,&value)==6&&consumed==2&&finished==0);uvm_audio_acknowledge(5);
 a[1]=(uvm_native_argument){.tag=UVM_NATIVE_BOOLEAN,.value.boolean=1};assert(!uvm_audio_submit(6,AUDIO_ENCODED_PAUSE,a,2));step();worker_step();assert(take(6,&value)==0&&decoder->paused);uvm_audio_acknowledge(6);
 room=6;step();assert(take(2,&value)==1&&value==4);uvm_audio_acknowledge(2);step();assert(take(3,&value)==1&&value==4&&!memcmp(result,"ABCDEFGH",8));uvm_audio_acknowledge(3);step();assert(finished>0&&!uvm_audio_completion_size());
 assert(!uvm_audio_submit(7,AUDIO_CLOSE,a,1));step();assert(take(4,&value)==5);uvm_audio_acknowledge(4);step();assert(take(7,&value)==0&&closed==1&&!decoder);uvm_audio_acknowledge(7);step();
 return 0;
}
`);
		const exe=join(dir,process.platform==='win32'?'queue.exe':'queue');
		const build=spawnSync(clang,['-std=c11','-Wall','-Wextra','-Werror','-DUVM_AUDIO_DECODE=1','-DUVM_AUDIO_MP3=1','-DUVM_AUDIO_AAC=1','-I',dir,'-I',join(root,'platforms/esp-idf/main'),'-I',join(root,'platforms/esp-idf/hal/i2s'),join(dir,'test.c'),'-o',exe],{encoding:'utf8',windowsHide:true,timeout:30000});
		assert.equal(build.error,undefined);assert.equal(build.status,0,build.stdout+build.stderr);
		const run=spawnSync(exe,[],{encoding:'utf8',windowsHide:true,timeout:5000});assert.equal(run.error,undefined);assert.equal(run.status,0,run.stdout+run.stderr);
	}finally{assert.equal(dirname(dir),out);rmSync(dir,{recursive:true,force:true});}
});
