/* SilicTS bounded asynchronous PCM service. Project license not selected.
 * One native worker owns the codec and channels. It never accesses VM values.
 * Payloads are copied once at submit, with at most eight 4096-byte requests. */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_timer.h"
#include "uvm_audio.h"
#include "uvm_audio_driver.h"
#include "uvm_audio_config.h"
#define AUDIO_JOBS 8
#define AUDIO_CHUNK 4096
#define AUDIO_HANDLE 18
#define AUDIO_IO_SLICE_MS 20

typedef enum { AUDIO_OPEN, AUDIO_READ, AUDIO_WRITE, AUDIO_VOLUME, AUDIO_CLOSE } audio_operation;
typedef struct {
    uint64_t token, created_handle;
    audio_operation operation;
    uvm_native_arguments *arguments;
    uint8_t *input, *output;
    size_t input_length, output_length;
    bool busy, done, delivered, cancelled, acknowledged, abort_io;
    int kind;
    double number;
    char error[160];
} audio_job;
static audio_job *jobs[AUDIO_JOBS];
static portMUX_TYPE audio_mux=portMUX_INITIALIZER_UNLOCKED;
static TaskHandle_t worker;
static bool stopping, cleanup_failed;
static uint64_t generation=1, next_handle=1, handle;
static uvm_audio_device *device;
static const uvm_audio_driver *driver;
static bool integer(double n,double lo,double hi){return isfinite(n)&&floor(n)==n&&n>=lo&&n<=hi;}
static double number(audio_job *j,int index){return uvm_native_number(uvm_native_arg(j->arguments,index));}
static void fail(audio_job *j,const char *code,const char *message){
    free(j->output);j->output=NULL;j->output_length=0;j->kind=5;
    snprintf(j->error,sizeof(j->error),"%s: %s",code,message);
}
static void fail_driver(audio_job *j,esp_err_t error,const char *operation){
    char detail[120];snprintf(detail,sizeof(detail),"%s (%s)",operation,esp_err_to_name(error));
    fail(j,error==ESP_ERR_NO_MEM?"ENOMEM":error==ESP_ERR_TIMEOUT?"ETIMEDOUT":error==ESP_ERR_NOT_SUPPORTED?"ENOTSUP":"EIO",detail);
}
static bool cancelled(audio_job *j){
    portENTER_CRITICAL(&audio_mux);bool value=j->cancelled||j->abort_io||stopping;portEXIT_CRITICAL(&audio_mux);return value;
}
static bool valid_handle(audio_job *j){
    const uvm_native_handle *h=uvm_native_handle_arg(uvm_native_arg(j->arguments,0));
    if(!h || h->kind!=AUDIO_HANDLE || h->generation!=generation || !h->id || h->id!=handle || !device){
        fail(j,"EBADF","audio handle is closed or belongs to an earlier mount");return false;
    }
    return true;
}
static void transfer(audio_job *j,bool writing){
    if(!valid_handle(j))return;
    double count=writing?(double)j->input_length:number(j,1),timeout=number(j,2);
    if(!integer(count,writing?0:2,AUDIO_CHUNK)||((size_t)count&1)||!integer(timeout,0,60000) ||
       (writing && (!uvm_native_arg(j->arguments,1)||uvm_native_arg(j->arguments,1)->tag!=UVM_NATIVE_BUFFER))){
        fail(j,"EINVAL","audio requires even PCM byte counts up to 4096 and timeout 0..60000 ms");return;
    }
    size_t wanted=(size_t)count,done=0;
    if(!writing){j->output=malloc(wanted);if(!j->output){fail(j,"ENOMEM","PCM read allocation failed");return;}}
    int64_t deadline=esp_timer_get_time()+(int64_t)timeout*1000;
    do {
        if(cancelled(j)){fail(j,"ECANCELED","audio operation was cancelled");return;}
        if(done==wanted)break;
        int64_t left=deadline-esp_timer_get_time();
        uint32_t wait=left<=0?0:(uint32_t)((left+999)/1000);
        if(wait>AUDIO_IO_SLICE_MS)wait=AUDIO_IO_SLICE_MS;
        size_t actual=0;
        esp_err_t status=writing?driver->write(device,j->input+done,wanted-done,&actual,wait)
            :driver->read(device,j->output+done,wanted-done,&actual,wait);
        if(actual>wanted-done || (actual&1)){fail(j,"EIO","invalid PCM transfer count from driver");return;}
        done+=actual;
        if(status!=ESP_OK && status!=ESP_ERR_TIMEOUT){fail_driver(j,status,writing?"PCM write failed":"PCM read failed");return;}
        if(done==wanted || esp_timer_get_time()>=deadline)break;
        if(!actual)vTaskDelay(1);
    }while(true);
    if(cancelled(j)){fail(j,"ECANCELED","audio operation was cancelled");return;}
    if(!done && wanted){fail(j,"ETIMEDOUT","audio transfer timed out without progress");return;}
    if(writing){j->kind=1;j->number=(double)done;}else{j->kind=3;j->output_length=done;}
}
static void execute(audio_job *j){
    if(cancelled(j)){fail(j,"ECANCELED","audio operation was cancelled");return;}
    if(j->operation==AUDIO_OPEN){
        double rate=number(j,0),channels=number(j,1),volume=number(j,2);
        if(!integer(rate,8000,48000)||(rate!=8000&&rate!=16000&&rate!=32000&&rate!=44100&&rate!=48000)||
           channels!=1||!integer(volume,0,100)){fail(j,"EINVAL","audio supports mono S16LE at 8000,16000,32000,44100,48000 Hz and volume 0..100");return;}
        if(device){fail(j,"EBUSY","audio device is already open");return;}
        if(next_handle==UINT64_MAX){fail(j,"EOVERFLOW","audio handle identity exhausted");return;}
        esp_err_t status=driver->open(&uvm_audio_board,(uint32_t)rate,1,(uint32_t)volume,&device);
        if(status!=ESP_OK){fail_driver(j,status,"audio open failed");return;}
        handle=next_handle++;j->created_handle=handle;
        j->output=malloc(UVM_NATIVE_HANDLE_BYTES);
        if(!j->output){fail(j,"ENOMEM","audio handle allocation failed");return;}
        uvm_native_encode_handle(j->output,AUDIO_HANDLE,handle,generation);j->output_length=UVM_NATIVE_HANDLE_BYTES;j->kind=4;
    } else if(j->operation==AUDIO_READ || j->operation==AUDIO_WRITE)transfer(j,j->operation==AUDIO_WRITE);
    else if(valid_handle(j)){
        esp_err_t status;
        if(j->operation==AUDIO_CLOSE){status=driver->close(&device);if(status==ESP_OK)handle=0;}
        else{double volume=number(j,1);if(!integer(volume,0,100)){fail(j,"EINVAL","volume must be an integer in 0..100");return;}status=driver->volume(device,(uint32_t)volume);}
        if(status!=ESP_OK)fail_driver(j,status,j->operation==AUDIO_CLOSE?"audio close failed":"audio volume failed");
    }
}
static void free_job(audio_job *j){free(j->arguments);free(j->output);free(j);}
static void rollback(audio_job *j){
    if(j->created_handle && j->created_handle==handle){
        if(driver->close(&device)==ESP_OK)handle=0;
        else {portENTER_CRITICAL(&audio_mux);cleanup_failed=true;portEXIT_CRITICAL(&audio_mux);}
    }
}
static bool cleanup(void){
    if(device && driver->close(&device)!=ESP_OK)return false;
    handle=0;if(generation==UINT64_MAX)return false;generation++;return true;
}
/* Worker-only step is separated so tests can drive queue ownership without OS
 * timing or physical audio. All pointer publication occurs under audio_mux. */
