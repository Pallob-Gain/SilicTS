// SilicTS native audio ownership, deadlines and cancellation tests. No license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';
const root=resolve('.');let clang,missing;try{clang=findClang();}catch(error){missing=error.message;}
for(const streaming of [0,1])test(streaming?'native PCM streaming preserves order, backpressure, controls, deadlines and cancellation':'native PCM audio owns copied payloads, bounds work and retires stale capabilities',{skip:missing&&process.env.UVM_REQUIRE_LLVM!=='1'?missing:false},()=>{
	assert.ok(!missing,missing);const out=join(root,'out');mkdirSync(out,{recursive:true});const dir=mkdtempSync(join(out,'audio-native-'));
	try{
		mkdirSync(join(dir,'freertos'));
		writeFileSync(join(dir,'esp_err.h'),`#pragma once\ntypedef int esp_err_t;\n#define ESP_OK 0\n#define ESP_FAIL -1\n#define ESP_ERR_NO_MEM 1\n#define ESP_ERR_TIMEOUT 2\n#define ESP_ERR_INVALID_ARG 3\n#define ESP_ERR_NOT_SUPPORTED 4\nconst char *esp_err_to_name(int e);\n`);
		writeFileSync(join(dir,'freertos/FreeRTOS.h'),`#pragma once\n#include <stdint.h>\ntypedef int portMUX_TYPE;\ntypedef void *TaskHandle_t;\n#define portMUX_INITIALIZER_UNLOCKED 0\n#define portENTER_CRITICAL(p) ((void)(p))\n#define portEXIT_CRITICAL(p) ((void)(p))\n#define pdTRUE 1\n#define pdPASS 1\n#define portMAX_DELAY 0xffffffffu\n#define pdMS_TO_TICKS(n) (n)\n`);
		writeFileSync(join(dir,'freertos/task.h'),`#pragma once\nint xTaskCreate(void (*fn)(void*),const char *,unsigned,void*,unsigned,TaskHandle_t*);\nvoid xTaskNotifyGive(TaskHandle_t);\nvoid vTaskDelay(unsigned);\nvoid taskYIELD(void);\nvoid ulTaskNotifyTake(int,unsigned);\n`);
		writeFileSync(join(dir,'esp_timer.h'),'#pragma once\n#include <stdint.h>\nint64_t esp_timer_get_time(void);\n');
		writeFileSync(join(dir,'uvm_audio_config.h'),'const uvm_audio_driver *uvm_audio_es8311_driver(void);\n#define UVM_AUDIO_SELECTED_DRIVER uvm_audio_es8311_driver\nstatic const uvm_audio_config uvm_audio_board={.port=0,.mclk=4,.bclk=5,.ws=7,.data_out=8,.data_in=6,.control_port=0,.sda=16,.scl=15,.address=24,.control_hz=400000,.amplifier_pin=1,.amplifier_active_low=true};\n');
		writeFileSync(join(dir,'test.c'),String.raw`
#include <assert.h>
#include <stdlib.h>
#include <string.h>
#include "uvm_audio.c"
void uvm_owner_notify(void) {}
struct uvm_audio_device { int live; };
static unsigned opens,closes,writes,reads,drained;
static bool drain_test,cancel_drain,no_speaker;
static bool close_fail,partial_open,timeout_io,partial_io,odd_io;
static int64_t clock_us;
static uint8_t written[4096];
static uint32_t last_volume;
#if UVM_AUDIO_STREAM
static uint32_t misses;
static uint8_t rendered[40960];
static size_t rendered_size;
static bool output_error;
static uint32_t mock_misses(uvm_audio_device *d){assert(d->live);return misses;}
#endif
int64_t esp_timer_get_time(void){return clock_us;}
const char *esp_err_to_name(int e){(void)e;return "mock error";}
int xTaskCreate(void (*fn)(void*),const char *n,unsigned size,void *p,unsigned priority,TaskHandle_t *h){(void)fn;(void)n;(void)p;(void)priority;assert(size<=6144);*h=(void*)1;return pdPASS;}
void xTaskNotifyGive(TaskHandle_t h){(void)h;}
void vTaskDelay(unsigned ms){clock_us+=(int64_t)ms*1000;}
void taskYIELD(void){}
void ulTaskNotifyTake(int b,unsigned t){(void)b;(void)t;}
static esp_err_t mock_open(const uvm_audio_config *c,uint32_t rate,uint32_t channels,uint32_t volume,uvm_audio_device **d){
 assert(c->data_out==8&&c->data_in==6&&c->amplifier_active_low);assert(rate==16000&&channels==1&&volume==40);opens++;
 // A failed startup may retain the device if the codec also failed to suspend.
 assert(!*d);*d=calloc(1,sizeof(**d));assert(*d);(*d)->live=1;
 return partial_open?ESP_FAIL:ESP_OK;
}
static esp_err_t mock_close(uvm_audio_device **d){if(close_fail)return ESP_FAIL;if(*d){assert((*d)->live);free(*d);*d=NULL;closes++;}return ESP_OK;}
static esp_err_t mock_volume(uvm_audio_device *d,uint32_t v){assert(d->live&&v<=100);last_volume=v;return ESP_OK;}
static uint32_t gain_db=99;
static esp_err_t mock_gain(uvm_audio_device *d,uint32_t db){assert(d->live&&db<=24);gain_db=db;return ESP_OK;}
static esp_err_t mock_read(uvm_audio_device *d,void *bytes,size_t count,size_t *actual,uint32_t wait){
 assert(d->live&&count<=4096&&wait<=20);reads++;clock_us+=(int64_t)wait*1000;
 *actual=timeout_io?0:odd_io?1:partial_io?2:count;memset(bytes,0x42,*actual);return timeout_io||partial_io?ESP_ERR_TIMEOUT:ESP_OK;
}
static esp_err_t mock_write(uvm_audio_device *d,const void *bytes,size_t count,size_t *actual,uint32_t wait){
 assert(d->live&&count<=4096&&wait<=20);writes++;
#if UVM_AUDIO_STREAM
 if(pcm){
  assert(count==2048-rendered_size%2048);
  clock_us+=(int64_t)wait*1000;
  *actual=0;
  if(output_error)return ESP_FAIL;
  if(timeout_io)return ESP_ERR_TIMEOUT;
  *actual=odd_io?1:partial_io&&count>514?514:count;
  assert(rendered_size+*actual<=sizeof(rendered));
  memcpy(rendered+rendered_size,bytes,*actual);rendered_size+=*actual;
  return *actual<count?ESP_ERR_TIMEOUT:ESP_OK;
 }
#endif
 if(drain_test){for(size_t n=0;n<count;n++)assert(((const uint8_t*)bytes)[n]==0);drained+=count;}if(cancel_drain){cancel_drain=false;for(int n=0;n<AUDIO_JOBS;n++)if(jobs[n]&&jobs[n]->operation==AUDIO_DRAIN)jobs[n]->abort_io=true;}clock_us+=(int64_t)wait*1000;*actual=timeout_io?0:count;memcpy(written,bytes,*actual);return timeout_io?ESP_ERR_TIMEOUT:ESP_OK;
}
static unsigned reserves;
static esp_err_t mock_reserve(const uvm_audio_config *c){assert(c->data_out==8&&c->data_in==6&&c->port==0);reserves++;return ESP_FAIL;}
static esp_err_t mock_capacity(uvm_audio_device*d,size_t*bytes){assert(d->live);if(no_speaker)return ESP_ERR_NOT_SUPPORTED;*bytes=8192;return ESP_OK;}
const uvm_audio_driver *uvm_audio_es8311_driver(void){
 static const uvm_audio_driver drv={
  mock_open,mock_read,mock_write,mock_volume,mock_close,mock_capacity,mock_gain,mock_reserve,
#if UVM_AUDIO_STREAM
  .playback_misses=mock_misses,
#endif
  .playback_block_bytes=2048
 };
 return &drv;
}
static uvm_native_argument num(double n){uvm_native_argument a={.tag=UVM_NATIVE_NUMBER,.value.number=n};return a;}
static uvm_native_argument cap(uint64_t id,uint64_t gen){uvm_native_argument a={.tag=UVM_NATIVE_HANDLE,.value.handle={.id=id,.generation=gen,.kind=18}};return a;}
static int result_kind(uint64_t wanted,uint8_t *bytes,uint32_t *size,double *number){uint64_t token=0;int kind=0;assert(uvm_audio_next(&token,&kind,number,bytes,4096,size)==1&&token==wanted);return kind;}
static void ack(uint64_t token){uvm_audio_acknowledge(token);worker_step();}
static void test_partial_open(void){
 uint8_t bytes[4096];uint32_t size;double value;
 uvm_native_argument args[]={num(16000),num(1),num(40)};
 unsigned opened=opens,closed=closes;
 partial_open=close_fail=true;
 assert(!uvm_audio_submit(300,AUDIO_OPEN,args,3));worker_step();
 assert(result_kind(300,bytes,&size,&value)==5&&!memcmp(bytes,"EIO:",4));ack(300);
 assert(device&&!handle&&opens==opened+1&&closes==closed);
 uvm_audio_device *retained=device;
 partial_open=false;
 // A second failed cleanup must not leak this owner or open a second device.
 assert(!uvm_audio_submit(301,AUDIO_OPEN,args,3));worker_step();
 assert(result_kind(301,bytes,&size,&value)==5&&!memcmp(bytes,"EIO:",4));ack(301);
 assert(device==retained&&!handle&&opens==opened+1&&closes==closed);
 close_fail=false;
 assert(!uvm_audio_submit(302,AUDIO_OPEN,args,3));worker_step();
 assert(result_kind(302,bytes,&size,&value)==4);ack(302);
 assert(device&&handle&&opens==opened+2&&closes==closed+1);
 // A valid handle always keeps ownership, even when a new open is attempted.
 uvm_native_argument active=cap(handle,generation);
 assert(!uvm_audio_submit(303,AUDIO_OPEN,args,3));worker_step();
 assert(result_kind(303,bytes,&size,&value)==5&&!memcmp(bytes,"EBUSY:",6));ack(303);
 assert(device&&handle&&opens==opened+2&&closes==closed+1);
 assert(!uvm_audio_submit(304,AUDIO_CLOSE,&active,1));worker_step();
 assert(result_kind(304,bytes,&size,&value)==0);ack(304);
 assert(!device&&!handle&&closes==closed+2);
}
#if UVM_AUDIO_STREAM
// Acknowledge without an extra worker step, so every simulated I2S
// opportunity and every submission is explicit in the timing tests.
static void step_result(uint64_t token,int kind,double value,const char *error){
 uint8_t bytes[4096];uint32_t size;double result;
 worker_step();
 assert(result_kind(token,bytes,&size,&result)==kind);
 if(kind==1)assert(result==value);
 if(kind==5)assert(error&&size>=strlen(error)&&!memcmp(bytes,error,strlen(error)));
 uvm_audio_acknowledge(token);
}
static uvm_native_argument open_stream(uint64_t token){
 uvm_native_argument args[]={num(16000),num(1),num(40)};
 assert(!uvm_audio_submit(token,AUDIO_STREAM_OPEN,args,3));
 step_result(token,4,0,NULL);
 assert(device&&pcm&&!pcm->used&&!pcm->sent&&!pcm->missed);
 rendered_size=0;
 return cap(handle,generation);
}
static void close_stream(uint64_t token,uvm_native_argument h){
 assert(!uvm_audio_submit(token,AUDIO_CLOSE,&h,1));
 step_result(token,0,0,NULL);
 assert(!device&&!pcm);
}
// Vary bytes inside each request so a repeated prefix or shifted suffix is visible.
static uint8_t pcm_byte(uint8_t sample,size_t n){return sample?(uint8_t)(sample+n+n/251):0;}
static void queue_pcm(uint64_t token,uvm_native_argument h,uint8_t sample,size_t length,unsigned timeout){
 uint8_t payload[4096];assert(length<=sizeof(payload));
 for(size_t n=0;n<length;n++)payload[n]=pcm_byte(sample,n);
 uvm_native_argument args[]={h,{.tag=UVM_NATIVE_BUFFER,.length=length,.value.bytes=payload},num(timeout)};
 assert(!uvm_audio_submit(token,AUDIO_WRITE,args,3));
 memset(payload,0xee,length);
}
static void accept_pcm(uint64_t token,uvm_native_argument h,uint8_t sample,size_t length){
 queue_pcm(token,h,sample,length,1000);
 step_result(token,1,(double)length,NULL);
}
static void expect_samples(size_t offset,size_t length,uint8_t sample){
 assert(offset+length<=rendered_size);
 for(size_t n=0;n<length;n++)assert(rendered[offset+n]==pcm_byte(sample,n));
}
static void test_stream(void){
 assert(AUDIO_STREAM_OPEN==14);
 uvm_native_argument h=open_stream(200);
 unsigned before=writes;
 // No DMA work until both owned copies fill the 8 KiB ring.
 accept_pcm(201,h,1,4096);accept_pcm(202,h,2,4096);
 assert(pcm->used==8192&&writes==before);
 timeout_io=true;
 int64_t start=clock_us;
 queue_pcm(203,h,9,4096,27);worker_step();
 assert(!uvm_audio_completion_size()&&clock_us-start==20000);
 step_result(203,5,0,"ETIMEDOUT");
 assert(clock_us-start==27000&&pcm->used==8192&&!rendered_size);
 before=writes;queue_pcm(204,h,3,4096,1000);
 start=clock_us;worker_step();
 assert(!uvm_audio_completion_size()&&clock_us-start==20000&&writes==before+1);
 // A volume request can pass the blocked write, even while I2S is stalled.
 uvm_native_argument volume[]={h,num(86)};
 assert(!uvm_audio_submit(205,AUDIO_VOLUME,volume,2));step_result(205,0,0,NULL);
 assert(last_volume==86&&writes==before+1&&pcm->used==8192);
 timeout_io=false;partial_io=true;worker_step();partial_io=false;
 assert(!uvm_audio_completion_size()&&pcm->sent==514&&pcm->used==8192&&rendered_size==514);
 // The first completed descriptor establishes the idle baseline. Preserve
 // unsigned wraparound when counting later misses in this playback run.
 misses=UINT32_MAX-1;worker_step();
 assert(!uvm_audio_completion_size()&&!pcm->sent&&pcm->used==6144&&!pcm->missed&&rendered_size==2048);
 misses=1;step_result(204,1,4096,NULL);
 assert(pcm->missed==3&&pcm->used==8192&&rendered_size==4096);
 for(unsigned i=1;i<=4;i++){worker_step();assert(rendered_size==4096+i*2048);}
 assert(!pcm->used&&!pcm->sent);
 expect_samples(0,4096,1);expect_samples(4096,4096,2);expect_samples(8192,4096,3);
 // A network packet can leave a partial descriptor even with earlier audio
 // still queued in DMA. An 80 ms inter-packet pause is not end-of-speech.
 // Wrap a producer write and resume with the rest of the same descriptor.
 accept_pcm(206,h,4,1000);worker_step();assert(rendered_size==12288);
 accept_pcm(207,h,5,4096);worker_step();worker_step();
 assert(rendered_size==16384&&pcm->used==1000);
 worker_step();clock_us+=80000;worker_step();
 assert(rendered_size==16384&&pcm->used==1000);
 accept_pcm(208,h,6,1052);worker_step();
 assert(rendered_size==18432&&pcm->used==4&&!pcm->sent);
 expect_samples(12288,1000,4);expect_samples(13288,4096,5);
 // A drain flushes a tail immediately, then appends a full DMA ring of silence.
 uvm_native_argument drain_args[]={h,num(1000)};
 assert(!uvm_audio_submit(209,AUDIO_DRAIN,drain_args,2));
 step_result(209,0,0,NULL);
 assert(!pcm->used&&!pcm->missed&&rendered_size==28672);
 expect_samples(17384,1052,6);expect_samples(18436,2044+8192,0);
 misses+=10;
 accept_pcm(210,h,7,2048);worker_step();
 assert(!pcm->missed&&rendered_size==30720);
 expect_samples(28672,2048,7);
 // Closing cancels a deferred producer and drops queued data without
 // waiting for I2S. No samples or stale capabilities reach the next open.
 accept_pcm(211,h,8,4096);accept_pcm(212,h,9,4096);
 timeout_io=true;queue_pcm(213,h,10,2048,1000);worker_step();
 assert(!uvm_audio_completion_size()&&pcm->used==8192);
 before=writes;assert(!uvm_audio_submit(214,AUDIO_CLOSE,&h,1));
 step_result(213,5,0,"ECANCELED");step_result(214,0,0,NULL);
 assert(!device&&!pcm&&writes==before);timeout_io=false;
 uvm_native_argument next=open_stream(215);
 queue_pcm(216,h,11,4096,1000);step_result(216,5,0,"EBADF");
 assert(!pcm->used&&!rendered_size);
 // A failed background transfer is terminal until close. Neither new writes
 // nor drain may report success or resubmit a failed block.
 accept_pcm(217,next,12,2048);output_error=true;worker_step();output_error=false;
 before=writes;queue_pcm(218,next,13,2048,1000);step_result(218,5,0,"EIO");
 drain_args[0]=next;assert(!uvm_audio_submit(219,AUDIO_DRAIN,drain_args,2));
 step_result(219,5,0,"EIO");assert(!rendered_size&&writes==before);
 close_stream(220,next);
 next=open_stream(221);
 accept_pcm(222,next,14,2048);worker_step();expect_samples(0,2048,14);
 close_stream(223,next);
 // If the opening completion is discarded, release the queue and codec.
 uvm_native_argument args[]={num(16000),num(1),num(40)};
 assert(!uvm_audio_submit(224,AUDIO_STREAM_OPEN,args,3));worker_step();
 assert(device&&pcm);uvm_audio_cancel(224);worker_step();
 assert(!pcm&&!device&&!uvm_audio_completion_size());
 // A timed-out drain retains partial progress. Retrying flushes the suffix,
 // the rest of the original audio, then exactly one ring of silence.
 h=open_stream(225);
 accept_pcm(226,h,15,4096);
 drain_args[0]=h;drain_args[1]=num(7);partial_io=true;
 assert(!uvm_audio_submit(227,AUDIO_DRAIN,drain_args,2));step_result(227,5,0,"ETIMEDOUT");
 assert(rendered_size==514&&pcm->sent==514&&pcm->used==4096);
 partial_io=false;drain_args[1]=num(1000);
 assert(!uvm_audio_submit(228,AUDIO_DRAIN,drain_args,2));step_result(228,0,0,NULL);
 assert(rendered_size==12288&&!pcm->used&&!pcm->sent);
 expect_samples(0,4096,15);expect_samples(4096,8192,0);
 // Permanently blocked output eventually stops the background pump.
 accept_pcm(229,h,16,2048);timeout_io=true;worker_step();
 clock_us+=1000000;worker_step();timeout_io=false;before=writes;
 queue_pcm(230,h,17,2,1000);step_result(230,5,0,"ETIMEDOUT");
 assert(writes==before&&rendered_size==12288);
 close_stream(231,h);
 // Reject an odd progress count before any offset can be reused.
 h=open_stream(232);
 accept_pcm(233,h,18,2048);odd_io=true;worker_step();odd_io=false;
 before=writes;queue_pcm(234,h,19,2,1000);step_result(234,5,0,"EIO");
 assert(writes==before&&!pcm->sent);
 close_stream(235,h);
 // Microphone time and idle silence after a drain are outside playback.
 h=open_stream(236);
 accept_pcm(237,h,20,2048);worker_step();
 uvm_native_argument capture[]={h,num(4),num(20)};
 assert(!uvm_audio_submit(238,AUDIO_READ,capture,3));step_result(238,3,0,NULL);
 misses+=22;accept_pcm(239,h,21,2048);worker_step();
 assert(!pcm->missed&&rendered_size==4096);
 // Timed-out silence that never reached I2S must not delay a new write.
 drain_args[0]=h;drain_args[1]=num(7);timeout_io=true;
 assert(!uvm_audio_submit(240,AUDIO_DRAIN,drain_args,2));step_result(240,5,0,"ETIMEDOUT");
 assert(!pcm->used&&!pcm->sent);timeout_io=false;
 misses+=3;accept_pcm(241,h,22,2048);worker_step();
 assert(!pcm->missed&&rendered_size==6144);expect_samples(4096,2048,22);
 close_stream(242,h);worker_step();

 // One reply crosses multiple ring wraps. Most packets contain 80 ms of
 // samples, with a shorter final packet. Leave the worker idle at different
 // points in the descriptor, then resume without losing a sample.
 h=open_stream(243);
 const unsigned delays_ms[]={11,96,70,83,109,65,91,78,84,120,80,73};
 size_t accepted=0;
 for(unsigned n=0;n<12;n++){
  size_t size=n==11?1738:2560;
  accept_pcm(244+n,h,(uint8_t)(40+n),size);
  accepted+=size;
  while(worker_step()){}
  clock_us+=delays_ms[n]*1000;
  assert(!worker_step());
  assert(rendered_size==accepted/2048*2048&&pcm->used==accepted%2048);
 }
 assert(accepted==29898&&pcm->used==1226);
 drain_args[0]=h;drain_args[1]=num(2000);
 assert(!uvm_audio_submit(256,AUDIO_DRAIN,drain_args,2));step_result(256,0,0,NULL);
 assert(rendered_size==30720+8192);
 for(unsigned n=0;n<12;n++)expect_samples(n*2560,n==11?1738:2560,(uint8_t)(40+n));
 expect_samples(accepted,rendered_size-accepted,0);
 close_stream(257,h);worker_step();
}
#endif
int main(void){
 uint8_t bytes[4096];uint32_t size;double value;
 uvm_native_argument args[3]={num(16000),num(1),num(40)};
 // Startup reserves the board's I2S resources once; a failed reservation is not fatal.
 assert(uvm_audio_prepare()==0&&reserves==1&&opens==0);
 assert(uvm_audio_submit(1,AUDIO_OPEN,args,3)==0);args[0]=num(48000);worker_step();
 assert(result_kind(1,bytes,&size,&value)==4&&size==17&&bytes[0]==18&&opens==1);uint64_t id=handle,gen=generation;ack(1);
 args[0]=cap(id,gen);args[1]=(uvm_native_argument){.tag=UVM_NATIVE_BUFFER,.length=4,.value.bytes=(uint8_t*)"abcd"};args[2]=num(100);
 assert(uvm_audio_submit(2,AUDIO_WRITE,args,3)==0);args[1].value.bytes=(uint8_t*)"xxxx";worker_step();
 assert(result_kind(2,bytes,&size,&value)==1&&value==4&&!memcmp(written,"abcd",4));ack(2);
 args[1]=num(4096);args[2]=num(20);partial_io=true;assert(!uvm_audio_submit(3,AUDIO_READ,args,3));worker_step();
 assert(result_kind(3,bytes,&size,&value)==3&&size==2&&bytes[0]==0x42);ack(3);partial_io=false;
 timeout_io=true;args[2]=num(0);assert(!uvm_audio_submit(4,AUDIO_READ,args,3));worker_step();
 assert(result_kind(4,bytes,&size,&value)==5&&!memcmp(bytes,"ETIMEDOUT",9));ack(4);timeout_io=false;
 args[1]=num(4095);assert(!uvm_audio_submit(5,AUDIO_READ,args,3));unsigned before=reads;worker_step();
 assert(result_kind(5,bytes,&size,&value)==5&&!memcmp(bytes,"EINVAL",6)&&reads==before);ack(5);
 args[1]=num(4096);args[2]=num(60000);assert(!uvm_audio_submit(6,AUDIO_READ,args,3));
 assert(!uvm_audio_submit(7,AUDIO_CLOSE,args,1));worker_step();assert(result_kind(6,bytes,&size,&value)==5&&!memcmp(bytes,"ECANCELED",9)&&reads==before);
 ack(6);assert(result_kind(7,bytes,&size,&value)==0&&closes==1&&!device);ack(7);
 assert(!uvm_audio_submit(8,AUDIO_READ,args,3));worker_step();assert(result_kind(8,bytes,&size,&value)==5&&!memcmp(bytes,"EBADF",5));ack(8);
 args[0]=num(16000);args[1]=num(1);args[2]=num(40);assert(!uvm_audio_submit(9,AUDIO_OPEN,args,3));worker_step();uvm_audio_cancel(9);worker_step();assert(closes==2&&!device);
 for(unsigned n=10;n<18;n++)assert(!uvm_audio_submit(n,AUDIO_OPEN,args,3));
 assert(uvm_audio_submit(18,AUDIO_OPEN,args,3)==-1);
 for(unsigned n=10;n<18;n++)uvm_audio_cancel(n);worker_step();assert(opens==2);
 assert(!uvm_audio_submit(19,AUDIO_OPEN,args,3));worker_step();assert(result_kind(19,bytes,&size,&value)==4);ack(19);
 args[0]=cap(handle,generation);args[1]=num(18);assert(!uvm_audio_submit(180,AUDIO_GAIN,args,2));worker_step();
 assert(result_kind(180,bytes,&size,&value)==0&&gain_db==18);ack(180);
 args[1]=num(25);assert(!uvm_audio_submit(181,AUDIO_GAIN,args,2));worker_step();
 assert(result_kind(181,bytes,&size,&value)==5&&!memcmp(bytes,"EINVAL",6)&&gain_db==18);ack(181);
 args[1]=num(1.5);assert(!uvm_audio_submit(182,AUDIO_GAIN,args,2));worker_step();
 assert(result_kind(182,bytes,&size,&value)==5&&!memcmp(bytes,"EINVAL",6));ack(182);
 assert(uvm_audio_submit(183,AUDIO_GAIN,args,1)==-1);
 args[0]=cap(handle,generation);args[1]=num(1000);drain_test=true;
 assert(!uvm_audio_submit(190,AUDIO_DRAIN,args,2));worker_step();
 assert(result_kind(190,bytes,&size,&value)==0&&drained==8192);ack(190);
 args[1]=num(10);assert(!uvm_audio_submit(191,AUDIO_DRAIN,args,2));worker_step();
 assert(result_kind(191,bytes,&size,&value)==5&&!memcmp(bytes,"ETIMEDOUT",9));ack(191);
 args[1]=num(1000);cancel_drain=true;assert(!uvm_audio_submit(192,AUDIO_DRAIN,args,2));worker_step();
 assert(result_kind(192,bytes,&size,&value)==5&&!memcmp(bytes,"ECANCELED",9));ack(192);
 no_speaker=true;assert(!uvm_audio_submit(193,AUDIO_DRAIN,args,2));worker_step();
 assert(result_kind(193,bytes,&size,&value)==5&&!memcmp(bytes,"ENOTSUP",7));ack(193);no_speaker=false;
 args[1]=num(0);assert(!uvm_audio_submit(194,AUDIO_DRAIN,args,2));worker_step();
 assert(result_kind(194,bytes,&size,&value)==5&&!memcmp(bytes,"EINVAL",6));ack(194);
 args[1]=num(1000);assert(!uvm_audio_submit(195,AUDIO_DRAIN,args,2));
 assert(!uvm_audio_submit(196,AUDIO_CLOSE,args,1));before=writes;worker_step();
 assert(result_kind(195,bytes,&size,&value)==5&&!memcmp(bytes,"ECANCELED",9)&&writes==before);ack(195);
 assert(result_kind(196,bytes,&size,&value)==0&&!device);ack(196);drain_test=false;
 args[0]=num(16000);args[1]=num(1);args[2]=num(40);assert(!uvm_audio_submit(197,AUDIO_OPEN,args,3));worker_step();assert(result_kind(197,bytes,&size,&value)==4);ack(197);
 close_fail=true;stopping=true;worker_step();assert(!uvm_audio_ready()&&device&&cleanup_failed);
 close_fail=false;worker_step();assert(uvm_audio_ready()&&!device&&generation!=gen);
 args[0]=cap(id,gen);args[1]=num(2);args[2]=num(1);assert(!uvm_audio_submit(20,AUDIO_READ,args,3));worker_step();assert(result_kind(20,bytes,&size,&value)==5);ack(20);
 assert(uvm_audio_submit(21,AUDIO_OPERATION_END,args,3)==-1);
 audio_job unsupported={0};fail_driver(&unsupported,ESP_ERR_NOT_SUPPORTED,"unsupported endpoint");assert(unsupported.kind==5&&!strncmp(unsupported.error,"ENOTSUP:",8));
 test_partial_open();
#if UVM_AUDIO_STREAM
 test_stream();
#else
 assert(uvm_audio_submit(200,14,args,3)==-1);
#endif
 return 0;
}
`);
		const exe=join(dir,process.platform==='win32'?'audio.exe':'audio');
		const build=spawnSync(clang,['-std=c11','-DUVM_AUDIO_STREAM='+streaming,'-Wall','-Wextra','-Werror','-I',dir,'-I',join(root,'platforms/esp-idf/main'),'-I',join(root,'platforms/esp-idf/hal/i2s'),join(dir,'test.c'),'-o',exe],{encoding:'utf8',windowsHide:true,timeout:30000});
		assert.equal(build.error,undefined);assert.equal(build.status,0,build.stdout+build.stderr);
		const run=spawnSync(exe,[],{encoding:'utf8',windowsHide:true,timeout:5000});assert.equal(run.error,undefined);assert.equal(run.status,0,run.stdout+run.stderr);
	}finally{assert.equal(dirname(dir),out);rmSync(dir,{recursive:true,force:true});}
});
