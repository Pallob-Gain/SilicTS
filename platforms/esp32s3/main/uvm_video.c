/* SilicTS bounded video decode worker. Native pixels never enter the VM heap.
 * One encoded request and two RGB565 frame buffers; the UI owner leases a frame
 * while decoding may use the other. All LVGL calls remain on that owner task.
 * Project license not selected. */
#include "uvm_video.h"
#include "uvm_owner_events.h"
#ifdef UVM_VIDEO_H264
#include "uvm_h264.h"
#endif
#if !defined(UVM_VIDEO_H264) || defined(UVM_VIDEO_JPEG)
#include "esp_jpeg_dec.h"
#define HAVE_JPEG 1
#endif
#include "uvm_media_heap.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#define ENCODED_LIMIT 61440
#define PIXEL_LIMIT 153600
#ifdef UVM_VIDEO_OPENH264
#define VIDEO_STACK 32768
#else
#define VIDEO_STACK 8192
#endif
static portMUX_TYPE mux=portMUX_INITIALIZER_UNLOCKED;
static TaskHandle_t worker;
typedef struct { uint8_t *pixels;size_t capacity;bool leased,busy; } frame_slot;
static frame_slot frames[2];
static struct {uint64_t token;uint32_t widget,width,height;uint8_t *data;size_t length;bool busy,done,cancelled,h264,advance,no_picture;int slot;char error[128];} job;
static bool stopping;
#ifdef UVM_VIDEO_H264
/* Only the worker touches decoder state. A shutdown/cancel wake must retire
 * reference pictures even if a new stream is submitted before it runs. */
static bool reset_decoder;
#endif
static void retire_free_frames(void){
 void *release[2]={0};portENTER_CRITICAL(&mux);
 if(stopping)for(int i=0;i<2;i++)if(!frames[i].busy&&!frames[i].leased){release[i]=frames[i].pixels;frames[i].pixels=NULL;frames[i].capacity=0;}
 portEXIT_CRITICAL(&mux);for(int i=0;i<2;i++)heap_caps_free(release[i]);
}
#ifdef HAVE_JPEG
/* Check bounded baseline dimensions before entering the vendor parser. APP/COM
 * payloads are length-delimited, not scanned for false SOF/EOI marker bytes. */
