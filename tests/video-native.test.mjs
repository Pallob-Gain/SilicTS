// SilicTS native Video buffer ownership and cancellation. No license selected.
import test from 'node:test';import assert from 'node:assert/strict';
import{mkdirSync,mkdtempSync,writeFileSync}from'node:fs';import{join,resolve}from'node:path';import{spawnSync}from'node:child_process';import{findClang}from'../tools/aot.mjs';
const root=resolve(import.meta.dirname,'..');
test('JPEG native worker bounds frames, owns input, leases double buffers, cancels and retires storage',()=>{
 const dir=mkdtempSync(join(root,'out/video-native-'));mkdirSync(join(dir,'freertos'));
 writeFileSync(join(dir,'freertos/FreeRTOS.h'),'#pragma once\n#include <stdint.h>\ntypedef int portMUX_TYPE;typedef void* TaskHandle_t;typedef int BaseType_t;\n#define portMUX_INITIALIZER_UNLOCKED 0\n#define portENTER_CRITICAL(p) ((void)p)\n#define portEXIT_CRITICAL(p) ((void)p)\n#define pdTRUE 1\n#define pdPASS 1\n#define portMAX_DELAY 0xffffffff\n');
 writeFileSync(join(dir,'freertos/task.h'),'#pragma once\nint xTaskCreate(void(*fn)(void*),const char*,unsigned,void*,unsigned,TaskHandle_t*);void xTaskNotifyGive(TaskHandle_t);void ulTaskNotifyTake(int,unsigned);\n');
 writeFileSync(join(dir,'esp_heap_caps.h'),'#pragma once\n#include <stdlib.h>\n#define MALLOC_CAP_SPIRAM 1\n#define MALLOC_CAP_8BIT 2\n#define heap_caps_malloc(n,c) malloc(n)\n#define heap_caps_aligned_alloc(a,n,c) malloc(n)\n#define heap_caps_free(p) free(p)\n');
 writeFileSync(join(dir,'esp_jpeg_dec.h'),`#pragma once
#include <stdint.h>
typedef void* jpeg_dec_handle_t;typedef int jpeg_error_t;
#define JPEG_PIXEL_FORMAT_RGB565_LE 1
#define JPEG_ERR_OK 0
#define JPEG_ERR_BAD_DATA -5
#define DEFAULT_JPEG_DEC_CONFIG() {0}
typedef struct{int output_type;}jpeg_dec_config_t;
typedef struct{uint8_t*inbuf;int inbuf_len;uint8_t*outbuf;int out_size;}jpeg_dec_io_t;
typedef struct{uint16_t width,height;}jpeg_dec_header_info_t;
int jpeg_dec_open(jpeg_dec_config_t*,jpeg_dec_handle_t*);int jpeg_dec_parse_header(jpeg_dec_handle_t,jpeg_dec_io_t*,jpeg_dec_header_info_t*);int jpeg_dec_get_outbuf_len(jpeg_dec_handle_t,int*);int jpeg_dec_process(jpeg_dec_handle_t,jpeg_dec_io_t*);int jpeg_dec_close(jpeg_dec_handle_t);
`);
 writeFileSync(join(dir,'test.c'),String.raw`
#include <assert.h>
#define UVM_VIDEO_JPEG 1
#define UVM_VIDEO_H264 1
#include "uvm_video.c"
static int h264_open,advances;
const char *uvm_h264_advance(uint8_t *data,size_t length,unsigned width,unsigned height){
 assert(length==6&&width==32&&height==16);
 if(data[5]!=42){uvm_h264_close();return "bad advance";}
 advances++;h264_open=1;return NULL;
}
const char *uvm_h264_decode(uint8_t *data,size_t length,uint16_t *pixels,unsigned width,unsigned height){
 assert(length==6&&data[5]==42); h264_open=1; pixels[0]=0xabcd;return NULL;
}
void uvm_h264_close(void){h264_open=0;}
#ifdef UVM_VIDEO_OPENH264
static int queued;
int uvm_openh264_decode(uint8_t *data,size_t length,uint16_t *pixels,unsigned width,unsigned height,const char **error){
 if(!length){
  if(queued){pixels[0]=queued--;return 1;}
  uvm_h264_close();return 0;
 }
 if(data[5]==9){queued++;return 0;}
 assert(!uvm_h264_decode(data,length,pixels,width,height));return 1;
}
#endif
static int decodes,fail_decode,cancel_decode,owner_wakes;
void uvm_owner_notify(void){owner_wakes++;}
int xTaskCreate(void(*f)(void*),const char*n,unsigned size,void*p,unsigned priority,TaskHandle_t*h){
#ifdef UVM_VIDEO_OPENH264
 assert(size==32768);
#else
 assert(size==8192);
#endif
 *h=(void*)1;return 1;}
void xTaskNotifyGive(TaskHandle_t h){}void ulTaskNotifyTake(int a,unsigned b){}
int jpeg_dec_open(jpeg_dec_config_t*c,jpeg_dec_handle_t*h){assert(c->output_type==JPEG_PIXEL_FORMAT_RGB565_LE);*h=(void*)1;return 0;}
int jpeg_dec_parse_header(jpeg_dec_handle_t d,jpeg_dec_io_t*i,jpeg_dec_header_info_t*h){assert(i->inbuf[0]==255);h->width=32;h->height=16;return 0;}
int jpeg_dec_get_outbuf_len(jpeg_dec_handle_t d,int*out){*out=32*16*2;return 0;}
int jpeg_dec_process(jpeg_dec_handle_t d,jpeg_dec_io_t*i){decodes++;memset(i->outbuf,decodes,1024);if(cancel_decode)uvm_video_cancel(job.token);return fail_decode?-5:0;}
int jpeg_dec_close(jpeg_dec_handle_t d){return 0;}
static uint8_t jpeg[]={255,216,255,224,0,6,42,255,217,42,255,192,0,11,8,0,16,0,32,1,1,17,0,255,218,0,8,1,1,0,0,63,0,42,255,217};
int main(void){
 uint64_t token;uint32_t widget,width,height,slot,first,second;const uint8_t*pixels;char error[128];
 assert(!uvm_video_submit(1,3,32,16,jpeg,sizeof(jpeg)));assert(job.data!=jpeg);jpeg[0]=0;worker_step();jpeg[0]=255;assert(owner_wakes==1);
 assert(uvm_video_take(&token,&widget,&width,&height,&pixels,&slot,error,sizeof(error))==1);assert(token==1&&widget==3&&width==32&&height==16&&pixels[0]==1);first=slot;assert(frames[first].leased);
 assert(!uvm_video_submit(2,3,32,16,jpeg,sizeof(jpeg)));worker_step();assert(uvm_video_take(&token,&widget,&width,&height,&pixels,&slot,error,sizeof(error))==1);second=slot;assert(second!=first&&pixels[0]==2);
 /* Advancing consumes the input even when both RGB slots are leased. */
 uint8_t late[]={0,0,0,1,0x41,42};
 assert(uvm_video_advance_h264(20,3,32,16,NULL,0)==-1);
 assert(!uvm_video_advance_h264(20,3,32,16,late,sizeof late));late[5]=0;worker_step();
 assert(uvm_video_take(&token,&widget,&width,&height,&pixels,&slot,error,sizeof(error))==2);
 assert(token==20&&!pixels&&advances==1&&h264_open&&frames[first].leased&&frames[second].leased);
 assert(frames[first].pixels[0]==1&&frames[second].pixels[0]==2);
 assert(!uvm_video_advance_h264(21,3,32,16,late,sizeof late));worker_step();
 assert(uvm_video_take(&token,&widget,&width,&height,&pixels,&slot,error,sizeof(error))==-1);
 assert(!h264_open&&!pixels&&strstr(error,"bad advance"));
 assert(!uvm_video_submit(3,3,32,16,jpeg,sizeof(jpeg)));worker_step();assert(!job.done);uvm_video_release(first);worker_step();assert(job.done);uvm_video_cancel(3);worker_step();assert(!job.token);
 fail_decode=1;assert(!uvm_video_submit(4,3,32,16,jpeg,sizeof(jpeg)));worker_step();assert(uvm_video_take(&token,&widget,&width,&height,&pixels,&slot,error,sizeof(error))==-1);assert(strstr(error,"decoding failed"));fail_decode=0;
 jpeg[11]=194;assert(!uvm_video_submit(5,3,32,16,jpeg,sizeof(jpeg)));worker_step();assert(uvm_video_take(&token,&widget,&width,&height,&pixels,&slot,error,sizeof(error))==-1);assert(strstr(error,"baseline"));jpeg[11]=192;
 int wakes=owner_wakes;cancel_decode=1;assert(!uvm_video_submit(6,3,32,16,jpeg,sizeof(jpeg)));worker_step();assert(!job.token&&owner_wakes==wakes);cancel_decode=0;
 assert(uvm_video_submit(7,3,640,480,jpeg,sizeof(jpeg))==-1);assert(uvm_video_submit(7,3,32,16,jpeg,61441)==-1);
 assert(uvm_video_shutdown()==1);worker_step();assert(!frames[first].pixels&&frames[second].pixels);uvm_video_release(second);assert(!frames[second].pixels);assert(uvm_video_ready()==1);
 assert(!uvm_video_submit(8,3,32,16,jpeg,sizeof(jpeg)));worker_step();assert(uvm_video_take(&token,&widget,&width,&height,&pixels,&slot,error,sizeof(error))==1);uvm_video_release(slot);
 uint8_t avc[]={0,0,0,1,0x65,42};
 assert(!uvm_video_submit_h264(9,3,32,16,avc,6));avc[5]=0;worker_step();
 assert(uvm_video_take(&token,&widget,&width,&height,&pixels,&slot,error,sizeof(error))==1);
 assert(h264_open&&*(const uint16_t*)pixels==0xabcd);uint32_t shown=slot;
 avc[5]=42;assert(!uvm_video_advance_h264(22,3,32,16,avc,6));worker_step();
 assert(uvm_video_take(&token,&widget,&width,&height,&pixels,&slot,error,sizeof(error))==2);
 assert(advances==2&&h264_open&&!pixels&&frames[shown].leased);
 assert(!uvm_video_submit_h264(10,3,32,16,NULL,0));worker_step();
 assert(uvm_video_take(&token,&widget,&width,&height,&pixels,&slot,error,sizeof(error))==2);
 assert(!h264_open&&!pixels&&frames[shown].leased&&!frames[slot].leased);
#ifdef UVM_VIDEO_OPENH264
 avc[5]=9;
 for(int i=0;i<2;i++){
  assert(!uvm_video_submit_h264(13+i,3,32,16,avc,6));worker_step();
  assert(uvm_video_take(&token,&widget,&width,&height,&pixels,&slot,error,sizeof(error))==2);
  assert(!pixels&&!frames[slot].leased);
 }
 for(int i=2;i>0;i--){
  assert(!uvm_video_submit_h264(15,3,32,16,NULL,0));worker_step();
  assert(uvm_video_take(&token,&widget,&width,&height,&pixels,&slot,error,sizeof(error))==3);
  assert(token==15&&pixels&&*(const uint16_t*)pixels==i&&frames[slot].leased);
  uvm_video_release(slot);
 }
 assert(!uvm_video_submit_h264(15,3,32,16,NULL,0));worker_step();
 assert(uvm_video_take(&token,&widget,&width,&height,&pixels,&slot,error,sizeof(error))==2);
 assert(!pixels&&!frames[slot].leased);
#endif
 avc[5]=42;assert(!uvm_video_advance_h264(23,3,32,16,avc,6));worker_step();
 assert(h264_open&&job.done);uvm_video_cancel(23);worker_step();assert(!h264_open&&!job.token);
 assert(!uvm_video_submit_h264(11,3,32,16,avc,6));worker_step();assert(h264_open);
 uvm_video_cancel(11);worker_step();assert(!h264_open&&!job.token);
 assert(!uvm_video_submit_h264(12,3,32,16,avc,6));worker_step();assert(h264_open);
 uvm_video_release(shown);uvm_video_shutdown();worker_step();assert(!h264_open&&!job.token);return 0;
}
`);
 for(const flags of [[], ['-DUVM_VIDEO_OPENH264=1']]){
 const exe=join(dir,'test.exe');const built=spawnSync(findClang(),[...flags,'-std=c11','-Wno-unused-parameter','-I',dir,'-I',join(root,'platforms/esp32s3/main'),join(dir,'test.c'),'-o',exe],{encoding:'utf8',windowsHide:true});assert.equal(built.status,0,built.stderr);const ran=spawnSync(exe,[],{encoding:'utf8',windowsHide:true});assert.equal(ran.status,0,ran.stderr);
 }
});
