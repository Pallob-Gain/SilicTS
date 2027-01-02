/* SilicTS bounded asynchronous PCM service. Project license not selected.
 * One native worker owns the codec and channels. It never accesses VM values.
 * Payloads are copied once at submit, with at most eight 4096-byte requests. */
#include "uvm_owner.h"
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
#if UVM_AUDIO_DECODE
#include "uvm_audio_decode.h"
#endif
#define AUDIO_JOBS 8
#define AUDIO_CHUNK 4096
#define AUDIO_HANDLE 18
#define AUDIO_IO_SLICE_MS 20

/* Codes follow AUDIO_OPERATIONS in platforms/esp-idf/src/audio.rs (index + 1). */
typedef enum { AUDIO_OPEN=1, AUDIO_READ, AUDIO_WRITE, AUDIO_VOLUME, AUDIO_CLOSE, AUDIO_DRAIN, AUDIO_GAIN, AUDIO_MP3_OPEN, AUDIO_AAC_OPEN, AUDIO_ENCODED_WRITE, AUDIO_ENCODED_FINISH, AUDIO_ENCODED_INFO, AUDIO_ENCODED_PAUSE, AUDIO_STREAM_OPEN, AUDIO_OPERATION_END } audio_operation;
/* The generated header names operations, not numeric ordinals. The standalone
 * driver harness without a package exercises the full operation set. */
#ifndef UVM_AUDIO_OPERATIONS
#define UVM_AUDIO_OPERATIONS UINT32_MAX
#endif
_Static_assert(AUDIO_OPERATION_END <= 32, "Audio operation mask is too small");
#define AUDIO_USES(op) ((UVM_AUDIO_OPERATIONS & (1u << (op))) != 0)
#if UVM_AUDIO_OMIT_CAPTURE
_Static_assert(!AUDIO_USES(AUDIO_READ), "Selected audio read requires capture support");
#endif
#if UVM_AUDIO_OMIT_GAIN
_Static_assert(!AUDIO_USES(AUDIO_GAIN), "Selected audio gain requires driver gain support");
#endif
#define AUDIO_IS(job,op) (AUDIO_USES(op) && (job)->operation == (op))
#define AUDIO_PCM (AUDIO_USES(AUDIO_OPEN) || AUDIO_USES(AUDIO_STREAM_OPEN))
typedef struct {
    uint64_t token, created_handle;
    audio_operation operation;
    uvm_native_arguments *arguments;
    uint8_t *input, *output;
    size_t input_length, output_length;
    bool busy, done, delivered, cancelled, acknowledged, abort_io;
    int kind;
#if UVM_AUDIO_DECODE || UVM_AUDIO_STREAM
    bool started,deferred;
    int64_t deadline;
#endif
#if UVM_AUDIO_DECODE
    int64_t retry_at;
    size_t progress;
#endif
    double number;
    char error[160];
} audio_job;
static audio_job *jobs[AUDIO_JOBS];
static portMUX_TYPE audio_mux=portMUX_INITIALIZER_UNLOCKED;
static TaskHandle_t worker;
static bool stopping, cleanup_failed;
static uint64_t generation=1, next_handle=1, handle;
static uvm_audio_device *device;
#if UVM_AUDIO_DECODE
static uvm_audio_decoder *decoder;
#endif
static bool device_opened(void){
#if UVM_AUDIO_DECODE
    if(decoder)return true;
#endif
    return AUDIO_PCM && device!=NULL;
}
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
    if(!h || h->kind!=AUDIO_HANDLE || h->generation!=generation || !h->id || h->id!=handle || !device_opened()){
        fail(j,"EBADF","audio handle is closed or belongs to an earlier mount");return false;
    }
    return true;
}
#if UVM_AUDIO_STREAM
/* Worker-owned PCM queue. The VM may be busy receiving/parsing a reply or
 * painting a frame while I2S continues consuming this bounded lead. Only
 * full descriptors go to DMA, including a zero-padded final descriptor. */
#define STREAM_BYTES (2 * AUDIO_CHUNK)
typedef struct {
    uint8_t bytes[STREAM_BYTES];
    size_t head, used, sent;
    int64_t stall_deadline;
    uint32_t last_misses, missed;
    bool playing, draining;
    esp_err_t error;
} pcm_stream;
static pcm_stream *pcm;