static bool header(const uint8_t *p,size_t n,uint32_t width,uint32_t height){
 if(n<4||n>ENCODED_LIMIT||p[0]!=255||p[1]!=216||p[n-2]!=255||p[n-1]!=217)return false;
 size_t at=2;bool sof=false;
 while(at<n-2){
  if(p[at++]!=255)return false;
  while(at<n&&p[at]==255)at++;
  if(at>=n)return false;
  uint8_t marker=p[at++];if(marker==0||marker==216||marker==217||marker==1||(marker>=208&&marker<=215))return false;
  if(at+2>n)return false;
  size_t size=((size_t)p[at]<<8)|p[at+1];
  if(size<2||size>n-at)return false;
  if(marker>=192&&marker<=207&&marker!=196&&marker!=200&&marker!=204){
   if(marker!=192||sof||size<8||p[at+2]!=8)return false;
   uint32_t h=((uint32_t)p[at+3]<<8)|p[at+4],w=((uint32_t)p[at+5]<<8)|p[at+6];
   if(w!=width||h!=height||(p[at+7]!=1&&p[at+7]!=3)||size!=8+3*p[at+7])return false;
   sof=true;
  }
  if(marker==218)return sof;
  at+=size;
 }
 return false;
}
#endif
/* Single step keeps lifecycle tests independent of scheduling. */
static void worker_step(void){
  portENTER_CRITICAL(&mux);
#ifdef UVM_VIDEO_H264
  bool reset=reset_decoder;
  reset_decoder=false;
#endif
  bool run=job.token&&!job.busy&&!job.done&&!job.cancelled&&!stopping;int index=-1;
  /* Decode-only work touches no RGB storage, even when both slots are leased. */
  bool advance=run&&job.advance;
  if(advance)job.busy=true;
  else if(run){for(int i=0;i<2;i++)if(!frames[i].leased&&!frames[i].busy){index=i;break;}if(index>=0){job.busy=true;frames[index].busy=true;}}
  bool discard=job.token&&!job.busy&&(job.cancelled||stopping);uint8_t *discarded=NULL;
  if(discard){discarded=job.data;memset(&job,0,sizeof(job));}
  portEXIT_CRITICAL(&mux);free(discarded);
#ifdef UVM_VIDEO_H264
  if(reset)uvm_h264_close();
#endif
  if(!run||(!advance&&index<0)){retire_free_frames();return;}
  frame_slot *frame=advance?NULL:&frames[index];size_t required=(size_t)job.width*job.height*2;char error[128]={0};
#ifdef UVM_VIDEO_H264
  if(advance){
   const char *message=uvm_h264_advance(job.data,job.length,job.width,job.height);
   if(message)snprintf(error,sizeof(error),"%s",message);
   job.no_picture=true;
  }
  else
#endif
#if defined(UVM_VIDEO_H264) && !defined(UVM_VIDEO_OPENH264)
  if(job.h264&&!job.length){uvm_h264_close();job.no_picture=true;}
  else
#endif
#ifdef HAVE_JPEG
  if(!job.h264&&!header(job.data,job.length,job.width,job.height))snprintf(error,sizeof(error),"EINVAL: expected a complete baseline JPEG matching Video dimensions");
  else
#endif
  {
   if(frame->capacity<required){heap_caps_free(frame->pixels);frame->pixels=heap_caps_aligned_alloc(16,required,UVM_CAP_CODEC_RAM|MALLOC_CAP_8BIT);frame->capacity=frame->pixels?required:0;}
   if(!frame->pixels)snprintf(error,sizeof(error),"ENOMEM: video frame allocation failed");
#ifdef UVM_VIDEO_H264
   else if(job.h264){
#ifdef UVM_VIDEO_OPENH264
    const char *message=NULL;
    int decoded=uvm_openh264_decode(job.data,job.length,(uint16_t *)frame->pixels,job.width,job.height,&message);
    if(decoded<0&&!message)message="EIO: H.264 decoding failed";
    job.no_picture=decoded==0;
#else
    const char *message=uvm_h264_decode(job.data,job.length,(uint16_t *)frame->pixels,job.width,job.height);
#endif
    if(message)snprintf(error,sizeof(error),"%s",message);
   }
#endif
#ifdef HAVE_JPEG
   else {
    jpeg_dec_config_t config=DEFAULT_JPEG_DEC_CONFIG();config.output_type=JPEG_PIXEL_FORMAT_RGB565_LE;
    jpeg_dec_handle_t decoder=NULL;jpeg_dec_io_t io={.inbuf=job.data,.inbuf_len=(int)job.length,.outbuf=frame->pixels};jpeg_dec_header_info_t info={0};int out=0;
    jpeg_error_t result=jpeg_dec_open(&config,&decoder);
    if(result==JPEG_ERR_OK)result=jpeg_dec_parse_header(decoder,&io,&info);
    if(result==JPEG_ERR_OK&&(info.width!=job.width||info.height!=job.height))result=JPEG_ERR_BAD_DATA;
    if(result==JPEG_ERR_OK)result=jpeg_dec_get_outbuf_len(decoder,&out);
    if(result==JPEG_ERR_OK&&(out<0||(size_t)out!=required))result=JPEG_ERR_BAD_DATA;
    if(result==JPEG_ERR_OK)result=jpeg_dec_process(decoder,&io);
    if(decoder)jpeg_dec_close(decoder);
    if(result!=JPEG_ERR_OK)snprintf(error,sizeof(error),"EIO: native JPEG decoding failed (%d)",result);
   }
#endif
  }
#ifdef UVM_VIDEO_OPENH264
  if(job.h264&&error[0])uvm_h264_close();
#endif
  portENTER_CRITICAL(&mux);if(frame)frame->busy=false;job.busy=false;job.done=true;job.slot=index;memcpy(job.error,error,sizeof(error));bool cancel=job.cancelled||stopping;discarded=NULL;
  if(cancel){discarded=job.data;memset(&job,0,sizeof(job));}
  portEXIT_CRITICAL(&mux);free(discarded);retire_free_frames();
  /* The owner presents the frame and settles the decode now. */
  if(!cancel)uvm_owner_notify();
}
static void loop(void *unused){(void)unused;for(;;){ulTaskNotifyTake(pdTRUE,portMAX_DELAY);worker_step();}}
int uvm_video_prepare(void){if(worker)return 0;return xTaskCreate(loop,"silicts-video",VIDEO_STACK,NULL,3,&worker)==pdPASS?0:-1;}
static int submit(uint64_t token,uint32_t widget,uint32_t width,uint32_t height,const uint8_t *data,uint32_t length,bool h264,bool advance){
 if((advance&&(!h264||!length))||!token||widget>=4096||!width||width>640||!height||height>480||width*height>PIXEL_LIMIT||
    (!(h264&&!length)&&(!data||length<4))||length>(h264?262144:ENCODED_LIMIT)||uvm_video_prepare())return -1;
 uint8_t *copy=NULL;
 if(length){
  copy=heap_caps_malloc(length,UVM_CAP_CODEC_RAM|MALLOC_CAP_8BIT);
  if(!copy)return -1;
  memcpy(copy,data,length);
 }
 portENTER_CRITICAL(&mux);bool available=!job.token; if(available){stopping=false;job.token=token;job.widget=widget;job.width=width;job.height=height;job.data=copy;job.length=length;job.h264=h264;job.advance=advance;}
 portEXIT_CRITICAL(&mux);if(!available){free(copy);return -1;}xTaskNotifyGive(worker);return 0;
}
int uvm_video_submit(uint64_t token,uint32_t widget,uint32_t width,uint32_t height,const uint8_t *jpeg,uint32_t length){
#ifdef HAVE_JPEG
 return submit(token,widget,width,height,jpeg,length,false,false);
#else
 return -1;
#endif
}
#ifdef UVM_VIDEO_H264
int uvm_video_submit_h264(uint64_t token,uint32_t widget,uint32_t width,uint32_t height,const uint8_t *data,uint32_t length){
 return submit(token,widget,width,height,data,length,true,false);
}
int uvm_video_advance_h264(uint64_t token,uint32_t widget,uint32_t width,uint32_t height,const uint8_t *data,uint32_t length){
 return submit(token,widget,width,height,data,length,true,true);
}
#endif
int uvm_video_take(uint64_t *token,uint32_t *widget,uint32_t *width,uint32_t *height,const uint8_t **pixels,uint32_t *slot,char *error,size_t capacity){
 if(!token||!widget||!width||!height||!pixels||!slot||!error||!capacity)return -1;
 portENTER_CRITICAL(&mux);if(!job.token||!job.done||job.cancelled){portEXIT_CRITICAL(&mux);return 0;}
 *token=job.token;*widget=job.widget;*width=job.width;*height=job.height;*slot=(uint32_t)job.slot;*pixels=NULL;
 int result=job.error[0]?-1:job.no_picture?2:1;snprintf(error,capacity,"%s",job.error);
 if(result==1){
  frames[job.slot].leased=true;*pixels=frames[job.slot].pixels;
#ifdef UVM_VIDEO_OPENH264
  if(job.h264&&!job.length)result=3;
#endif
 }
 uint8_t *data=job.data;memset(&job,0,sizeof(job));portEXIT_CRITICAL(&mux);free(data);return result;
}
void uvm_video_release(uint32_t slot){if(slot>=2)return;portENTER_CRITICAL(&mux);frames[slot].leased=false;portEXIT_CRITICAL(&mux);retire_free_frames();if(worker)xTaskNotifyGive(worker);}
void uvm_video_cancel(uint64_t token){
 portENTER_CRITICAL(&mux);
 if(job.token==token){
  job.cancelled=true;
#ifdef UVM_VIDEO_H264
  if(job.h264)reset_decoder=true;
#endif
 }
 portEXIT_CRITICAL(&mux);
 if(worker)xTaskNotifyGive(worker);
}
int uvm_video_shutdown(void){
 portENTER_CRITICAL(&mux);
 stopping=true;
 if(job.token)job.cancelled=true;
#ifdef UVM_VIDEO_H264
 reset_decoder=true;
#endif
 bool ready=!job.token;
 portEXIT_CRITICAL(&mux);
 if(worker)xTaskNotifyGive(worker);
 return ready?1:0;
}
int uvm_video_ready(void){portENTER_CRITICAL(&mux);bool ready=!job.token;portEXIT_CRITICAL(&mux);return ready?1:0;}
