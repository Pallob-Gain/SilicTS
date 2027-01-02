// SilicTS ES8311 driver lifecycle and duplex selection fault tests. MIT licensed.
import { nativeDriver } from '../hardware/drivers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync,mkdtempSync,writeFileSync,rmSync } from 'node:fs';
import { join,resolve,dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findClang } from '../tools/aot.mjs';
const root=resolve(import.meta.dirname,'..');
let clang,missing;try{clang=findClang();}catch(e){missing=e.message;}
test('ES8311 keeps TX DMA and reservations with optional capture and output gain',{skip:missing&&process.env.UVM_REQUIRE_LLVM!=='1'?missing:false},()=>{
 assert.ok(!missing,missing);
 const { driver, native } = nativeDriver('audio', 'es8311', { chip: 'esp32s3' });
 assert.deepEqual(native.sources, ['es8311.c']);
 const out=join(root,'out');mkdirSync(out,{recursive:true});const dir=mkdtempSync(join(out,'audio-es8311-'));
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
typedef int i2s_port_t;
typedef struct channel *i2s_chan_handle_t;
#define SOC_I2S_NUM 2
typedef struct{int id;size_t total_dma_buf_size;}i2s_chan_info_t;
typedef struct{size_t size;}i2s_event_data_t;
typedef bool (*i2s_isr_callback_t)(i2s_chan_handle_t,i2s_event_data_t*,void*);
typedef struct{i2s_isr_callback_t on_send_q_ovf,on_sent;}i2s_event_callbacks_t;
int i2s_channel_register_event_callback(i2s_chan_handle_t,const i2s_event_callbacks_t*,void*);
typedef struct{int id,dma_desc_num,dma_frame_num;bool auto_clear;}i2s_chan_config_t;
typedef struct{uint32_t rate; int mclk_multiple;}i2s_std_clk_config_t;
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
#include <string.h>
#include "es8311.c"
struct channel{
 bool tx,initialized,enabled,silenced;
 int rate;
 size_t loaded,available,offset;
 i2s_isr_callback_t overflow;
 void *context;
};
static size_t ring_bytes=8192;
static bool fail_register;
static unsigned channels,i2c_devices,amp_configs,amp_level,clock_inits,reconfigs;
static bool requested_tx,requested_rx,io_fail,fail_reconfig;
static uint8_t registers[256];
static unsigned fail_init,fail_once_reg;
int gpio_set_level(gpio_num_t pin,int level){assert(pin==1);amp_level=level;return ESP_OK;}
int gpio_config(const gpio_config_t*c){assert(c->pin_bit_mask==2);amp_configs++;return ESP_OK;}
int gpio_reset_pin(gpio_num_t pin){assert(pin==1);return ESP_OK;}
int uvm_i2c_device_open(uint32_t port,uint32_t sda,uint32_t scl,uint32_t hz,uint32_t address,i2c_master_dev_handle_t*d){assert(port==0&&sda==16&&scl==15&&hz==400000&&address==24);memset(registers,0,sizeof(registers));*d=registers;i2c_devices++;return ESP_OK;}
int uvm_i2c_device_close(i2c_master_dev_handle_t d){assert(d&&i2c_devices);i2c_devices--;return ESP_OK;}
int i2c_master_transmit_receive(i2c_master_dev_handle_t d,const void *reg,size_t reg_size,void *data,size_t size,int timeout){
 assert(d==registers&&i2c_devices==1&&reg&&data&&reg_size==1&&size==1&&timeout==100);
 if(io_fail)return ESP_FAIL;
 *(uint8_t*)data=registers[*(const uint8_t*)reg];
 return ESP_OK;
}
int i2c_master_transmit(i2c_master_dev_handle_t d,const void *data,size_t size,int timeout){
 assert(d==registers&&i2c_devices==1&&data&&size==2&&timeout==100);
 if(io_fail)return ESP_FAIL;
 const uint8_t *bytes=data;
 if(fail_once_reg&&bytes[0]==fail_once_reg){fail_once_reg=0;return ESP_FAIL;}
 registers[bytes[0]]=bytes[1];
 return ESP_OK;
}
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
// The actual portable driver must select 16-bit Philips I2S and the correct
// analog path. Both serial ports use bit 6 to disable the corresponding path.
static void check_codec(const uvm_audio_device *owner,int rate,bool playback,bool capture){
 assert((registers[0x09]&0x5f)==(playback?0x0c:0x4c));
 assert((registers[0x0a]&0x5f)==(capture?0x0c:0x4c));
 assert((registers[0x04]&0x7f)==(rate<=16000?0x20:0x10));
 assert(!(registers[0x14]&0x40)&&registers[0x44]==0x08);
 if(playback)assert(owner->tx->enabled&&owner->tx->rate==rate);
 if(capture)assert(registers[0x16]==4); // Analog microphone gain +24 dB.
}
static void check_level(uint8_t code,bool muted){
 assert(registers[0x32]==code);
 assert((registers[0x31]&0x60)==(muted?0x60:0));
}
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
 // A transient clock setup error is cleaned up. If even suspend fails,
 // retain the owner for a safe retry, with the amplifier disabled.
 fail_once_reg=0x06;
 assert(d->open(&c,16000,1,20,&owner)==ESP_FAIL&&!owner&&!channels&&!i2c_devices&&amp_level==1);
 assert(!fail_once_reg&&registers[0x0d]==0xfc);
 io_fail=true;
 assert(d->open(&c,16000,1,20,&owner)==ESP_FAIL&&owner&&channels&&i2c_devices==1&&amp_level==1);
 assert(d->write(owner,bytes,2,&count,20)==ESP_ERR_INVALID_STATE);
 io_fail=false;
 assert(!d->close(&owner)&&!owner&&!channels&&!i2c_devices&&amp_level==1);
 assert(d->open(&c,16000,1,20,&owner)==ESP_OK&&owner&&requested_tx&&amp_level==0);
 check_codec(owner,16000,true,!UVM_AUDIO_OMIT_CAPTURE);
#if UVM_AUDIO_OMIT_CAPTURE
 assert(!d->read&&!requested_rx&&channels==1);
#else
 assert(d->read&&requested_rx&&channels==2);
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
 // Compare the hardware register values after the board's 5 V / 3.3 V
 // compensation, including mute at zero even with gain enabled.
 check_level(118,false);
 io_fail=true;
 assert(d->volume(owner,85)==ESP_FAIL);
 io_fail=false;
 check_level(118,false);
#if UVM_AUDIO_OMIT_GAIN
 assert(!d->gain&&!d->volume(owner,0));check_level(6,true);
 assert(!d->volume(owner,100));check_level(198,false);
 assert(!d->volume(owner,20));check_level(118,false);
#else
 assert(!d->gain(owner,12));check_level(142,false);
 assert(!d->volume(owner,100));check_level(222,false);
 assert(d->gain(owner,25)==ESP_ERR_INVALID_ARG);check_level(222,false);
 assert(!d->volume(owner,0));check_level(6,true);
 assert(!d->gain(owner,24));check_level(6,true);
 assert(!d->volume(owner,50));check_level(196,false);
 assert(!d->gain(owner,0));check_level(148,false);
 assert(!d->volume(owner,20));check_level(118,false);
#endif
#if UVM_AUDIO_OMIT_CAPTURE
 assert(c.data_in==6&&owner->tx->initialized&&owner->tx->enabled);
 assert(!d->write(owner,bytes,2,&count,20)&&count==2);
 io_fail=true;
 assert(d->close(&owner)==ESP_FAIL&&owner&&channels==1&&i2c_devices==1&&amp_level==1);
 io_fail=false;
 assert(d->close(&owner)==ESP_OK&&!owner&&!channels&&!i2c_devices);
 assert(registers[0x0d]==0xfc&&registers[0x01]==0&&registers[0x32]==0);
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
 io_fail=true;assert(d->close(&owner)==ESP_FAIL&&owner&&channels==2&&i2c_devices==1&&amp_level==1);
 assert(d->playback_capacity(owner,&count)==ESP_ERR_INVALID_STATE);
 assert(d->read(owner,bytes,2,&count,20)==ESP_ERR_INVALID_STATE);io_fail=false;
 assert(d->close(&owner)==ESP_OK&&!owner&&!channels&&!i2c_devices&&amp_level==1);
 assert(registers[0x0d]==0xfc&&registers[0x01]==0&&registers[0x32]==0);
 // Closing a playback-only use must release the uninitialized reserved RX.
 init_before=clock_inits;assert(!d->open(&c,16000,1,20,&owner)&&!owner->rx->initialized);
 assert(!d->write(owner,bytes,2,&count,20));assert(!d->close(&owner)&&!owner&&!channels&&!i2c_devices);
 assert(clock_inits==init_before+1);
 c.data_out=-1;unsigned before=amp_configs;assert(!d->open(&c,16000,1,20,&owner)&&!requested_tx&&requested_rx&&amp_configs==before);
 check_codec(owner,16000,false,true);
 assert(owner->rx->enabled&&owner->rx->rate==16000);
 assert(d->playback_capacity(owner,&count)==ESP_ERR_NOT_SUPPORTED&&(!d->playback_misses||!d->playback_misses(owner))&&!owner->rx->overflow);
 assert(d->volume(owner,20)==ESP_ERR_NOT_SUPPORTED&&(!d->gain||d->gain(owner,6)==ESP_ERR_NOT_SUPPORTED)&&d->write(owner,bytes,2,&count,20)==ESP_ERR_NOT_SUPPORTED);
 assert(!d->read(owner,bytes,2,&count,20)&&count==2);assert(!d->close(&owner)&&!owner&&!channels&&!i2c_devices);
 c.data_out=8;c.data_in=-1;assert(!d->open(&c,16000,1,20,&owner)&&requested_tx&&!requested_rx);
 check_codec(owner,16000,true,false);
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
 c.data_in=-1;
 assert(!d->open(&c,44100,1,20,&owner)&&owner->borrowed&&channels==expected_channels&&clock_inits==inits+1&&reconfigs==1);
#if !UVM_AUDIO_OMIT_CAPTURE
 assert(!owner->rx);
#endif
 check_codec(owner,44100,true,false);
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
#else
 // Same rate: no clock change. A duplex open initializes the reserved RX on first capture and keeps it.
 c.data_in=6;assert(!d->open(&c,44100,1,20,&owner)&&reconfigs==1&&owner->rx==reserved.rx.handle&&!owner->rx_initialized);
 assert((!d->playback_misses||!d->playback_misses(owner))&&!owner->tx->offset);
 assert(!d->read(owner,bytes,2,&count,20)&&count==2&&clock_inits==inits+2&&reserved.rx.initialized&&reserved.rx.rate==44100);
 assert(!d->close(&owner)&&channels==2&&!reserved.rx.handle->enabled);
 assert(!d->open(&c,16000,1,20,&owner)&&reconfigs==3&&owner->rx_initialized&&owner->tx->rate==16000&&owner->rx->rate==16000);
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
		const flags=['-DUVM_AUDIO_STREAM='+streaming, ...driver.halDefines.map(flag => '-D'+flag)];
		if(noCapture)flags.push('-DUVM_AUDIO_OMIT_CAPTURE=1');
		if(noGain)flags.push('-DUVM_AUDIO_OMIT_GAIN=1');
		const includes=[dir, driver.baseDirectory, ...driver.halDirectories];
		if(streaming && !noCapture && !noGain){
			// C++ driver authors get the same HAL and an unmangled native factory.
			const check=spawnSync(clang,['-x','c++','-std=c++20','-fsyntax-only',...flags,
				...includes.flatMap(p=>['-I',p]),join(driver.baseDirectory,native.sources[0])],
				{encoding:'utf8',windowsHide:true,timeout:20000});
			assert.ifError(check.error);
			assert.equal(check.status,0,check.stderr);
		}
		const build=spawnSync(clang,['-std=c11',...flags,'-Wall','-Wextra','-Werror',...includes.flatMap(p=>['-I',p]),join(dir,'test.c'),'-o',exe],{encoding:'utf8',windowsHide:true,timeout:20000});assert.equal(build.error,undefined);assert.equal(build.status,0,build.stdout+build.stderr);
		const run=spawnSync(exe,[],{encoding:'utf8',windowsHide:true,timeout:5000});assert.equal(run.error,undefined);assert.equal(run.status,0,run.stdout+run.stderr);
	}
 }finally{assert.equal(dirname(dir),out);rmSync(dir,{recursive:true,force:true});}
});

