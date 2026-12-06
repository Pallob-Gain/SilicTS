/* SilicTS selected native compressed playback. Project license not selected.
 * One native task owns parsing, decoding and I2S. The VM only supplies encoded
 * chunks and controls; no per-sample managed values or animation-gated refill.
 * A fixed encoded ring absorbs network/owner scheduling jitter. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "uvm_audio_decode.h"
#include "uvm_audio_frames.h"
#include "esp_audio_dec.h"
#if UVM_AUDIO_MP3
#include "esp_mp3_dec.h"
#endif
#if UVM_AUDIO_AAC
#include "esp_aac_dec.h"
#endif
#define ENCODED_CAPACITY (64u*1024u)
#define PREBUFFER_BYTES (16u*1024u)
#define PCM_CAPACITY 8192u
/* Selected ESP32-S3 MP3/AAC-LC probes used at most 2736 stack bytes.
 * 8 KiB retains 5456 bytes (>5 KiB) beyond that measured use, recovering
 * 4 KiB of scarce internal RAM for IRQ-driven touch. Revalidate this reserve
 * when codec versions or supported profiles change; it is not a vendor bound. */
#define DECODE_STACK_BYTES (8u*1024u)
#define IO_SLICE_MS 20u

struct uvm_audio_decoder {
    portMUX_TYPE mux;
    const uvm_audio_driver *driver;
    uvm_audio_config config;
    uvm_audio_device *device; /* Decoder task owns until done. */
    TaskHandle_t task;
    uint8_t *ring;
    size_t head,tail,used;
    unsigned format,volume,volume_seq,volume_ack,pause_seq,pause_ack;
    unsigned sample_rate,channels,stack_free,underruns,levels[8];
    uint64_t accepted,decoded,submitted;
    bool stop,done,initialized,eof,ended,paused,started,buffering;
    esp_err_t error;
    char detail[96];
};
static void set_error(uvm_audio_decoder *s,esp_err_t error,const char *detail){
    portENTER_CRITICAL(&s->mux);
    if(s->error==ESP_OK){s->error=error;snprintf(s->detail,sizeof(s->detail),"%s",detail);}
    portEXIT_CRITICAL(&s->mux);
}
static bool stopped(uvm_audio_decoder *s){portENTER_CRITICAL(&s->mux);bool stop=s->stop;portEXIT_CRITICAL(&s->mux);return stop;}
static void wake(uvm_audio_decoder *s){if(s->task)xTaskNotifyGive(s->task);}
static void tick(void){vTaskDelay(1);}
static size_t available(uvm_audio_decoder *s,bool *eof){
    portENTER_CRITICAL(&s->mux);size_t n=s->used;*eof=s->eof;portEXIT_CRITICAL(&s->mux);return n;
}
/* Single producer/single consumer. Copy outside the spinlock; used is published
 * only after the producer has copied, and retired only after consumer copying.
 * Thus neither side can overwrite the other side's reserved region. */
