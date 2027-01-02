// SilicTS ES8311 driver lifecycle and duplex selection fault tests. No license selected.
import { toolchainPaths } from '../tools/toolchain-paths.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync,mkdirSync,mkdtempSync,writeFileSync,rmSync } from 'node:fs';
import { join,resolve,dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';
import { prepareAudioCodec } from '../tools/audio-codec.mjs';
const root=resolve('.');
const archive=join(toolchainPaths().vendorRoot, 'audio-codec/esp_codec_dev-1.3.6.zip');
const codec=existsSync(archive)?(await prepareAudioCodec()).directory:join(toolchainPaths().vendorRoot, 'audio-codec/esp_codec_dev-1.3.6-9e050b97ac87');
let clang,missing;try{clang=findClang();}catch(e){missing=e.message;}
if(!existsSync(join(codec,'device/include/es8311_codec.h')))missing='Pinned ES8311 headers are not cached';
test('ES8311 keeps TX DMA and reservations with optional capture and output gain',{skip:missing&&process.env.UVM_REQUIRE_LLVM!=='1'?missing:false},()=>{
 assert.ok(!missing,missing);const out=join(root,'out');mkdirSync(out,{recursive:true});const dir=mkdtempSync(join(out,'audio-es8311-'));
 try{
  mkdirSync(join(dir,'driver'));mkdirSync(join(dir,'freertos'));
  writeFileSync(join(dir,'esp_err.h'),'#pragma once\ntypedef int esp_err_t;\n#define ESP_OK 0\n#define ESP_FAIL -1\n#define ESP_ERR_NO_MEM 1\n#define ESP_ERR_INVALID_ARG 2\n#define ESP_ERR_INVALID_STATE 3\n#define ESP_ERR_NOT_SUPPORTED 4\n#define ESP_ERR_NOT_FOUND 5\n#define ESP_ERR_TIMEOUT 6\n');
  writeFileSync(join(dir,'freertos/FreeRTOS.h'),'#pragma once\n');writeFileSync(join(dir,'freertos/task.h'),'#pragma once\n');
	writeFileSync(join(dir,'esp_attr.h'),'#pragma once\n#define DRAM_ATTR\n#define IRAM_ATTR\n');
  writeFileSync(join(dir,'driver/gpio.h'),String.raw`#pragma once
#include <stdint.h>
#include "esp_err.h"
typedef int gpio_num_t;
typedef struct{uint64_t pin_bit_mask;int mode;}gpio_config_t;
#define GPIO_MODE_OUTPUT 1
int gpio_set_level(gpio_num_t,int);
int gpio_config(const gpio_config_t*);
int gpio_reset_pin(gpio_num_t);
`);
  writeFileSync(join(dir,'driver/i2c_master.h'),String.raw`#pragma once
#include <stddef.h>
#include "esp_err.h"
typedef void *i2c_master_dev_handle_t;
int i2c_master_transmit_receive(i2c_master_dev_handle_t,const void*,size_t,void*,size_t,int);
int i2c_master_transmit(i2c_master_dev_handle_t,const void*,size_t,int);
`);
  writeFileSync(join(dir,'driver/i2s_std.h'),String.raw`#pragma once
#include <stddef.h>
#include <stdint.h>
#include <stdbool.h>
#include "esp_err.h"
typedef struct channel *i2s_chan_handle_t;
#define SOC_I2S_NUM 2
typedef struct{int id;size_t total_dma_buf_size;}i2s_chan_info_t;
typedef struct{size_t size;}i2s_event_data_t;
typedef bool (*i2s_isr_callback_t)(i2s_chan_handle_t,i2s_event_data_t*,void*);
typedef struct{i2s_isr_callback_t on_send_q_ovf,on_sent;}i2s_event_callbacks_t;
int i2s_channel_register_event_callback(i2s_chan_handle_t,const i2s_event_callbacks_t*,void*);
typedef struct{int id,dma_desc_num,dma_frame_num;bool auto_clear;}i2s_chan_config_t;
typedef struct{int rate,mclk_multiple;}i2s_std_clk_config_t;
typedef struct{i2s_std_clk_config_t clk_cfg;struct{int bits,mode,slot_mask;}slot_cfg;struct{int mclk,bclk,ws,dout,din;}gpio_cfg;}i2s_std_config_t;
#define I2S_ROLE_MASTER 1
#define I2S_CHANNEL_DEFAULT_CONFIG(p,r) ((i2s_chan_config_t){.id=(p)})
#define I2S_STD_CLK_DEFAULT_CONFIG(r) {.rate=(r)}
#define I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(b,m) {.bits=(b),.mode=(m)}
#define I2S_DATA_BIT_WIDTH_16BIT 16
#define I2S_SLOT_MODE_MONO 1
#define I2S_MCLK_MULTIPLE_256 256
#define I2S_STD_SLOT_LEFT 1
int i2s_new_channel(const i2s_chan_config_t*,i2s_chan_handle_t*,i2s_chan_handle_t*);
int i2s_channel_init_std_mode(i2s_chan_handle_t,const i2s_std_config_t*);
int i2s_channel_reconfig_std_clock(i2s_chan_handle_t,const i2s_std_clk_config_t*);
int i2s_channel_preload_data(i2s_chan_handle_t,const void*,size_t,size_t*);
int i2s_channel_enable(i2s_chan_handle_t);
int i2s_channel_get_info(i2s_chan_handle_t,i2s_chan_info_t*);
int i2s_channel_disable(i2s_chan_handle_t);
int i2s_del_channel(i2s_chan_handle_t);
#if !UVM_AUDIO_OMIT_CAPTURE
int i2s_channel_read(i2s_chan_handle_t,void*,size_t,size_t*,uint32_t);
#endif
int i2s_channel_write(i2s_chan_handle_t,const void*,size_t,size_t*,uint32_t);
`);
  writeFileSync(join(dir,'test.c'),String.raw`
#include <assert.h>
#include "uvm_audio_es8311.c"
struct channel{
 bool tx,initialized,enabled,silenced;
 int rate;
 size_t loaded,available,offset;
 i2s_isr_callback_t overflow;
 void *context;
};
static size_t ring_bytes=8192;
static bool fail_register;
static unsigned channels,i2c_devices,amp_configs,amp_level,clock_inits,codec_mode,reconfigs;
static uint32_t expected_rate=16000;
static bool requested_tx,requested_rx,io_fail,close_fail,fail_reconfig;
static unsigned fail_init;
int gpio_set_level(gpio_num_t pin,int level){assert(pin==1);amp_level=level;return ESP_OK;}
int gpio_config(const gpio_config_t*c){assert(c->pin_bit_mask==2);amp_configs++;return ESP_OK;}
int gpio_reset_pin(gpio_num_t pin){assert(pin==1);return ESP_OK;}
int uvm_i2c_device_open(uint32_t port,uint32_t sda,uint32_t scl,uint32_t hz,uint32_t address,i2c_master_dev_handle_t*d){assert(port==0&&sda==16&&scl==15&&hz==400000&&address==24);*d=(void*)1;i2c_devices++;return ESP_OK;}
int uvm_i2c_device_close(i2c_master_dev_handle_t d){assert(d&&i2c_devices);i2c_devices--;return ESP_OK;}
int i2c_master_transmit_receive(i2c_master_dev_handle_t d,const void *reg,size_t reg_size,void *data,size_t size,int timeout){assert(d&&reg&&reg_size==1&&size==1&&timeout==100);memset(data,0,size);return io_fail?ESP_FAIL:ESP_OK;}
int i2c_master_transmit(i2c_master_dev_handle_t d,const void *data,size_t size,int timeout){assert(d&&data&&size==2&&timeout==100);return io_fail?ESP_FAIL:ESP_OK;}
int i2s_new_channel(const i2s_chan_config_t*c,i2s_chan_handle_t*tx,i2s_chan_handle_t*rx){assert(c->id==0&&c->dma_desc_num==4&&c->dma_frame_num==1024&&c->auto_clear);requested_tx=tx!=NULL;requested_rx=rx!=NULL;if(tx){*tx=calloc(1,sizeof(**tx));(*tx)->tx=true;channels++;}if(rx){*rx=calloc(1,sizeof(**rx));channels++;}return ESP_OK;}
int i2s_channel_init_std_mode(i2s_chan_handle_t h,const i2s_std_config_t*c){
 assert(h&&c->clk_cfg.mclk_multiple==256&&c->slot_cfg.bits==16&&c->slot_cfg.mode==1&&c->slot_cfg.slot_mask==1);
 assert(c->gpio_cfg.mclk==4&&c->gpio_cfg.bclk==5&&c->gpio_cfg.ws==7);
#if UVM_AUDIO_OMIT_CAPTURE
 assert(h->tx&&c->gpio_cfg.dout==8&&c->gpio_cfg.din==-1);
#else
 if(!h->tx)assert(c->gpio_cfg.din==6);
#endif
 assert(!h->initialized);clock_inits++;if(fail_init&&clock_inits==fail_init)return ESP_FAIL;
 h->initialized=true;h->rate=c->clk_cfg.rate;return ESP_OK;
}
int i2s_channel_reconfig_std_clock(i2s_chan_handle_t h,const i2s_std_clk_config_t*c){assert(h&&h->initialized&&!h->enabled&&c->mclk_multiple==256);reconfigs++;if(fail_reconfig)return ESP_FAIL;h->rate=c->rate;return ESP_OK;}
// Models the 8 KiB TX ring: preload fills it from the start after each disable.
int i2s_channel_preload_data(i2s_chan_handle_t h,const void*d,size_t n,size_t*loaded){assert(h&&h->initialized&&!h->enabled&&d);size_t k=n<8192-h->loaded?n:8192-h->loaded;for(size_t i=0;i<k;i++)assert(!((const uint8_t*)d)[i]);h->loaded+=k;*loaded=k;if(h->loaded==8192)h->silenced=true;return ESP_OK;}
int i2s_channel_enable(i2s_chan_handle_t h){assert(h&&h->initialized&&!h->enabled);h->enabled=true;return ESP_OK;}
int i2s_channel_get_info(i2s_chan_handle_t h,i2s_chan_info_t*info){
 assert(h&&h->tx&&h->initialized);
 *info=(i2s_chan_info_t){.id=0,.total_dma_buf_size=ring_bytes};
 return ESP_OK;
}
int i2s_channel_register_event_callback(i2s_chan_handle_t h,const i2s_event_callbacks_t*events,void*context){
 assert(h&&h->tx&&h->initialized&&!h->enabled&&events->on_send_q_ovf&&!events->on_sent&&context);
 if(fail_register)return ESP_FAIL;
 h->overflow=events->on_send_q_ovf;h->context=context;
 return ESP_OK;
}
// IDF queues up to three completed descriptors. The fourth completion
// discards the oldest unfilled descriptor before queueing its replacement.
static void tx_complete(i2s_chan_handle_t h){
 assert(h->tx&&h->enabled);
#if UVM_AUDIO_STREAM
 assert(h->overflow);
#else
 assert(!h->overflow);
#endif
 if(h->available<3){h->available++;return;}
 i2s_event_data_t event={.size=2048};
 if(h->overflow)assert(!h->overflow(h,&event,h->context));
}
int i2s_channel_disable(i2s_chan_handle_t h){assert(h&&h->enabled);h->enabled=false;h->silenced=false;h->loaded=h->available=h->offset=0;return ESP_OK;}
int i2s_del_channel(i2s_chan_handle_t h){assert(h&&!h->enabled&&channels);free(h);channels--;return ESP_OK;}
#if !UVM_AUDIO_OMIT_CAPTURE
int i2s_channel_read(i2s_chan_handle_t h,void*d,size_t n,size_t*actual,uint32_t timeout){(void)timeout;assert(h&&h->enabled);memset(d,0x42,n);*actual=n;return ESP_OK;}
#endif
int i2s_channel_write(i2s_chan_handle_t h,const void*d,size_t n,size_t*actual,uint32_t timeout){
 assert(h&&h->tx&&h->enabled&&d);
 *actual=0;
 while(n){
  if(!h->offset){
   if(!h->available){if(!timeout)return ESP_ERR_TIMEOUT;tx_complete(h);}
   h->available--;
  }
  size_t take=n<2048-h->offset?n:2048-h->offset;
  h->offset=(h->offset+take)%2048;n-=take;*actual+=take;
 }
 return ESP_OK;
}
struct mock_codec{audio_codec_if_t api;const audio_codec_ctrl_if_t*ctrl;};
static int codec_enable(const audio_codec_if_t*h,bool enabled){struct mock_codec*c=(void*)h;uint8_t b=0;if(!enabled&&close_fail){(void)c->ctrl->write_reg(c->ctrl,0,1,&b,1);return ESP_OK;}return c->ctrl->write_reg(c->ctrl,0,1,&b,1);}
static int codec_fs(const audio_codec_if_t*h,esp_codec_dev_sample_info_t*s){assert(h&&s->channel==1&&s->bits_per_sample==16&&s->sample_rate==expected_rate&&s->mclk_multiple==256);return ESP_OK;}
static float last_vol=1000;
static int codec_vol(const audio_codec_if_t*h,float v){assert(h&&v<=24);last_vol=v;return ESP_OK;}
static int codec_gain(const audio_codec_if_t*h,float v){assert(h&&v==24&&!UVM_AUDIO_OMIT_CAPTURE);return ESP_OK;}
static int codec_mute(const audio_codec_if_t*h,bool mute){(void)mute;assert(h);return ESP_OK;}
const audio_codec_if_t *es8311_codec_new(es8311_codec_cfg_t*c){assert(c->pa_pin==-1&&!c->digital_mic&&c->use_mclk&&c->mclk_div==256&&c->no_dac_ref);codec_mode=c->codec_mode;struct mock_codec*m=calloc(1,sizeof(*m));m->ctrl=c->ctrl_if;m->api=(audio_codec_if_t){.enable=codec_enable,.set_fs=codec_fs,.set_vol=codec_vol,.mute=codec_mute,.set_mic_gain=codec_gain};return &m->api;}
int main(void){
 uvm_audio_config c={.port=0,.control_port=0,.control_hz=400000,.address=24,.mclk=4,.bclk=5,.ws=7,.data_out=8,.data_in=6,.sda=16,.scl=15,.amplifier_pin=1,.amplifier_active_low=true};
 const uvm_audio_driver*d=uvm_audio_es8311_driver();uvm_audio_device*owner=NULL;uint8_t bytes[2]={0};size_t count=0;
 c.mclk=-1;assert(d->open(&c,16000,1,20,&owner)==ESP_ERR_INVALID_ARG&&!owner&&!channels&&!i2c_devices);c.mclk=4;
 fail_init=1;assert(d->open(&c,16000,1,20,&owner)==ESP_FAIL&&!owner&&!channels&&!i2c_devices&&amp_level==1);fail_init=0;
 assert(d->playback_block_bytes==2048);
#if UVM_AUDIO_STREAM
 assert(d->playback_misses);
 ring_bytes=4*2044;
 assert(d->open(&c,16000,1,20,&owner)==ESP_ERR_INVALID_STATE&&!owner&&!channels&&!i2c_devices&&amp_level==1);
 ring_bytes=8192;fail_register=true;
 assert(d->open(&c,16000,1,20,&owner)==ESP_FAIL&&!owner&&!channels&&!i2c_devices&&amp_level==1);
 fail_register=false;
#else
 assert(!d->playback_misses);
#endif
 assert(d->open(&c,16000,1,20,&owner)==ESP_OK&&owner&&requested_tx&&amp_level==0);
#if UVM_AUDIO_OMIT_CAPTURE
 assert(!d->read&&!requested_rx&&channels==1&&codec_mode==ESP_CODEC_DEV_WORK_MODE_DAC);
#else
 assert(d->read&&requested_rx&&channels==2&&codec_mode==ESP_CODEC_DEV_WORK_MODE_BOTH);
#endif
#if UVM_AUDIO_STREAM
 i2s_chan_handle_t tx=owner->tx;
 uint8_t pcm[4096]={1};
 tx_complete(tx);tx_complete(tx);tx_complete(tx);
 assert(d->playback_misses(owner)==0);
 assert(!d->write(owner,pcm,4096,&count,0)&&count==4096);
 assert(d->write(owner,pcm,4096,&count,0)==ESP_ERR_TIMEOUT&&count==2048&&!tx->offset);
 tx_complete(tx);tx_complete(tx);tx_complete(tx);
 assert(!d->playback_misses(owner));
 tx_complete(tx);tx_complete(tx);
 assert(d->playback_misses(owner)==2);
 assert(!d->write(owner,pcm,2048,&count,0)&&count==2048&&!tx->offset);
 tx_complete(tx);assert(d->playback_misses(owner)==2);
 tx_complete(tx);assert(d->playback_misses(owner)==3);
#else
 assert(!owner->tx->overflow);
#endif
 assert(!d->playback_capacity(owner,&count)&&count==8192);
#if UVM_AUDIO_OMIT_GAIN
 assert(!d->gain&&last_vol==-40&&!d->volume(owner,0)&&last_vol==-96);
 assert(!d->volume(owner,100)&&last_vol==0&&!d->volume(owner,20)&&last_vol==-40);
#else
 // Output gain adds whole decibels to the volume and survives volume changes.
 assert(last_vol==-40&&!d->gain(owner,12)&&last_vol==-28&&!d->volume(owner,100)&&last_vol==12);
 assert(d->gain(owner,25)==ESP_ERR_INVALID_ARG&&last_vol==12&&!d->volume(owner,0)&&last_vol==-96);
 assert(!d->gain(owner,24)&&last_vol==-96&&!d->volume(owner,50)&&last_vol==-1&&!d->gain(owner,0)&&last_vol==-25&&!d->volume(owner,20));
#endif
#if UVM_AUDIO_OMIT_CAPTURE
 assert(c.data_in==6&&owner->tx->initialized&&owner->tx->enabled);
 assert(!d->write(owner,bytes,2,&count,20)&&count==2);
 io_fail=true;close_fail=true;
 assert(d->close(&owner)==ESP_FAIL&&owner&&channels==1&&i2c_devices==1&&amp_level==1);
 io_fail=false;close_fail=false;
 assert(d->close(&owner)==ESP_OK&&!owner&&!channels&&!i2c_devices);
 // An input-only config cannot silently create a device without a channel.
 c.data_out=-1;
 assert(d->open(&c,16000,1,20,&owner)==ESP_ERR_INVALID_ARG&&!owner&&!channels);
 assert(d->reserve(&c)==ESP_ERR_INVALID_ARG&&!channels);
 c.data_out=8;
#else
 // Speaker-only use reserves the duplex port but allocates only TX DMA.
 assert(owner->tx->initialized&&owner->tx->enabled&&!owner->rx->initialized&&!owner->rx->enabled);
 unsigned init_before=clock_inits;fail_init=clock_inits+1;
 assert(d->read(owner,bytes,2,&count,20)==ESP_FAIL&&count==0&&!owner->rx->initialized);
 // A failed first microphone allocation leaves speaker playback usable.
 assert(!d->write(owner,bytes,2,&count,20)&&count==2&&owner->tx->enabled);
 fail_init=0;assert(!d->read(owner,bytes,2,&count,20)&&count==2&&owner->rx->enabled);
 assert(clock_inits==init_before+2);init_before=clock_inits;
 assert(!d->read(owner,bytes,2,&count,20)&&clock_inits==init_before);
 io_fail=true;close_fail=true;assert(d->close(&owner)==ESP_FAIL&&owner&&channels==2&&i2c_devices==1&&amp_level==1);
 assert(d->playback_capacity(owner,&count)==ESP_ERR_INVALID_STATE);
 assert(d->read(owner,bytes,2,&count,20)==ESP_ERR_INVALID_STATE);io_fail=false;close_fail=false;
 assert(d->close(&owner)==ESP_OK&&!owner&&!channels&&!i2c_devices&&amp_level==1);
 // Closing a playback-only use must release the uninitialized reserved RX.
 init_before=clock_inits;assert(!d->open(&c,16000,1,20,&owner)&&!owner->rx->initialized);
 assert(!d->write(owner,bytes,2,&count,20));assert(!d->close(&owner)&&!owner&&!channels&&!i2c_devices);
 assert(clock_inits==init_before+1);
 c.data_out=-1;unsigned before=amp_configs;assert(!d->open(&c,16000,1,20,&owner)&&!requested_tx&&requested_rx&&codec_mode==ESP_CODEC_DEV_WORK_MODE_ADC&&amp_configs==before);
 assert(d->playback_capacity(owner,&count)==ESP_ERR_NOT_SUPPORTED&&(!d->playback_misses||!d->playback_misses(owner))&&!owner->rx->overflow);
 assert(d->volume(owner,20)==ESP_ERR_NOT_SUPPORTED&&(!d->gain||d->gain(owner,6)==ESP_ERR_NOT_SUPPORTED)&&d->write(owner,bytes,2,&count,20)==ESP_ERR_NOT_SUPPORTED);
 assert(!d->read(owner,bytes,2,&count,20)&&count==2);assert(!d->close(&owner)&&!owner&&!channels&&!i2c_devices);
 c.data_out=8;c.data_in=-1;assert(!d->open(&c,16000,1,20,&owner)&&requested_tx&&!requested_rx&&codec_mode==ESP_CODEC_DEV_WORK_MODE_DAC);
 assert(d->read(owner,bytes,2,&count,20)==ESP_ERR_NOT_SUPPORTED);assert(!d->write(owner,bytes,2,&count,20)&&count==2);assert(!d->close(&owner));
#endif
 // The reservation creates the board's pair and TX ring once, before Wi-Fi takes internal DMA memory.
 c.data_in=6;assert(!channels&&!i2c_devices);
 fail_init=clock_inits+1;assert(d->reserve(&c)==ESP_FAIL&&!channels&&!i2c_devices);fail_init=0;
 unsigned inits=clock_inits,expected_channels=UVM_AUDIO_OMIT_CAPTURE?1:2;
 assert(!d->reserve(&c)&&channels==expected_channels&&requested_tx&&clock_inits==inits+1&&reserved.tx.initialized&&!i2c_devices);
#if UVM_AUDIO_OMIT_CAPTURE
 assert(!requested_rx);
#else
 assert(requested_rx&&!reserved.rx.initialized);
#endif
 assert(d->reserve(&c)==ESP_ERR_INVALID_STATE&&channels==expected_channels);
 // A playback-only open borrows TX, changes only its clock and replaces stale samples with silence.
 expected_rate=44100;c.data_in=-1;
 assert(!d->open(&c,44100,1,20,&owner)&&owner->borrowed&&channels==expected_channels&&clock_inits==inits+1&&reconfigs==1);
#if !UVM_AUDIO_OMIT_CAPTURE
 assert(!owner->rx);
#endif
 assert(owner->tx==reserved.tx.handle&&owner->tx->rate==44100&&owner->tx->silenced&&owner->tx->enabled&&amp_level==0);
#if UVM_AUDIO_STREAM
 assert(!d->playback_misses(owner));
 for(int i=0;i<5;i++)tx_complete(owner->tx);
 assert(d->playback_misses(owner)==2);
#endif
 assert(!d->playback_capacity(owner,&count)&&count==8192&&!d->write(owner,bytes,2,&count,20));
 assert(!d->close(&owner)&&!owner&&channels==expected_channels&&!i2c_devices&&amp_level==1&&!reserved.borrowed&&!reserved.tx.handle->enabled);
#if UVM_AUDIO_OMIT_CAPTURE
 c.data_in=6;
 assert(!d->open(&c,44100,1,20,&owner)&&owner->borrowed&&reconfigs==1&&channels==1&&!owner->tx->offset);
 assert(!d->close(&owner)&&!reserved.tx.handle->enabled&&clock_inits==inits+1);
 expected_rate=16000;
#else
 // Same rate: no clock change. A duplex open initializes the reserved RX on first capture and keeps it.
 c.data_in=6;assert(!d->open(&c,44100,1,20,&owner)&&reconfigs==1&&owner->rx==reserved.rx.handle&&!owner->rx_initialized);
 assert((!d->playback_misses||!d->playback_misses(owner))&&!owner->tx->offset);
 assert(!d->read(owner,bytes,2,&count,20)&&count==2&&clock_inits==inits+2&&reserved.rx.initialized&&reserved.rx.rate==44100);
 assert(!d->close(&owner)&&channels==2&&!reserved.rx.handle->enabled);
 expected_rate=16000;assert(!d->open(&c,16000,1,20,&owner)&&reconfigs==3&&owner->rx_initialized&&owner->tx->rate==16000&&owner->rx->rate==16000);
 assert(!d->read(owner,bytes,2,&count,20)&&clock_inits==inits+2);assert(!d->close(&owner));
#endif
 // A failed clock change returns the pair with an unknown rate; the next open sets it again.
 fail_reconfig=true;assert(d->open(&c,22050,1,20,&owner)==ESP_FAIL&&!owner&&!reserved.borrowed&&!reserved.tx.rate&&channels==expected_channels&&!i2c_devices);
 fail_reconfig=false;unsigned changes=reconfigs;assert(!d->open(&c,16000,1,20,&owner)&&reconfigs==changes+1&&owner->tx->rate==16000);assert(!d->close(&owner));
#if !UVM_AUDIO_OMIT_CAPTURE
 // A capture-only open on the duplex board does not fit the reservation (RX is the TX clock's slave).
 c.data_out=-1;assert(!d->open(&c,16000,1,20,&owner)&&!owner->borrowed&&channels==3&&requested_rx&&!requested_tx);
 assert(!d->close(&owner)&&channels==2&&reserved.tx.handle&&reserved.rx.handle);
#endif
 return 0;
}
`);
	for(const [streaming,noCapture,noGain] of [[0,0,0],[1,0,0],[0,1,1],[1,1,1],[1,1,0],[1,0,1]]){
		const exe=join(dir,`driver-${streaming}-${noCapture}-${noGain}`+(process.platform==='win32'?'.exe':''));
		const flags=['-DUVM_AUDIO_STREAM='+streaming];
		if(noCapture)flags.push('-DUVM_AUDIO_OMIT_CAPTURE=1');
		if(noGain)flags.push('-DUVM_AUDIO_OMIT_GAIN=1');
		const includes=[dir,join(root,'platforms/esp-idf/main'),join(root,'platforms/esp-idf/hal/i2s'),join(root,'platforms/esp-idf/hal/i2c'),
			join(root,'platforms/esp-idf/drivers/audio/es8311'),join(root,'hardware/drivers/audio/es8311'),...['include','interface','device/include'].map(n=>join(codec,n))];
		const build=spawnSync(clang,['-std=c11',...flags,'-Wall','-Wextra','-Werror',...includes.flatMap(p=>['-I',p]),join(dir,'test.c'),'-o',exe],{encoding:'utf8',windowsHide:true,timeout:20000});assert.equal(build.error,undefined);assert.equal(build.status,0,build.stdout+build.stderr);
		const run=spawnSync(exe,[],{encoding:'utf8',windowsHide:true,timeout:5000});assert.equal(run.error,undefined);assert.equal(run.status,0,run.stdout+run.stderr);
	}
 }finally{assert.equal(dirname(dir),out);rmSync(dir,{recursive:true,force:true});}
});