static bool worker_step(void){
    bool active=false;
    for(int n=0;n<AUDIO_JOBS;n++){
        portENTER_CRITICAL(&audio_mux);audio_job *j=jobs[n];
        bool discard=j&&(j->cancelled||j->acknowledged)&&!j->busy;
        if(discard)jobs[n]=NULL;
        portEXIT_CRITICAL(&audio_mux);
        if(discard){if(!j->acknowledged)rollback(j);free_job(j);active=true;}
    }
    audio_job *next=NULL;
    portENTER_CRITICAL(&audio_mux);
    for(int n=0;n<AUDIO_JOBS;n++){audio_job *j=jobs[n];if(j&&!j->done&&!j->cancelled&&!j->acknowledged&&(!next||j->token<next->token))next=j;}
    if(next)next->busy=true;
    portEXIT_CRITICAL(&audio_mux);
    if(next){execute(next);if(next->kind==5){rollback(next);next->created_handle=0;}
        portENTER_CRITICAL(&audio_mux);next->busy=false;next->done=true;portEXIT_CRITICAL(&audio_mux);active=true;}
    portENTER_CRITICAL(&audio_mux);bool stop=stopping,empty=true;for(int n=0;n<AUDIO_JOBS;n++)if(jobs[n])empty=false;portEXIT_CRITICAL(&audio_mux);
    if(stop&&empty){bool complete=cleanup();portENTER_CRITICAL(&audio_mux);stopping=!complete;cleanup_failed=!complete;portEXIT_CRITICAL(&audio_mux);}
    return active;
}
static void worker_loop(void *unused){
    (void)unused;
    for(;;){if(worker_step())taskYIELD();else ulTaskNotifyTake(pdTRUE,portMAX_DELAY);}
}
static bool parse_operation(const uint8_t *name,audio_operation *operation,uint32_t *count){
    if(!name)return false;
    const char *names[]={"silicts.audio.open","silicts.audio.read","silicts.audio.write","silicts.audio.volume","silicts.audio.close"};
    const uint32_t counts[]={3,3,3,2,1};
    for(int n=0;n<5;n++)if(!strcmp((const char *)name,names[n])){*operation=(audio_operation)n;*count=counts[n];return true;}
    return false;
}
int uvm_audio_submit(uint64_t token,const uint8_t *name,const uvm_native_argument *arguments,uint32_t count){
    audio_operation operation;uint32_t required;
    if(!token||!parse_operation(name,&operation,&required)||count!=required)return -1;
    if(!driver)driver=UVM_AUDIO_SELECTED_DRIVER();
    if(!driver)return -1;
    if(!worker&&xTaskCreate(worker_loop,"silicts-audio",6144,NULL,5,&worker)!=pdPASS)return -1;
    audio_job *j=calloc(1,sizeof(*j));if(!j)return -1;j->token=token;j->operation=operation;
    j->arguments=uvm_native_copy_arguments(arguments,count,0,0,malloc,&j->input,&j->input_length);
    if(!j->arguments){free_job(j);return -1;}
    bool stored=false;portENTER_CRITICAL(&audio_mux);
    if(!stopping&&!cleanup_failed){
        bool duplicate=false;for(int n=0;n<AUDIO_JOBS;n++)if(jobs[n]&&jobs[n]->token==token)duplicate=true;
        if(!duplicate)for(int n=0;n<AUDIO_JOBS;n++)if(!jobs[n]){jobs[n]=j;stored=true;break;}
        if(stored&&operation==AUDIO_CLOSE){
            const uvm_native_handle *closing=uvm_native_handle_arg(uvm_native_arg(j->arguments,0));
            if(closing)for(int n=0;n<AUDIO_JOBS;n++){
                audio_job *other=jobs[n];if(!other||(other->operation!=AUDIO_READ&&other->operation!=AUDIO_WRITE))continue;
                const uvm_native_handle *h=uvm_native_handle_arg(uvm_native_arg(other->arguments,0));
                if(h&&h->kind==closing->kind&&h->id==closing->id&&h->generation==closing->generation)other->abort_io=true;
            }
        }
    }
    portEXIT_CRITICAL(&audio_mux);
    if(!stored)free_job(j);else xTaskNotifyGive(worker);return stored?0:-1;
}
void uvm_audio_cancel(uint64_t token){portENTER_CRITICAL(&audio_mux);for(int n=0;n<AUDIO_JOBS;n++)if(jobs[n]&&jobs[n]->token==token)jobs[n]->cancelled=true;portEXIT_CRITICAL(&audio_mux);if(worker)xTaskNotifyGive(worker);}
void uvm_audio_acknowledge(uint64_t token){portENTER_CRITICAL(&audio_mux);for(int n=0;n<AUDIO_JOBS;n++)if(jobs[n]&&jobs[n]->token==token)jobs[n]->acknowledged=true;portEXIT_CRITICAL(&audio_mux);if(worker)xTaskNotifyGive(worker);}
uint32_t uvm_audio_completion_size(void){
    audio_job *selected=NULL;uint32_t size=0;
    portENTER_CRITICAL(&audio_mux);
    for(int n=0;n<AUDIO_JOBS;n++){audio_job *j=jobs[n];if(j&&j->done&&!j->delivered&&!j->cancelled&&!j->acknowledged&&(!selected||j->token<selected->token))selected=j;}
    if(selected)size=1+(uint32_t)(selected->kind==5?strlen(selected->error):selected->output_length);
    portEXIT_CRITICAL(&audio_mux);return size;
}
int uvm_audio_next(uint64_t *token,int *kind,double *number,uint8_t *bytes,uint32_t capacity,uint32_t *length){
    if(!token||!kind||!number||!bytes||!length)return -1;
    audio_job *selected=NULL;
    portENTER_CRITICAL(&audio_mux);
    for(int n=0;n<AUDIO_JOBS;n++){audio_job *j=jobs[n];if(j&&j->done&&!j->delivered&&!j->cancelled&&!j->acknowledged&&(!selected||j->token<selected->token))selected=j;}
    if(selected)selected->delivered=true;
    portEXIT_CRITICAL(&audio_mux);
    if(!selected)return 0;
    /* Owner-task API: only this task can cancel/acknowledge after next returns.
     * A delivered result stays allocated until that explicit acknowledgement. */
    const void *source=selected->kind==5?(const void *)selected->error:selected->output;
    size_t size=selected->kind==5?strlen(selected->error):selected->output_length;
    if(size>capacity)return -1;
    *token=selected->token;*kind=selected->kind;*number=selected->number;*length=(uint32_t)size;
    if(size)memcpy(bytes,source,size);
    /* A retry now owns its Rust completion copy. Keep only the small job/handle
     * rollback record until acknowledgement, rather than retaining PCM twice. */
    free(selected->arguments);selected->arguments=NULL;selected->input=NULL;
    free(selected->output);selected->output=NULL;selected->output_length=0;
    return 1;
}
int uvm_audio_ready(void){portENTER_CRITICAL(&audio_mux);bool ready=!stopping&&!cleanup_failed;portEXIT_CRITICAL(&audio_mux);return ready?1:0;}
int uvm_audio_shutdown(void){
    if(!worker)return 0;
    portENTER_CRITICAL(&audio_mux);stopping=true;for(int n=0;n<AUDIO_JOBS;n++)if(jobs[n])jobs[n]->cancelled=true;portEXIT_CRITICAL(&audio_mux);
    xTaskNotifyGive(worker);int64_t until=esp_timer_get_time()+5000000;
    while(!uvm_audio_ready()&&esp_timer_get_time()<until)vTaskDelay(pdMS_TO_TICKS(5));
    return uvm_audio_ready()?0:-1;
}
