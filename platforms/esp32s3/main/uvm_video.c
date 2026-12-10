/* SilicTS bounded JPEG decode worker. Native pixels never enter the VM heap.
 * One encoded request and two RGB565 frame buffers; the UI owner leases a frame
 * while decoding may use the other. All LVGL calls remain on that owner task.
 * Project license not selected. */
#include "uvm_video.h"
#include "uvm_owner_events.h"
#include "esp_jpeg_dec.h"
#include "esp_heap_caps.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#define JPEG_LIMIT 61440
#define PIXEL_LIMIT 153600
static portMUX_TYPE mux=portMUX_INITIALIZER_UNLOCKED;
static TaskHandle_t worker;
typedef struct { uint8_t *pixels;size_t capacity;bool leased,busy; } frame_slot;
static frame_slot frames[2];
static struct {uint64_t token;uint32_t widget,width,height;uint8_t *data;size_t length;bool busy,done,cancelled;int slot;char error[128];} job;
static bool stopping;
static void retire_free_frames(void){
 void *release[2]={0};portENTER_CRITICAL(&mux);
 if(stopping)for(int i=0;i<2;i++)if(!frames[i].busy&&!frames[i].leased){release[i]=frames[i].pixels;frames[i].pixels=NULL;frames[i].capacity=0;}
 portEXIT_CRITICAL(&mux);for(int i=0;i<2;i++)heap_caps_free(release[i]);
}
/* Check bounded baseline dimensions before entering the vendor parser. APP/COM
 * payloads are length-delimited, not scanned for false SOF/EOI marker bytes. */
static bool header(const uint8_t *p,size_t n,uint32_t width,uint32_t height){
 if(n<4||n>JPEG_LIMIT||p[0]!=255||p[1]!=216||p[n-2]!=255||p[n-1]!=217)return false;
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
/* Single step keeps lifecycle tests independent of scheduling. */
static void worker_step(void){
  portENTER_CRITICAL(&mux);bool run=job.token&&!job.busy&&!job.done&&!job.cancelled&&!stopping;int index=-1;
  if(run){for(int i=0;i<2;i++)if(!frames[i].leased&&!frames[i].busy){index=i;break;}if(index>=0){job.busy=true;frames[index].busy=true;}}
  bool discard=job.token&&!job.busy&&(job.cancelled||stopping);uint8_t *discarded=NULL;
  if(discard){discarded=job.data;memset(&job,0,sizeof(job));}
  portEXIT_CRITICAL(&mux);free(discarded);
  if(!run||index<0){retire_free_frames();return;}
  frame_slot *frame=&frames[index];size_t required=(size_t)job.width*job.height*2;char error[128]={0};
  if(!header(job.data,job.length,job.width,job.height))snprintf(error,sizeof(error),"EINVAL: expected a complete baseline JPEG matching Video dimensions");
  else {
   if(frame->capacity<required){heap_caps_free(frame->pixels);frame->pixels=heap_caps_aligned_alloc(16,required,MALLOC_CAP_SPIRAM|MALLOC_CAP_8BIT);frame->capacity=frame->pixels?required:0;}
   if(!frame->pixels)snprintf(error,sizeof(error),"ENOMEM: JPEG frame allocation failed");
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
  }
  portENTER_CRITICAL(&mux);frame->busy=false;job.busy=false;job.done=true;job.slot=index;memcpy(job.error,error,sizeof(error));bool cancel=job.cancelled||stopping;discarded=NULL;
  if(cancel){discarded=job.data;memset(&job,0,sizeof(job));}
  portEXIT_CRITICAL(&mux);free(discarded);retire_free_frames();
  /* The owner presents the frame and settles the decode now. */
  if(!cancel)uvm_owner_notify();
}
static void loop(void *unused){(void)unused;for(;;){ulTaskNotifyTake(pdTRUE,portMAX_DELAY);worker_step();}}
int uvm_video_prepare(void){if(worker)return 0;return xTaskCreate(loop,"silicts-jpeg",8192,NULL,3,&worker)==pdPASS?0:-1;}
int uvm_video_submit(uint64_t token,uint32_t widget,uint32_t width,uint32_t height,const uint8_t *jpeg,uint32_t length){
 if(!token||widget>=4096||!width||width>640||!height||height>480||width*height>PIXEL_LIMIT||!jpeg||length<4||length>JPEG_LIMIT||uvm_video_prepare())return -1;
 uint8_t *copy=heap_caps_malloc(length,MALLOC_CAP_SPIRAM|MALLOC_CAP_8BIT);if(!copy)return -1;memcpy(copy,jpeg,length);
 portENTER_CRITICAL(&mux);bool available=!job.token; if(available){stopping=false;job.token=token;job.widget=widget;job.width=width;job.height=height;job.data=copy;job.length=length;}
 portEXIT_CRITICAL(&mux);if(!available){free(copy);return -1;}xTaskNotifyGive(worker);return 0;
}
int uvm_video_take(uint64_t *token,uint32_t *widget,uint32_t *width,uint32_t *height,const uint8_t **pixels,uint32_t *slot,char *error,size_t capacity){
 if(!token||!widget||!width||!height||!pixels||!slot||!error||!capacity)return -1;
 portENTER_CRITICAL(&mux);if(!job.token||!job.done||job.cancelled){portEXIT_CRITICAL(&mux);return 0;}
 *token=job.token;*widget=job.widget;*width=job.width;*height=job.height;*slot=(uint32_t)job.slot;*pixels=NULL;
 int result=job.error[0]?-1:1;snprintf(error,capacity,"%s",job.error);
 if(result==1){frames[job.slot].leased=true;*pixels=frames[job.slot].pixels;}
 uint8_t *data=job.data;memset(&job,0,sizeof(job));portEXIT_CRITICAL(&mux);free(data);return result;
}
void uvm_video_release(uint32_t slot){if(slot>=2)return;portENTER_CRITICAL(&mux);frames[slot].leased=false;portEXIT_CRITICAL(&mux);retire_free_frames();if(worker)xTaskNotifyGive(worker);}
void uvm_video_cancel(uint64_t token){portENTER_CRITICAL(&mux);if(job.token==token)job.cancelled=true;portEXIT_CRITICAL(&mux);if(worker)xTaskNotifyGive(worker);}
int uvm_video_shutdown(void){portENTER_CRITICAL(&mux);stopping=true;if(job.token)job.cancelled=true;bool ready=!job.token;portEXIT_CRITICAL(&mux);if(worker)xTaskNotifyGive(worker);return ready?1:0;}
int uvm_video_ready(void){portENTER_CRITICAL(&mux);bool ready=!job.token;portEXIT_CRITICAL(&mux);return ready?1:0;}
