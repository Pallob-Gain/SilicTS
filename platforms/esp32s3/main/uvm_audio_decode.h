/* SilicTS bounded compressed audio sink. Project license not selected. */
#pragma once
#include "uvm_audio_driver.h"
typedef struct uvm_audio_decoder uvm_audio_decoder;
typedef bool (*uvm_audio_cancel_fn)(void *);
/* Codec selectors are internal; source imports select each native backend. */
enum { UVM_AUDIO_FORMAT_MP3=1, UVM_AUDIO_FORMAT_AAC=2 };
/* Reserve the selected decoder worker before display/network fragment internal RAM. */
esp_err_t uvm_audio_decode_prepare(void);
esp_err_t uvm_audio_decode_open(unsigned format,const uvm_audio_driver *,const uvm_audio_config *,unsigned volume,uvm_audio_decoder **);
esp_err_t uvm_audio_decode_write(uvm_audio_decoder *,const uint8_t *,size_t,size_t *,uint32_t,uvm_audio_cancel_fn,void *);
esp_err_t uvm_audio_decode_finish(uvm_audio_decoder *,uint32_t,uvm_audio_cancel_fn,void *);
esp_err_t uvm_audio_decode_volume(uvm_audio_decoder *,unsigned,uvm_audio_cancel_fn,void *);
esp_err_t uvm_audio_decode_pause(uvm_audio_decoder *,bool,uvm_audio_cancel_fn,void *);
esp_err_t uvm_audio_decode_info(uvm_audio_decoder *,char *,size_t);
/* Stop, join, and close I2S before freeing ring/state. Retains owner on failure. */
esp_err_t uvm_audio_decode_close(uvm_audio_decoder **);