static void peek(uvm_audio_decoder *s,uint8_t *out,size_t n){
    size_t first=ENCODED_CAPACITY-s->tail;if(first>n)first=n;
    memcpy(out,s->ring+s->tail,first);if(n>first)memcpy(out+first,s->ring,n-first);
}
static void consume(uvm_audio_decoder *s,size_t n){
    portENTER_CRITICAL(&s->mux);s->tail=(s->tail+n)%ENCODED_CAPACITY;s->used-=n;portEXIT_CRITICAL(&s->mux);
}
static esp_audio_err_t codec_open(unsigned format,void **decoder){
#if UVM_AUDIO_MP3
    if(format==UVM_AUDIO_FORMAT_MP3)return esp_mp3_dec_open(NULL,0,decoder);
#endif
#if UVM_AUDIO_AAC
    if(format==UVM_AUDIO_FORMAT_AAC){esp_aac_dec_cfg_t config=ESP_AAC_DEC_CONFIG_DEFAULT();return esp_aac_dec_open(&config,sizeof(config),decoder);}
#endif
    return ESP_AUDIO_ERR_NOT_SUPPORT;
}
static esp_audio_err_t codec_decode(unsigned format,void *decoder,esp_audio_dec_in_raw_t *input,esp_audio_dec_out_frame_t *output,esp_audio_dec_info_t *info){
#if UVM_AUDIO_MP3
    if(format==UVM_AUDIO_FORMAT_MP3)return esp_mp3_dec_decode(decoder,input,output,info);
#endif
#if UVM_AUDIO_AAC
    if(format==UVM_AUDIO_FORMAT_AAC)return esp_aac_dec_decode(decoder,input,output,info);
#endif
    return ESP_AUDIO_ERR_NOT_SUPPORT;
}
static void codec_close(unsigned format,void *decoder){
    if(!decoder)return;
#if UVM_AUDIO_MP3
    if(format==UVM_AUDIO_FORMAT_MP3){esp_mp3_dec_close(decoder);return;}
#endif
#if UVM_AUDIO_AAC
    if(format==UVM_AUDIO_FORMAT_AAC)esp_aac_dec_close(decoder);
#endif
}
static bool controls(uvm_audio_decoder *s){
    for(;;){
        portENTER_CRITICAL(&s->mux);
        bool stop=s->stop,paused=s->paused;unsigned volume=s->volume,seq=s->volume_seq;
        s->pause_ack=s->pause_seq;
        portEXIT_CRITICAL(&s->mux);
        if(stop)return false;
        if(seq!=s->volume_ack){
            esp_err_t error=s->device?s->driver->volume(s->device,volume):ESP_OK;
            if(error!=ESP_OK){set_error(s,error,"Speaker volume failed");return false;}
            portENTER_CRITICAL(&s->mux);s->volume_ack=seq;portEXIT_CRITICAL(&s->mux);
        }
        if(!paused)return true;
        ulTaskNotifyTake(pdTRUE,pdMS_TO_TICKS(IO_SLICE_MS));
    }
}
static bool pcm_write(uvm_audio_decoder *s,const uint8_t *pcm,size_t bytes,bool silence){
    size_t done=0;
    while(done<bytes){
        if(!controls(s))return false;
        size_t count=bytes-done;if(count>4096)count=4096;
        size_t actual=0;
        esp_err_t error=s->driver->write(s->device,pcm+done,count,&actual,IO_SLICE_MS);
        if(actual>count || (actual&1)){set_error(s,ESP_FAIL,"Invalid native PCM transfer count");return false;}
        if(error!=ESP_OK && error!=ESP_ERR_TIMEOUT){set_error(s,error,"Decoded PCM write failed");return false;}
        done+=actual;
        if(!silence&&actual){portENTER_CRITICAL(&s->mux);s->submitted+=actual/2;portEXIT_CRITICAL(&s->mux);}
        if(!actual)tick();
    }
    return true;
}
static bool drain_output(uvm_audio_decoder *s){
    if(!s->device)return true;
    size_t capacity=0;
    if(!s->driver->playback_capacity || s->driver->playback_capacity(s->device,&capacity)!=ESP_OK || !capacity || capacity>65536 || (capacity&1)){
        set_error(s,ESP_FAIL,"Invalid native playback ring capacity");return false;
    }
    const uint8_t zero[256]={0};
    while(capacity){size_t n=capacity<sizeof(zero)?capacity:sizeof(zero);if(!pcm_write(s,zero,n,true))return false;capacity-=n;}
    return true;
}
static bool emit_pcm(uvm_audio_decoder *s,uint8_t *pcm,size_t bytes,const esp_audio_dec_info_t *info){
    if(info->bits_per_sample!=16 || (info->channel!=1&&info->channel!=2) || !bytes || bytes%(2*info->channel)){
        set_error(s,ESP_ERR_NOT_SUPPORTED,"Decoder output must be S16 mono or stereo");return false;
    }
    if(!s->device){
        uvm_audio_config playback=s->config;playback.data_in=-1;
        portENTER_CRITICAL(&s->mux);unsigned volume=s->volume;portEXIT_CRITICAL(&s->mux);
        esp_err_t error=s->driver->open(&playback,info->sample_rate,1,volume,&s->device);
        if(error!=ESP_OK){set_error(s,error,"Unsupported decoded rate or speaker initialization failed");return false;}
        portENTER_CRITICAL(&s->mux);s->sample_rate=info->sample_rate;s->channels=info->channel;portEXIT_CRITICAL(&s->mux);
    }else if(s->sample_rate!=info->sample_rate || s->channels!=info->channel){
        set_error(s,ESP_ERR_NOT_SUPPORTED,"Mid-stream sample rate or channel changes are unsupported");return false;
    }
    size_t frames=bytes/(2*info->channel);
    if(info->channel==2){
        int16_t *samples=(int16_t *)pcm;
        for(size_t n=0;n<frames;n++)samples[n]=(int16_t)(((int32_t)samples[n*2]+samples[n*2+1])/2);
        bytes=frames*2;
    }
    /* Coarse amplitude envelopes, not an FFT. Only32 PCM samples/frame are
     * inspected; smoothing/interpolation belongs to the drawing implementation. */
    unsigned levels[8]={0};const int16_t *mono=(const int16_t *)pcm;
    for(unsigned band=0;band<8;band++){
        unsigned peak=0;for(unsigned k=0;k<4;k++){size_t at=((size_t)band*4+k)*frames/32;int value=mono[at];unsigned magnitude=value<0?(unsigned)-value:(unsigned)value;if(magnitude>peak)peak=magnitude;}
        levels[band]=peak*100u/32768u;
    }
    portENTER_CRITICAL(&s->mux);s->decoded+=frames;s->started=true;s->buffering=false;memcpy(s->levels,levels,sizeof(levels));portEXIT_CRITICAL(&s->mux);
    return pcm_write(s,pcm,bytes,false);
}
static void decode_run(uvm_audio_decoder *s){
    void *decoder=NULL;
    uint8_t *frame=heap_caps_malloc(UVM_AUDIO_FRAME_MAX,MALLOC_CAP_SPIRAM|MALLOC_CAP_8BIT);
    uint8_t *pcm=heap_caps_malloc(PCM_CAPACITY,MALLOC_CAP_SPIRAM|MALLOC_CAP_8BIT);
    if(!frame||!pcm)set_error(s,ESP_ERR_NO_MEM,"Decoder frame allocation failed");
    else if(codec_open(s->format,&decoder)!=ESP_AUDIO_ERR_OK)set_error(s,ESP_FAIL,"Native decoder initialization failed");
    portENTER_CRITICAL(&s->mux);s->initialized=true;portEXIT_CRITICAL(&s->mux);
    size_t metadata_left=0,sync_skipped=0;bool primed=false,starved=false;unsigned frame_count=0;
    while(!s->error&&!stopped(s)){
        if(!controls(s))break;
        bool eof=false;size_t count=available(s,&eof);
        if(!primed && count<PREBUFFER_BYTES && !eof){ulTaskNotifyTake(pdTRUE,pdMS_TO_TICKS(IO_SLICE_MS));continue;}
        primed=true;
        if(!count){
            if(eof){
                if(metadata_left)set_error(s,ESP_FAIL,"Truncated audio metadata");
                else if(!s->decoded)set_error(s,ESP_FAIL,"No supported audio frames found");
                else if(drain_output(s)){portENTER_CRITICAL(&s->mux);s->ended=true;s->buffering=false;portEXIT_CRITICAL(&s->mux);}
                break;
            }
            if(s->started&&!starved){portENTER_CRITICAL(&s->mux);s->underruns++;s->buffering=true;portEXIT_CRITICAL(&s->mux);starved=true;}
            ulTaskNotifyTake(pdTRUE,pdMS_TO_TICKS(IO_SLICE_MS));continue;
        }
        if(metadata_left){size_t n=count<metadata_left?count:metadata_left;consume(s,n);metadata_left-=n;continue;}
        size_t prefix=count<10?count:10,wanted=0;peek(s,frame,prefix);
        int parsed=uvm_audio_frame_header(s->format,frame,prefix,&wanted);
        if(parsed<0){set_error(s,ESP_ERR_NOT_SUPPORTED,"Unsupported or malformed MP3/ADTS header");break;}
        if(parsed==2){metadata_left=wanted;continue;}
        if(parsed==3){
            consume(s,1);if(++sync_skipped>65536){set_error(s,ESP_FAIL,"Audio sync search exceeded 64 KiB");break;}
            /* Invalid network/file input must not monopolize a higher-priority
             * decoder task. Valid frame delivery never enters this slow path. */
            if(!(sync_skipped&255u))tick();
            continue;
        }
        if(!parsed || count<wanted){
            if(eof){set_error(s,ESP_FAIL,"Truncated compressed audio frame");break;}
            if(s->started&&!starved){portENTER_CRITICAL(&s->mux);s->underruns++;s->buffering=true;portEXIT_CRITICAL(&s->mux);starved=true;}
            ulTaskNotifyTake(pdTRUE,pdMS_TO_TICKS(IO_SLICE_MS));continue;
        }
        peek(s,frame,wanted);consume(s,wanted);sync_skipped=0;starved=false;
        esp_audio_dec_in_raw_t input={.buffer=frame,.len=(uint32_t)wanted};
        esp_audio_dec_out_frame_t output={.buffer=pcm,.len=PCM_CAPACITY};
        esp_audio_dec_info_t info={0};
        esp_audio_err_t error=codec_decode(s->format,decoder,&input,&output,&info);
        if(error!=ESP_AUDIO_ERR_OK || input.consumed>wanted || output.decoded_size>PCM_CAPACITY){
            char detail[96];snprintf(detail,sizeof(detail),"Native decoder status %d, consumed %u/%u, output %u",(int)error,(unsigned)input.consumed,(unsigned)wanted,(unsigned)output.decoded_size);
            set_error(s,error==ESP_AUDIO_ERR_BUFF_NOT_ENOUGH?ESP_ERR_NOT_SUPPORTED:ESP_FAIL,detail);break;
        }
        /* MP3's initial bit reservoir may validly produce no PCM. A selected
         * decoder must still consume the complete frame; no unbounded retry. */
        if(input.consumed!=wanted){set_error(s,ESP_FAIL,"Native decoder did not consume the framed packet");break;}
        if(output.decoded_size&&!emit_pcm(s,pcm,output.decoded_size,&info))break;
        if((++frame_count&63u)==1){unsigned remaining=uxTaskGetStackHighWaterMark(NULL);portENTER_CRITICAL(&s->mux);s->stack_free=remaining;portEXIT_CRITICAL(&s->mux);}
    }
    if(s->ended){while(!stopped(s)&&!s->error){if(!controls(s))break;ulTaskNotifyTake(pdTRUE,pdMS_TO_TICKS(IO_SLICE_MS));}}
    codec_close(s->format,decoder);free(frame);free(pcm);
    if(s->device){esp_err_t error=s->driver->close(&s->device);if(error!=ESP_OK)set_error(s,error,"Speaker cleanup failed");}
    unsigned remaining=uxTaskGetStackHighWaterMark(NULL);
    portENTER_CRITICAL(&s->mux);s->done=true;s->initialized=true;s->stack_free=remaining;portEXIT_CRITICAL(&s->mux);
    /* The caller owns s until done publication. Do not access it afterwards. */
    return;
}
static TaskHandle_t decoder_worker;
static uvm_audio_decoder *next_decoder;
static portMUX_TYPE decoder_mux=portMUX_INITIALIZER_UNLOCKED;
static void decoder_worker_loop(void *unused){
    (void)unused;
    for(;;){
        ulTaskNotifyTake(pdTRUE,portMAX_DELAY);
        portENTER_CRITICAL(&decoder_mux);uvm_audio_decoder *s=next_decoder;next_decoder=NULL;portEXIT_CRITICAL(&decoder_mux);
        if(s)decode_run(s);
    }
}
esp_err_t uvm_audio_decode_prepare(void){
    if(decoder_worker)return ESP_OK;
    return xTaskCreate(decoder_worker_loop,"silicts-decode",DECODE_STACK_BYTES,NULL,5,&decoder_worker)==pdPASS?ESP_OK:ESP_ERR_NO_MEM;
}
static esp_err_t state_error(uvm_audio_decoder *s){
    portENTER_CRITICAL(&s->mux);esp_err_t error=s->stop?ESP_ERR_INVALID_STATE:s->error;portEXIT_CRITICAL(&s->mux);return error;
}
esp_err_t uvm_audio_decode_open(unsigned format,const uvm_audio_driver *driver,const uvm_audio_config *config,unsigned volume,uvm_audio_decoder **owner){
    if(!owner||*owner||!driver||!config||volume>100||config->data_out<0)return ESP_ERR_INVALID_ARG;
    bool supported=false;
#if UVM_AUDIO_MP3
    if(format==UVM_AUDIO_FORMAT_MP3)supported=true;
#endif
#if UVM_AUDIO_AAC
    if(format==UVM_AUDIO_FORMAT_AAC)supported=true;
#endif
    if(!supported)return ESP_ERR_NOT_SUPPORTED;
    uvm_audio_decoder *s=heap_caps_calloc(1,sizeof(*s),MALLOC_CAP_INTERNAL|MALLOC_CAP_8BIT);if(!s)return ESP_ERR_NO_MEM;
    s->mux=(portMUX_TYPE)portMUX_INITIALIZER_UNLOCKED;s->driver=driver;s->config=*config;s->format=format;s->volume=volume;s->buffering=true;
    s->ring=heap_caps_malloc(ENCODED_CAPACITY,MALLOC_CAP_SPIRAM|MALLOC_CAP_8BIT);
    if(!s->ring){free(s);return ESP_ERR_NO_MEM;}
    *owner=s;
    /* Internal stack: external stacks are unsafe when flash disables caches. */
    if(uvm_audio_decode_prepare()!=ESP_OK){free(s->ring);free(s);*owner=NULL;return ESP_ERR_NO_MEM;}
    s->task=decoder_worker;
    portENTER_CRITICAL(&decoder_mux);next_decoder=s;portEXIT_CRITICAL(&decoder_mux);wake(s);
    for(;;){portENTER_CRITICAL(&s->mux);bool ready=s->initialized;portEXIT_CRITICAL(&s->mux);if(ready)break;tick();}
    esp_err_t error=state_error(s);if(error!=ESP_OK)uvm_audio_decode_close(owner);return error;
}
esp_err_t uvm_audio_decode_write(uvm_audio_decoder *s,const uint8_t *bytes,size_t length,size_t *written,uint32_t timeout,uvm_audio_cancel_fn cancel,void *context){
    if(!s||!written||(!bytes&&length)||length>4096||timeout>60000)return ESP_ERR_INVALID_ARG;
    *written=0;int64_t until=esp_timer_get_time()+(int64_t)timeout*1000;
    while(*written<length){
        if(cancel&&cancel(context))return ESP_ERR_INVALID_STATE;
        esp_err_t error=state_error(s);if(error!=ESP_OK)return error;
        portENTER_CRITICAL(&s->mux);size_t room=ENCODED_CAPACITY-s->used;bool eof=s->eof;portEXIT_CRITICAL(&s->mux);
        if(eof)return ESP_ERR_INVALID_STATE;
        if(room){
            size_t n=length-*written;if(n>room)n=room;size_t first=ENCODED_CAPACITY-s->head;if(first>n)first=n;
            memcpy(s->ring+s->head,bytes+*written,first);if(n>first)memcpy(s->ring,bytes+*written+first,n-first);
            portENTER_CRITICAL(&s->mux);s->head=(s->head+n)%ENCODED_CAPACITY;s->used+=n;s->accepted+=n;portEXIT_CRITICAL(&s->mux);
            *written+=n;wake(s);continue;
        }
        if(esp_timer_get_time()>=until)return *written?ESP_OK:ESP_ERR_TIMEOUT;
        tick();
    }
    return ESP_OK;
}
esp_err_t uvm_audio_decode_finish(uvm_audio_decoder *s,uint32_t timeout,uvm_audio_cancel_fn cancel,void *context){
    if(!s||timeout>60000)return ESP_ERR_INVALID_ARG;
    portENTER_CRITICAL(&s->mux);s->eof=true;portEXIT_CRITICAL(&s->mux);wake(s);
    int64_t until=esp_timer_get_time()+(int64_t)timeout*1000;
    for(;;){
        if(cancel&&cancel(context))return ESP_ERR_INVALID_STATE;
        esp_err_t error=state_error(s);if(error!=ESP_OK)return error;
        portENTER_CRITICAL(&s->mux);bool ended=s->ended;portEXIT_CRITICAL(&s->mux);if(ended)return ESP_OK;
        if(esp_timer_get_time()>=until)return ESP_ERR_TIMEOUT;
        tick();
    }
}
static esp_err_t wait_control(uvm_audio_decoder *s,bool volume,unsigned seq,uvm_audio_cancel_fn cancel,void *context){
    int64_t until=esp_timer_get_time()+2000000;wake(s);
    for(;;){
        if(cancel&&cancel(context))return ESP_ERR_INVALID_STATE;
        esp_err_t error=state_error(s);if(error!=ESP_OK)return error;
        portENTER_CRITICAL(&s->mux);unsigned ack=volume?s->volume_ack:s->pause_ack;portEXIT_CRITICAL(&s->mux);if(ack==seq)return ESP_OK;
        if(esp_timer_get_time()>=until)return ESP_ERR_TIMEOUT;
        tick();
    }
}
esp_err_t uvm_audio_decode_volume(uvm_audio_decoder *s,unsigned volume,uvm_audio_cancel_fn cancel,void *context){
    if(!s||volume>100)return ESP_ERR_INVALID_ARG;
    portENTER_CRITICAL(&s->mux);s->volume=volume;unsigned seq=++s->volume_seq;portEXIT_CRITICAL(&s->mux);return wait_control(s,true,seq,cancel,context);
}
esp_err_t uvm_audio_decode_pause(uvm_audio_decoder *s,bool pause,uvm_audio_cancel_fn cancel,void *context){
    if(!s)return ESP_ERR_INVALID_ARG;
    portENTER_CRITICAL(&s->mux);s->paused=pause;unsigned seq=++s->pause_seq;portEXIT_CRITICAL(&s->mux);return wait_control(s,false,seq,cancel,context);
}
esp_err_t uvm_audio_decode_snapshot(uvm_audio_decoder *s,uvm_audio_status *status){
    if(!s||!status)return ESP_ERR_INVALID_ARG;
    memset(status,0,sizeof(*status));status->abi=1;
    /* Only copy bounded scalar state under the decoder lock. */
    portENTER_CRITICAL(&s->mux);
    status->state=s->error!=ESP_OK?4:s->ended?3:s->paused?2:s->buffering?0:1;
    status->sample_rate=s->sample_rate;status->channels=s->channels;
    status->buffered_bytes=(uint32_t)s->used;status->underruns=s->underruns;status->stack_free=s->stack_free;
    memcpy(status->levels,s->levels,sizeof(status->levels));
    status->encoded_lo=(uint32_t)s->accepted;status->encoded_hi=(uint32_t)(s->accepted>>32);
    status->decoded_lo=(uint32_t)s->decoded;status->decoded_hi=(uint32_t)(s->decoded>>32);
    status->played_lo=(uint32_t)s->submitted;status->played_hi=(uint32_t)(s->submitted>>32);
    memcpy(status->error,s->detail,sizeof(status->error));
    portEXIT_CRITICAL(&s->mux);status->error[sizeof(status->error)-1]=0;
    return ESP_OK;
}
esp_err_t uvm_audio_decode_info(uvm_audio_decoder *s,char *text,size_t size){
    if(!text||size<512)return ESP_ERR_INVALID_ARG;
    uvm_audio_status v;esp_err_t err=uvm_audio_decode_snapshot(s,&v);if(err!=ESP_OK)return err;
    const char *states[]={"buffering","playing","paused","ended","error"};
    unsigned long long accepted=((uint64_t)v.encoded_hi<<32)|v.encoded_lo;
    unsigned long long decoded=((uint64_t)v.decoded_hi<<32)|v.decoded_lo;
    unsigned long long played=((uint64_t)v.played_hi<<32)|v.played_lo;
    int n=snprintf(text,size,"{\"state\":\"%s\",\"sampleRate\":%u,\"channels\":%u,\"encodedBytes\":%llu,\"decodedFrames\":%llu,\"playedFrames\":%llu,\"bufferedBytes\":%u,\"underruns\":%u,\"stackFree\":%u,\"levels\":[%u,%u,%u,%u,%u,%u,%u,%u],\"error\":\"%s\"}",states[v.state], (unsigned)v.sample_rate, (unsigned)v.channels,accepted,decoded,played, (unsigned)v.buffered_bytes, (unsigned)v.underruns, (unsigned)v.stack_free, (unsigned)v.levels[0], (unsigned)v.levels[1], (unsigned)v.levels[2], (unsigned)v.levels[3], (unsigned)v.levels[4], (unsigned)v.levels[5], (unsigned)v.levels[6], (unsigned)v.levels[7],v.error);
    return n>=0&&(size_t)n<size?ESP_OK:ESP_ERR_INVALID_SIZE;
}

esp_err_t uvm_audio_decode_close(uvm_audio_decoder **owner){
    if(!owner||!*owner)return ESP_OK;
    uvm_audio_decoder *s=*owner;
    portENTER_CRITICAL(&s->mux);s->stop=true;bool done=s->done;portEXIT_CRITICAL(&s->mux);if(!done)wake(s);
    int64_t until=esp_timer_get_time()+5000000;
    while(!done){
        if(esp_timer_get_time()>=until)return ESP_ERR_TIMEOUT;
        tick();portENTER_CRITICAL(&s->mux);done=s->done;portEXIT_CRITICAL(&s->mux);
    }
    if(s->device){esp_err_t error=s->driver->close(&s->device);if(error!=ESP_OK)return error;}
    free(s->ring);free(s);*owner=NULL;return ESP_OK;
}