/* Perform at most one bounded I2S wait before checking for volume or close.
 * On a short write, the descriptor stays reserved until its suffix is sent. */
static bool pump_stream(bool flush, uint32_t wait){
    if(!pcm || !pcm->used || pcm->error)return false;
    const size_t block=driver->playback_block_bytes;
    if(pcm->used<block){
        /* Packet boundaries are unrelated to descriptor boundaries. An idle
         * producer can still have several descriptors playing. Only an
         * explicit drain or transition to capture may pad the final one. */
        if(!flush)return false;
        memset(pcm->bytes+pcm->head+pcm->used,0,block-pcm->used);
        pcm->used=block;
    }
    int64_t now=esp_timer_get_time();
    if(!pcm->stall_deadline)pcm->stall_deadline=now+1000000;
    size_t actual=0, wanted=block-pcm->sent;
    esp_err_t rc=driver->write(device,pcm->bytes+pcm->head+pcm->sent,wanted,&actual,wait);
    if(actual>wanted || (actual&1)){pcm->error=ESP_FAIL;return false;}
    if(rc!=ESP_OK && rc!=ESP_ERR_TIMEOUT){pcm->error=rc;return false;}
    if(!actual){
        if(esp_timer_get_time()>=pcm->stall_deadline){pcm->error=ESP_ERR_TIMEOUT;return false;}
        if(esp_timer_get_time()-now<1000 && wait)vTaskDelay(1);
        return true;
    }
    pcm->stall_deadline=0;
    pcm->sent+=actual;
    if(pcm->sent==block){
        pcm->sent=0;
        pcm->head=(pcm->head+block)%STREAM_BYTES;
        pcm->used-=block;
        if(!pcm->draining && driver->playback_misses){
            uint32_t misses=driver->playback_misses(device);
            if(pcm->playing)pcm->missed+=misses-pcm->last_misses;
            pcm->playing=true;
            pcm->last_misses=misses;
        }
    }
    return true;
}
static bool stream_ok(audio_job *j){
    if(!pcm->error)return true;
    fail_driver(j,pcm->error,"queued PCM output failed");
    return false;
}
static uint32_t stream_wait(int64_t left){
    return left<=0?0:left>AUDIO_IO_SLICE_MS*1000?AUDIO_IO_SLICE_MS:(uint32_t)((left+999)/1000);
}
static void stream_write(audio_job *j, size_t count, int64_t deadline){
    if(!j->started){j->deadline=deadline;j->started=true;}
    if(!stream_ok(j))return;
    if(count>STREAM_BYTES-pcm->used){
        pump_stream(false,stream_wait(j->deadline-esp_timer_get_time()));
        if(!stream_ok(j))return;
        if(count>STREAM_BYTES-pcm->used){
            if(esp_timer_get_time()>=j->deadline)fail(j,"ETIMEDOUT","PCM queue is full");
            else j->deferred=true;
            return;
        }
    }
    if(cancelled(j)){fail(j,"ECANCELED","PCM write was cancelled");return;}
    if(count){
        size_t tail=(pcm->head+pcm->used)%STREAM_BYTES;
        size_t first=count<STREAM_BYTES-tail?count:STREAM_BYTES-tail;
        memcpy(pcm->bytes+tail,j->input,first);
        if(count>first)memcpy(pcm->bytes,j->input+first,count-first);
        pcm->used+=count;
    }
    j->kind=1;j->number=(double)count;
}
static bool flush_stream(audio_job *j, int64_t deadline){
    if(!pcm)return true;
    while(pcm->used && stream_ok(j)){
        if(cancelled(j)){fail(j,"ECANCELED","PCM flush was cancelled");return false;}
        int64_t left=deadline-esp_timer_get_time();
        if(left<=0){fail(j,"ETIMEDOUT","PCM flush timed out");return false;}
        pump_stream(true,stream_wait(left));
    }
    return !pcm->error;
}
#endif
static void transfer(audio_job *j){
    if(!valid_handle(j))return;
#if UVM_AUDIO_DECODE
    if(decoder){fail(j,"EINVAL","PCM operation used with a compressed audio handle");return;}
#endif
    /* A single-direction package folds the other direction out of the loop. */
    const bool writing=!AUDIO_USES(AUDIO_READ) || AUDIO_IS(j,AUDIO_WRITE);
    double count=writing?(double)j->input_length:number(j,1),timeout=number(j,2);
    if(!integer(count,writing?0:2,AUDIO_CHUNK)||((size_t)count&1)||!integer(timeout,0,60000) ||
       (writing && (!uvm_native_arg(j->arguments,1)||uvm_native_arg(j->arguments,1)->tag!=UVM_NATIVE_BUFFER))){
        fail(j,"EINVAL","audio requires even PCM byte counts up to 4096 and timeout 0..60000 ms");return;
    }
    size_t wanted=(size_t)count,done=0;
    if(!writing){j->output=malloc(wanted);if(!j->output){fail(j,"ENOMEM","PCM read allocation failed");return;}}
    int64_t deadline=esp_timer_get_time()+(int64_t)timeout*1000;
#if UVM_AUDIO_STREAM
    if(pcm && writing){stream_write(j,wanted,deadline);return;}
    if(pcm){
        if(!flush_stream(j,deadline))return;
        pcm->playing=false; /* Microphone time is not a TX underrun. */
    }
#endif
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
static void drain(audio_job *j){
    if(!valid_handle(j))return;
#if UVM_AUDIO_DECODE
    if(decoder){fail(j,"EINVAL","Use encoded.finish for compressed audio");return;}
#endif
    double timeout=number(j,1);
    if(!integer(timeout,1,60000)){fail(j,"EINVAL","audio drain timeout must be 1..60000 ms");return;}
    if(!driver->playback_capacity){fail(j,"ENOTSUP","audio driver does not support playback drain");return;}
    size_t remaining=0;
    esp_err_t status=driver->playback_capacity(device,&remaining);
    if(status!=ESP_OK){fail_driver(j,status,"audio drain failed");return;}
    if(!remaining || remaining>65536 || (remaining&1)){fail(j,"EIO","invalid playback DMA capacity");return;}
    /* Appending one complete physical ring of silence waits for every earlier
     * PCM descriptor to retire. No guessed playback delay or VM-sized buffer. */
    const uint8_t silence[256]={0};
    int64_t deadline=esp_timer_get_time()+(int64_t)timeout*1000;
#if UVM_AUDIO_STREAM
    if(pcm){
        if(!flush_stream(j,deadline))return;
        if(pcm->missed)printf("console.warn: PCM TX missed %lu descriptor refills during playback\n",(unsigned long)pcm->missed);
        pcm->playing=false;pcm->missed=0;
        /* Keep descriptor alignment even if drain times out mid-write. */
        if(remaining%driver->playback_block_bytes){fail(j,"EIO","unaligned playback capacity");return;}
        while(remaining){
            size_t batch=remaining<STREAM_BYTES?remaining:STREAM_BYTES;
            memset(pcm->bytes,0,batch);
            pcm->head=0;pcm->used=batch;
            pcm->draining=true;
            bool ok=flush_stream(j,deadline);
            pcm->draining=false;
            if(!ok){
                /* Only a partly submitted descriptor must still be finished.
                 * Discard untouched silence, including on timeout. */
                pcm->used=pcm->sent?driver->playback_block_bytes:0;
                pcm->stall_deadline=0;
                return;
            }
            remaining-=batch;
        }
        return;
    }
#endif
    while(remaining){
        if(cancelled(j)){fail(j,"ECANCELED","audio drain was cancelled");return;}
        int64_t left=deadline-esp_timer_get_time();
        if(left<=0){fail(j,"ETIMEDOUT","audio drain timed out");return;}
        uint32_t wait=(uint32_t)((left+999)/1000);
        if(wait>AUDIO_IO_SLICE_MS)wait=AUDIO_IO_SLICE_MS;
        size_t wanted=remaining<sizeof(silence)?remaining:sizeof(silence),actual=0;
        status=driver->write(device,silence,wanted,&actual,wait);
        if(actual>wanted || (actual&1)){fail(j,"EIO","invalid PCM drain count from driver");return;}
        if(status!=ESP_OK && status!=ESP_ERR_TIMEOUT){fail_driver(j,status,"audio drain failed");return;}
        remaining-=actual;
        if(!actual)vTaskDelay(1);
    }
    if(cancelled(j))fail(j,"ECANCELED","audio drain was cancelled");
}
static esp_err_t close_device(void){
#if UVM_AUDIO_DECODE
    if(decoder)return uvm_audio_decode_close(&decoder);
#endif
    esp_err_t status=AUDIO_PCM && device?driver->close(&device):ESP_OK;
#if UVM_AUDIO_STREAM
    if(status==ESP_OK){free(pcm);pcm=NULL;}
#endif
    return status;
}
/* An interrupted open may still own clocks or DMA after its cleanup failed.
 * A handle was never issued. Retry cleanup only on a new open, on the same
 * worker, and never steal a live handle or reuse a partially closed device. */
static bool can_open(audio_job *j){
    if(!device_opened())return true;
    if(handle){fail(j,"EBUSY","audio device is already open");return false;}
    esp_err_t status=close_device();
    if(status==ESP_OK)return true;
    fail_driver(j,status,"Previous audio open could not be cleaned up");
    return false;
}
#if UVM_AUDIO_DECODE
static bool decoder_cancel(void *context){return cancelled((audio_job *)context);}
static void encoded_operation(audio_job *j){
    if(!valid_handle(j))return;
    if(!decoder){fail(j,"EINVAL","Compressed operation used with a PCM handle");return;}
    esp_err_t status=ESP_OK;
    if(AUDIO_IS(j,AUDIO_ENCODED_INFO)){
        j->output=malloc(sizeof(uvm_audio_status));if(!j->output){fail(j,"ENOMEM","Audio status allocation failed");return;}
        status=uvm_audio_decode_snapshot(decoder,(uvm_audio_status *)j->output);
        if(status==ESP_OK){j->kind=6;j->output_length=sizeof(uvm_audio_status);}
    }else if(AUDIO_IS(j,AUDIO_ENCODED_PAUSE)){
        const uvm_native_argument *argument=uvm_native_arg(j->arguments,1);
        if(!argument || argument->tag!=UVM_NATIVE_BOOLEAN){fail(j,"EINVAL","Audio pause requires a boolean");return;}
        status=uvm_audio_decode_pause(decoder,argument->value.boolean,decoder_cancel,j);
    }else if(AUDIO_IS(j,AUDIO_ENCODED_WRITE) || AUDIO_IS(j,AUDIO_ENCODED_FINISH)){
        const bool writing=!AUDIO_USES(AUDIO_ENCODED_FINISH) || AUDIO_IS(j,AUDIO_ENCODED_WRITE);
        double timeout=number(j,writing?2:1);
        if(!integer(timeout,writing?0:1,60000) || (writing && (!uvm_native_arg(j->arguments,1) || uvm_native_arg(j->arguments,1)->tag!=UVM_NATIVE_BUFFER || j->input_length>AUDIO_CHUNK))){
            fail(j,"EINVAL","Encoded audio needs at most 4096 bytes and timeout 0..60000 ms");return;
        }
        if(!j->started){j->started=true;j->deadline=esp_timer_get_time()+(int64_t)timeout*1000;}
        if(writing){
            size_t actual=0;
            status=uvm_audio_decode_write(decoder,j->input+j->progress,j->input_length-j->progress,&actual,0,decoder_cancel,j);
            j->progress+=actual;
            if(status==ESP_OK && j->progress<j->input_length)status=ESP_ERR_TIMEOUT;
        }else status=uvm_audio_decode_finish(decoder,0,decoder_cancel,j);
        if(status==ESP_ERR_TIMEOUT && esp_timer_get_time()<j->deadline){
            /* Retry later, allowing pause/info/close to pass a full producer
             * ring or an EOF drain. Never block the control worker on playback. */
            j->deferred=true;j->retry_at=esp_timer_get_time()+1000;return;
        }
        if(writing && (status==ESP_OK || (status==ESP_ERR_TIMEOUT && j->progress))){j->kind=1;j->number=(double)j->progress;status=ESP_OK;}
    }
    if(cancelled(j))fail(j,"ECANCELED","Compressed audio operation was cancelled");
    else if(status!=ESP_OK)fail_driver(j,status,"Compressed audio operation failed");
}
#endif
static void execute(audio_job *j){
#if UVM_AUDIO_DECODE || UVM_AUDIO_STREAM
    j->deferred=false;
#endif
    if(cancelled(j)){fail(j,"ECANCELED","audio operation was cancelled");return;}
#if UVM_AUDIO_DECODE
    if(AUDIO_IS(j,AUDIO_MP3_OPEN) || AUDIO_IS(j,AUDIO_AAC_OPEN)){
        double volume=number(j,0);
        if(!integer(volume,0,100)){fail(j,"EINVAL","Volume must be an integer in 0..100");return;}
        if(!can_open(j))return;
        if(next_handle==UINT64_MAX){fail(j,"EOVERFLOW","Audio handle identity exhausted");return;}
        const bool mp3=!AUDIO_USES(AUDIO_AAC_OPEN) || AUDIO_IS(j,AUDIO_MP3_OPEN);
        esp_err_t status=uvm_audio_decode_open(mp3?UVM_AUDIO_FORMAT_MP3:UVM_AUDIO_FORMAT_AAC,driver,&uvm_audio_board,(unsigned)volume,&decoder);
        if(status!=ESP_OK){fail_driver(j,status,"Compressed audio open failed");return;}
        handle=next_handle++;j->created_handle=handle;j->output=malloc(UVM_NATIVE_HANDLE_BYTES);
        if(!j->output){fail(j,"ENOMEM","Audio handle allocation failed");return;}
        uvm_native_encode_handle(j->output,AUDIO_HANDLE,handle,generation);j->output_length=UVM_NATIVE_HANDLE_BYTES;j->kind=4;return;
    }
    if(j->operation>=AUDIO_ENCODED_WRITE && j->operation<=AUDIO_ENCODED_PAUSE){encoded_operation(j);return;}
#endif
    if(AUDIO_IS(j,AUDIO_OPEN) || AUDIO_IS(j,AUDIO_STREAM_OPEN)){
        double rate=number(j,0),channels=number(j,1),volume=number(j,2);
        if(!integer(rate,8000,48000)||(rate!=8000&&rate!=16000&&rate!=32000&&rate!=44100&&rate!=48000)||
           channels!=1||!integer(volume,0,100)){fail(j,"EINVAL","audio supports mono S16LE at 8000,16000,32000,44100,48000 Hz and volume 0..100");return;}
        if(!can_open(j))return;
        if(next_handle==UINT64_MAX){fail(j,"EOVERFLOW","audio handle identity exhausted");return;}
#if UVM_AUDIO_STREAM
        if(j->operation==AUDIO_STREAM_OPEN && (uvm_audio_board.data_out<0 || !driver->write ||
           !driver->playback_capacity || !driver->playback_block_bytes || driver->playback_block_bytes>AUDIO_CHUNK ||
           (driver->playback_block_bytes&1) || STREAM_BYTES%driver->playback_block_bytes)){
            fail(j,"ENOTSUP","audio driver does not support PCM streaming");return;
        }
#endif
        esp_err_t status=driver->open(&uvm_audio_board,(uint32_t)rate,1,(uint32_t)volume,&device);
        if(status!=ESP_OK){fail_driver(j,status,"audio open failed");return;}
        handle=next_handle++;j->created_handle=handle;
#if UVM_AUDIO_STREAM
        if(j->operation==AUDIO_STREAM_OPEN){
            pcm=calloc(1,sizeof(*pcm));
            if(!pcm){fail(j,"ENOMEM","PCM queue allocation failed");return;}
        }
#endif
        j->output=malloc(UVM_NATIVE_HANDLE_BYTES);
        if(!j->output){fail(j,"ENOMEM","audio handle allocation failed");return;}
        uvm_native_encode_handle(j->output,AUDIO_HANDLE,handle,generation);j->output_length=UVM_NATIVE_HANDLE_BYTES;j->kind=4;
    } else if(AUDIO_IS(j,AUDIO_READ) || AUDIO_IS(j,AUDIO_WRITE))transfer(j);
    else if(AUDIO_IS(j,AUDIO_DRAIN))drain(j);
    else if(valid_handle(j)){
        esp_err_t status;
        if(AUDIO_IS(j,AUDIO_CLOSE)){status=close_device();if(status==ESP_OK)handle=0;}
        else if(AUDIO_IS(j,AUDIO_GAIN)){double gain=number(j,1);if(!integer(gain,0,UVM_AUDIO_MAX_GAIN_DB)){fail(j,"EINVAL","output gain must be an integer in 0..24 dB");return;}
#if UVM_AUDIO_DECODE
            if(decoder){fail(j,"EINVAL","PCM operation used with a compressed audio handle");return;}
#endif
            status=driver->gain?driver->gain(device,(uint32_t)gain):ESP_ERR_NOT_SUPPORTED;}
        else if(AUDIO_IS(j,AUDIO_VOLUME)){double volume=number(j,1);if(!integer(volume,0,100)){fail(j,"EINVAL","volume must be an integer in 0..100");return;}
#if UVM_AUDIO_DECODE
            if(decoder)status=uvm_audio_decode_volume(decoder,(uint32_t)volume,decoder_cancel,j);else
#endif
            status=AUDIO_PCM?driver->volume(device,(uint32_t)volume):ESP_ERR_NOT_SUPPORTED;}
        else {fail(j,"ENOTSUP","unknown audio operation");return;}
        if(status!=ESP_OK)fail_driver(j,status,AUDIO_IS(j,AUDIO_CLOSE)?"audio close failed":AUDIO_IS(j,AUDIO_GAIN)?"audio gain failed":"audio volume failed");
    }
}
static void free_job(audio_job *j){free(j->arguments);free(j->output);free(j);}
static void rollback(audio_job *j){
    if(j->created_handle && j->created_handle==handle){
        if(close_device()==ESP_OK)handle=0;
        else {portENTER_CRITICAL(&audio_mux);cleanup_failed=true;portEXIT_CRITICAL(&audio_mux);}
    }
}
static bool cleanup(void){
    if(device_opened() && close_device()!=ESP_OK)return false;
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
    for(int n=0;n<AUDIO_JOBS;n++){audio_job *j=jobs[n];
#if UVM_AUDIO_DECODE
        if(j&&j->retry_at>esp_timer_get_time())continue;
        if(j&&(j->operation==AUDIO_ENCODED_WRITE||j->operation==AUDIO_ENCODED_FINISH)){
            bool prior=false;for(int k=0;k<AUDIO_JOBS;k++){audio_job *p=jobs[k];
                if(p&&p->token<j->token&&!p->done&&!p->cancelled&&!p->acknowledged&&(p->operation==AUDIO_ENCODED_WRITE||p->operation==AUDIO_ENCODED_FINISH)){prior=true;break;}
            }
            if(prior)continue;
        }
#endif
        if(j&&!j->done&&!j->cancelled&&!j->acknowledged&&(!next||j->token<next->token))next=j;
    }
#if UVM_AUDIO_STREAM
    /* A slider update may pass blocked writes, but never a lifecycle or
     * drain barrier. All codec calls still execute on this single worker. */
    if(pcm && next && next->operation==AUDIO_WRITE && !next->abort_io){
        audio_job *control=NULL;
        for(int n=0;n<AUDIO_JOBS;n++){
            audio_job *j=jobs[n];
            if(j && j->operation!=AUDIO_WRITE && !j->done && !j->cancelled && !j->acknowledged &&
               (!control || j->token<control->token))control=j;
        }
        if(control && control->operation==AUDIO_VOLUME)next=control;
    }
#endif
    if(next)next->busy=true;
    portEXIT_CRITICAL(&audio_mux);
    if(next){execute(next);if(next->kind==5){rollback(next);next->created_handle=0;}
        portENTER_CRITICAL(&audio_mux);next->busy=false;
#if UVM_AUDIO_DECODE || UVM_AUDIO_STREAM
        next->done=!next->deferred;
#else
        next->done=true;
#endif
        bool completed=next->done;portEXIT_CRITICAL(&audio_mux);if(completed)uvm_owner_notify();active=true;}
    portENTER_CRITICAL(&audio_mux);bool stop=stopping,empty=true;for(int n=0;n<AUDIO_JOBS;n++)if(jobs[n])empty=false;portEXIT_CRITICAL(&audio_mux);
#if UVM_AUDIO_STREAM
    if(!stop && !next && pump_stream(false,AUDIO_IO_SLICE_MS))active=true;
#endif
    if(stop&&empty){bool complete=cleanup();portENTER_CRITICAL(&audio_mux);stopping=!complete;cleanup_failed=!complete;portEXIT_CRITICAL(&audio_mux);}
    return active;
}
static void worker_loop(void *unused){
    (void)unused;
    for(;;){if(worker_step())taskYIELD();else{
        uint32_t wait=portMAX_DELAY;
#if UVM_AUDIO_DECODE
        portENTER_CRITICAL(&audio_mux);for(int n=0;n<AUDIO_JOBS;n++)if(jobs[n]&&jobs[n]->deferred)wait=1;portEXIT_CRITICAL(&audio_mux);
#endif
        ulTaskNotifyTake(pdTRUE,wait);
    }}
}
/* Unselected operations have zero arity and are rejected before starting the
 * worker, allocating memory or copying any payload. */
static bool parse_operation(uint32_t code,audio_operation *operation,uint32_t *count){
#define ARITY(op,n) [op]=AUDIO_USES(op)?(n):0
    static const uint8_t counts[AUDIO_OPERATION_END]={
        ARITY(AUDIO_OPEN,3), ARITY(AUDIO_READ,3), ARITY(AUDIO_WRITE,3),
        ARITY(AUDIO_VOLUME,2), ARITY(AUDIO_CLOSE,1), ARITY(AUDIO_DRAIN,2), ARITY(AUDIO_GAIN,2),
#if UVM_AUDIO_DECODE
#if UVM_AUDIO_MP3
        ARITY(AUDIO_MP3_OPEN,1),
#endif
#if UVM_AUDIO_AAC
        ARITY(AUDIO_AAC_OPEN,1),
#endif
        ARITY(AUDIO_ENCODED_WRITE,3), ARITY(AUDIO_ENCODED_FINISH,2),
        ARITY(AUDIO_ENCODED_INFO,1), ARITY(AUDIO_ENCODED_PAUSE,2),
#endif
#if UVM_AUDIO_STREAM
        ARITY(AUDIO_STREAM_OPEN,3),
#endif
    };
#undef ARITY
    if(code>=AUDIO_OPERATION_END || !counts[code])return false;
    *operation=(audio_operation)code;*count=counts[code];return true;
}
int uvm_audio_submit(uint64_t token,uint32_t code,const uvm_native_argument *arguments,uint32_t count){
    audio_operation operation;uint32_t required;
    if(!token||!parse_operation(code,&operation,&required)||count!=required)return -1;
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
                audio_job *other=jobs[n];if(!other||(other->operation!=AUDIO_READ&&other->operation!=AUDIO_WRITE&&other->operation!=AUDIO_DRAIN&&other->operation!=AUDIO_ENCODED_WRITE&&other->operation!=AUDIO_ENCODED_FINISH))continue;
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

/* Called before GUI/Wi-Fi setup so the I2S DMA ring and the selected decoder
 * stack are reserved while internal memory is free. PCM-only firmware has no
 * extra worker. A failed I2S reservation is not fatal: each open then
 * allocates its own channels, which can fail once Wi-Fi is running. */
int uvm_audio_prepare(void){
    if(!driver)driver=UVM_AUDIO_SELECTED_DRIVER();
    if(driver&&driver->reserve){
        esp_err_t error=driver->reserve(&uvm_audio_board);
        if(error!=ESP_OK)printf("SilicTS audio: I2S reservation failed (%s)\n",esp_err_to_name(error));
    }
#if UVM_AUDIO_DECODE
    return uvm_audio_decode_prepare();
#else
    return 0;
#endif
}
