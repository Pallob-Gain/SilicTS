/* SilicTS ES8311 adapter: native I2S DMA and hardware codec volume.
 * Project license not selected. Uses pinned Apache-2.0 esp_codec_dev 1.3.6.
 * The microphone is analog; ADC/DAC conversion occurs in the ES8311. */
#include <stdlib.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "driver/gpio.h"
#include "driver/i2s_std.h"
#if UVM_AUDIO_STREAM
#include "esp_attr.h"
#endif
#include "es8311_codec.h"
#include "uvm_audio_driver.h"
#include "uvm_i2c.h"

/* A missing selection retains the full driver. The board config always
 * describes the physical wiring, including pins a fixed image won't use. */
#ifndef UVM_AUDIO_OMIT_CAPTURE
#define UVM_AUDIO_OMIT_CAPTURE 0
#endif
#ifndef UVM_AUDIO_OMIT_GAIN
#define UVM_AUDIO_OMIT_GAIN 0
#endif

struct uvm_audio_device {
    audio_codec_ctrl_if_t control;
    const audio_codec_if_t *codec;
    i2c_master_dev_handle_t i2c;
    i2s_chan_handle_t tx;
#if !UVM_AUDIO_OMIT_CAPTURE
    i2s_chan_handle_t rx;
    uint32_t rate;
#endif
#if UVM_AUDIO_STREAM
    uint32_t *tx_misses;
#endif
    uvm_audio_config config;
    esp_err_t control_error;
    bool tx_enabled, amplifier_owned, codec_enabled, closing, borrowed;
#if !UVM_AUDIO_OMIT_CAPTURE
    bool rx_initialized, rx_enabled;
#endif
#if !UVM_AUDIO_OMIT_GAIN
    uint32_t volume, gain;
#endif
};
/* The board's channel pair, created by audio_reserve() at firmware start.
 * Opens with the same port and pins borrow it and closes return it disabled,
 * so its DMA rings are allocated once. A rate of 0 means the clock is unknown. */
typedef struct { i2s_chan_handle_t handle; uint32_t rate; bool initialized; } reserved_channel;
static struct {
    uvm_audio_config config;
    reserved_channel tx;
#if !UVM_AUDIO_OMIT_CAPTURE
    reserved_channel rx;
#endif
    bool borrowed;
} reserved;
static bool control_open(const audio_codec_ctrl_if_t *ctrl) {
    return ((const uvm_audio_device *)ctrl)->i2c != NULL;
}
static int control_read(const audio_codec_ctrl_if_t *ctrl,int reg,int reg_len,void *data,int length) {
    uvm_audio_device *d=(uvm_audio_device *)ctrl;
    if(d->control_error!=ESP_OK)return d->control_error;
    if(reg_len!=1 || length!=1 || !data || reg<0 || reg>255)return d->control_error=ESP_ERR_INVALID_ARG;
    uint8_t address=(uint8_t)reg;
    return d->control_error=i2c_master_transmit_receive(d->i2c,&address,1,data,1,100);
}
static int control_write(const audio_codec_ctrl_if_t *ctrl,int reg,int reg_len,void *data,int length) {
    uvm_audio_device *d=(uvm_audio_device *)ctrl;
    if(d->control_error!=ESP_OK)return d->control_error;
    if(reg_len!=1 || length!=1 || !data || reg<0 || reg>255)return d->control_error=ESP_ERR_INVALID_ARG;
    uint8_t bytes[2]={(uint8_t)reg,*(uint8_t *)data};
    return d->control_error=i2c_master_transmit(d->i2c,bytes,sizeof(bytes),100);
}
static esp_err_t amplifier(uvm_audio_device *d,bool enable) {
    if(!d->amplifier_owned)return ESP_OK;
    return gpio_set_level((gpio_num_t)d->config.amplifier_pin,enable ? !d->config.amplifier_active_low : d->config.amplifier_active_low);
}
static esp_err_t audio_level(uvm_audio_device *d,uint32_t percent,uint32_t gain) {
    if(!d || !d->codec || percent>100 || gain>UVM_AUDIO_MAX_GAIN_DB)return ESP_ERR_INVALID_ARG;
    if(d->closing)return ESP_ERR_INVALID_STATE;
    if(d->config.data_out<0)return ESP_ERR_NOT_SUPPORTED;
    d->control_error=ESP_OK;
    /* Codec hardware gain; no PCM conversions, floating mixing, or software DSP.
     * Volume maps 1..100% to -49.5..0 dB and the output gain adds 0..24 dB. The
     * DAC register reaches +32 dB, which covers that sum after the pinned
     * driver's PA/DAC voltage correction (+3.6 dB here). */
    int error=d->codec->set_vol(d->codec,percent ? ((float)percent-100.0f)*0.5f+(float)gain : -96.0f);
    if(error==ESP_OK)error=d->codec->mute(d->codec,percent==0);
    if(d->control_error!=ESP_OK)error=d->control_error;
#if !UVM_AUDIO_OMIT_GAIN
    if(error==ESP_OK){d->volume=percent;d->gain=gain;}
#endif
    return error;
}
static esp_err_t audio_volume(uvm_audio_device *d,uint32_t percent) {
#if UVM_AUDIO_OMIT_GAIN
    return audio_level(d,percent,0);
#else
    return d ? audio_level(d,percent,d->gain) : ESP_ERR_INVALID_ARG;
#endif
}
#if !UVM_AUDIO_OMIT_GAIN
static esp_err_t audio_gain(uvm_audio_device *d,uint32_t decibels) {
    return d ? audio_level(d,d->volume,decibels) : ESP_ERR_INVALID_ARG;
}
#endif
static esp_err_t audio_close(uvm_audio_device **owner) {
    if(!owner || !*owner)return ESP_OK;
    uvm_audio_device *d=*owner;
    /* Shutdown is prompt: a cancelled write can leave queued DMA data, which
     * must not keep sounding after close/reset. Disable PA before releasing it. */
    d->closing=true;
    esp_err_t error=amplifier(d,false);
    if(error!=ESP_OK)return error;
    if(d->codec){
        if(d->codec_enabled){
            d->control_error=ESP_OK;
            error=d->codec->enable(d->codec,false);
            if(error==ESP_OK)error=d->control_error;
            /* Preserve codec, clocks and I2C ownership when suspension failed.
             * Retrying close can still send the required register sequence. */
            if(error!=ESP_OK)return error;
            d->codec_enabled=false;
        }
        /* Pinned ES8311 owns only this allocation. enable(false) already
         * performs suspend; close() repeats it but discards register failures. */
        free((void *)d->codec);d->codec=NULL;
    }
    if(d->tx_enabled){esp_err_t e=i2s_channel_disable(d->tx);if(e==ESP_OK)d->tx_enabled=false;else error=e;}
    bool enabled=d->tx_enabled;
#if !UVM_AUDIO_OMIT_CAPTURE
    if(d->rx_enabled){esp_err_t e=i2s_channel_disable(d->rx);if(e==ESP_OK)d->rx_enabled=false;else error=e;}
    enabled=enabled || d->rx_enabled;
#endif
    if(d->borrowed){
        /* Return the reserved pair disabled; its DMA rings stay allocated. */
        if(!enabled){
            d->tx=NULL;
#if !UVM_AUDIO_OMIT_CAPTURE
            d->rx=NULL;
#endif
            d->borrowed=reserved.borrowed=false;
        }
    }else{
        if(d->tx && !d->tx_enabled){esp_err_t e=i2s_del_channel(d->tx);if(e==ESP_OK)d->tx=NULL;else error=e;}
#if !UVM_AUDIO_OMIT_CAPTURE
        if(d->rx && !d->rx_enabled){esp_err_t e=i2s_del_channel(d->rx);if(e==ESP_OK)d->rx=NULL;else error=e;}
#endif
    }
    if(d->i2c){esp_err_t e=uvm_i2c_device_close(d->i2c);if(e==ESP_OK)d->i2c=NULL;else error=e;}
    if(error!=ESP_OK)return error;
#if !UVM_AUDIO_OMIT_CAPTURE
    if(d->rx)return ESP_FAIL;
#endif
    if(d->tx || d->i2c)return ESP_FAIL;
    if(d->amplifier_owned)gpio_reset_pin((gpio_num_t)d->config.amplifier_pin);
    free(d);*owner=NULL;return ESP_OK;
}
static i2s_std_config_t audio_bus_config(const uvm_audio_config *config,uint32_t rate) {
    i2s_std_config_t bus={
        .clk_cfg=I2S_STD_CLK_DEFAULT_CONFIG(rate),
        .slot_cfg=I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT,I2S_SLOT_MODE_MONO),
        .gpio_cfg={.mclk=config->mclk,.bclk=config->bclk,.ws=config->ws,.dout=config->data_out,
            .din=UVM_AUDIO_OMIT_CAPTURE?-1:config->data_in},
    };
    bus.clk_cfg.mclk_multiple=I2S_MCLK_MULTIPLE_256;
    bus.slot_cfg.slot_mask=I2S_STD_SLOT_LEFT;
    return bus;
}
#define TX_DMA_DESCRIPTORS 4
static i2s_chan_config_t audio_channel_config(uint32_t port) {
    i2s_chan_config_t channel=I2S_CHANNEL_DEFAULT_CONFIG(port,I2S_ROLE_MASTER);
    /* One active S16 mono slot. IDF keeps a partial descriptor's write
     * offset even if DMA has already recycled it. The PCM worker submits
     * whole blocks, including any zero-padded tail, to avoid that stale offset. */
    channel.dma_desc_num=TX_DMA_DESCRIPTORS;
    channel.dma_frame_num=UVM_AUDIO_TX_BLOCK_BYTES/sizeof(int16_t);
    channel.auto_clear=true;
    return channel;
}
#if UVM_AUDIO_STREAM
/* A reserved channel outlives individual devices. Keep the ISR context in
 * internal memory for the lifetime of the port, independent of heap placement. */
static DRAM_ATTR uint32_t tx_misses[SOC_I2S_NUM];
static bool IRAM_ATTR tx_queue_overflow(i2s_chan_handle_t tx,i2s_event_data_t *event,void *context) {
    (void)tx;(void)event;
    /* The TX interrupt is the sole writer while enabled. IDF discards the
     * oldest unfilled descriptor when it reaches the head of the DMA ring. */
    uint32_t *misses=context;
    __atomic_store_n(misses,__atomic_load_n(misses,__ATOMIC_RELAXED)+1u,__ATOMIC_RELAXED);
    return false;
}
static uint32_t audio_playback_misses(uvm_audio_device *d) {
    return d && d->tx_misses ? __atomic_load_n(d->tx_misses,__ATOMIC_RELAXED) : 0;
}
static esp_err_t monitor_playback(uvm_audio_device *d) {
    i2s_chan_info_t info;
    esp_err_t error=i2s_channel_get_info(d->tx,&info);
    if(error!=ESP_OK)return error;
    /* IDF can adjust the requested frame count for alignment or size limits. */
    if((unsigned)info.id>=SOC_I2S_NUM || info.total_dma_buf_size!=TX_DMA_DESCRIPTORS*UVM_AUDIO_TX_BLOCK_BYTES)
        return ESP_ERR_INVALID_STATE;
    d->tx_misses=&tx_misses[info.id];
    __atomic_store_n(d->tx_misses,0,__ATOMIC_RELAXED);
    const i2s_event_callbacks_t events={.on_send_q_ovf=tx_queue_overflow};
    return i2s_channel_register_event_callback(d->tx,&events,d->tx_misses);
}
#endif
/* Initialize a reserved channel, or bring it to the device rate. Only the clock
 * depends on the rate: slots, pins and the DMA ring stay as reserved. */
static esp_err_t reserved_prepare(reserved_channel *c,uint32_t rate) {
    i2s_std_config_t bus=audio_bus_config(&reserved.config,rate);
    esp_err_t error;
    if(!c->initialized){
        error=i2s_channel_init_std_mode(c->handle,&bus);
        if(error==ESP_OK){c->initialized=true;c->rate=rate;}
        return error;
    }
    if(c->rate==rate)return ESP_OK;
    c->rate=0;
    error=i2s_channel_reconfig_std_clock(c->handle,&bus.clk_cfg);
    if(error==ESP_OK)c->rate=rate;
    return error;
}
/* A reused TX ring can still hold PCM queued before the previous close (auto
 * clear only zeroes sent descriptors); overwrite it with silence before enabling. */
static esp_err_t reserved_silence(i2s_chan_handle_t tx) {
    static const uint8_t zero[512];
    size_t loaded;
    do{esp_err_t error=i2s_channel_preload_data(tx,zero,sizeof(zero),&loaded);if(error!=ESP_OK)return error;}while(loaded);
    return ESP_OK;
}
static bool usable_config(const uvm_audio_config *config) {
    return config && config->mclk>=0 && (config->data_out>=0 || (!UVM_AUDIO_OMIT_CAPTURE && config->data_in>=0));
}
static bool has_reservation(void) {
#if !UVM_AUDIO_OMIT_CAPTURE
    if(reserved.rx.handle)return true;
#endif
    return reserved.tx.handle!=NULL;
}
/* Wi-Fi initialization takes most internal DMA memory, after which a new 8 KiB
 * TX ring fails with ESP_ERR_NO_MEM. Create the board's channels and the ring
 * the first open needs while that memory is free, and keep them for the
 * firmware's lifetime. A duplex board's RX ring is still allocated on first
 * capture. */
static esp_err_t audio_reserve(const uvm_audio_config *config) {
    if(!usable_config(config))return ESP_ERR_INVALID_ARG;
    if(has_reservation())return ESP_ERR_INVALID_STATE;
    i2s_chan_config_t channel=audio_channel_config(config->port);
    i2s_chan_handle_t *rx=NULL;
    reserved_channel *first=&reserved.tx;
#if !UVM_AUDIO_OMIT_CAPTURE
    if(config->data_in>=0)rx=&reserved.rx.handle;
    if(config->data_out<0)first=&reserved.rx;
#endif
    esp_err_t error=i2s_new_channel(&channel,config->data_out>=0?&reserved.tx.handle:NULL,rx);
    if(error==ESP_OK){
        reserved.config=*config;
        /* Any supported rate: each open reconfigures the clock. */
        error=reserved_prepare(first,16000);
        if(error==ESP_OK)return ESP_OK;
        if(reserved.tx.handle)(void)i2s_del_channel(reserved.tx.handle);
        if(rx && *rx)(void)i2s_del_channel(*rx);
    }
    memset(&reserved,0,sizeof(reserved));
    return error;
}
/* The reserved pair serves opens that use the same port and pins. On a duplex
 * board RX is the TX clock's slave, so a capture-only open does not fit and
 * allocates its own channel (which fails while the port is reserved). */
static bool reservation_fits(const uvm_audio_config *c) {
    const uvm_audio_config *r=&reserved.config;
    return has_reservation() && !reserved.borrowed && c->port==r->port && c->mclk==r->mclk &&
        c->bclk==r->bclk && c->ws==r->ws && c->data_out==r->data_out &&
        (UVM_AUDIO_OMIT_CAPTURE || c->data_in<0 || c->data_in==r->data_in);
}
#if !UVM_AUDIO_OMIT_CAPTURE
static esp_err_t audio_start_capture(uvm_audio_device *d) {
    if(!d->rx || d->closing)return ESP_ERR_INVALID_STATE;
    if(!d->rx_initialized){
        esp_err_t error;
        if(d->borrowed)error=reserved_prepare(&reserved.rx,d->rate);
        else{i2s_std_config_t bus=audio_bus_config(&d->config,d->rate);error=i2s_channel_init_std_mode(d->rx,&bus);}
        if(error!=ESP_OK)return error;
        d->rx_initialized=true;
    }
    if(!d->rx_enabled){
        esp_err_t error=i2s_channel_enable(d->rx);
        if(error!=ESP_OK)return error;
        d->rx_enabled=true;
    }
    return ESP_OK;
}
#endif
static esp_err_t audio_open(const uvm_audio_config *config,uint32_t rate,uint32_t channels,uint32_t volume,uvm_audio_device **owner) {
    if(!usable_config(config) || !owner || *owner || channels!=1 || volume>100 ||
       (rate!=8000 && rate!=11025 && rate!=12000 && rate!=16000 && rate!=22050 && rate!=24000 && rate!=32000 && rate!=44100 && rate!=48000))return ESP_ERR_INVALID_ARG;
    uvm_audio_device *d=calloc(1,sizeof(*d));if(!d)return ESP_ERR_NO_MEM;
    *owner=d;d->config=*config;
#if !UVM_AUDIO_OMIT_CAPTURE
    d->rate=rate;
#endif
    esp_err_t error=ESP_OK;
    if(config->amplifier_pin>=0 && config->data_out>=0){
        gpio_config_t gpio={.pin_bit_mask=1ULL<<config->amplifier_pin,.mode=GPIO_MODE_OUTPUT};
        /* Program the inactive latch before changing direction. */
        error=gpio_set_level((gpio_num_t)config->amplifier_pin,config->amplifier_active_low);
        if(error==ESP_OK)error=gpio_config(&gpio);
        if(error!=ESP_OK)goto failed;
        d->amplifier_owned=true;
    }
    error=uvm_i2c_device_open(config->control_port,config->sda,config->scl,config->control_hz,config->address,&d->i2c);
    if(error!=ESP_OK)goto failed;
    d->control=(audio_codec_ctrl_if_t){.is_open=control_open,.read_reg=control_read,.write_reg=control_write};
    if(reservation_fits(config)){
        d->borrowed=reserved.borrowed=true;
        d->tx=config->data_out>=0?reserved.tx.handle:NULL;
        if(d->tx){error=reserved_prepare(&reserved.tx,rate);if(error==ESP_OK)error=reserved_silence(d->tx);if(error!=ESP_OK)goto failed;}
#if !UVM_AUDIO_OMIT_CAPTURE
        d->rx=config->data_in>=0?reserved.rx.handle:NULL;
        if(d->rx && reserved.rx.initialized){error=reserved_prepare(&reserved.rx,rate);if(error!=ESP_OK)goto failed;d->rx_initialized=true;}
#endif
    }else{
        i2s_chan_config_t channel=audio_channel_config(config->port);
        i2s_chan_handle_t *rx=NULL;
#if !UVM_AUDIO_OMIT_CAPTURE
        if(config->data_in>=0)rx=&d->rx;
#endif
        error=i2s_new_channel(&channel,config->data_out>=0?&d->tx:NULL,rx);if(error!=ESP_OK)goto failed;
        i2s_std_config_t bus=audio_bus_config(config,rate);
        if(d->tx){error=i2s_channel_init_std_mode(d->tx,&bus);if(error!=ESP_OK)goto failed;}
    }
    if(d->tx){
#if UVM_AUDIO_STREAM
        error=monitor_playback(d);if(error!=ESP_OK)goto failed;
#endif
        error=i2s_channel_enable(d->tx);if(error!=ESP_OK)goto failed;
        d->tx_enabled=true;
    }
    es8311_codec_cfg_t codec={.ctrl_if=&d->control,.codec_mode=d->tx?ESP_CODEC_DEV_WORK_MODE_DAC:0,
        .pa_pin=-1,.master_mode=false,.use_mclk=true,.digital_mic=false,.no_dac_ref=true,.mclk_div=256,
        .hw_gain={.pa_voltage=5.0f,.codec_dac_voltage=3.3f}};
#if !UVM_AUDIO_OMIT_CAPTURE
    /* Reserve the paired RX channel now, but allocate its 8192-byte DMA ring
     * only when capture is requested. Speaker-only PCM on a duplex board must
     * not consume microphone DMA memory. RX uses the already-running TX clock;
     * initialization does not stop/reconfigure the TX DMA channel. */
    if(d->rx && !d->tx){error=audio_start_capture(d);if(error!=ESP_OK)goto failed;}
    if(d->rx)codec.codec_mode|=ESP_CODEC_DEV_WORK_MODE_ADC;
#endif
    /* PA is owned here, remaining muted throughout partial initialization. */
    d->codec=es8311_codec_new(&codec);
    if(!d->codec){error=d->control_error==ESP_OK?ESP_FAIL:d->control_error;goto failed;}
    esp_codec_dev_sample_info_t sample={.bits_per_sample=16,.channel=1,.channel_mask=1,.sample_rate=rate,.mclk_multiple=256};
    error=d->codec->set_fs(d->codec,&sample);
    /* Upstream set_fs ignores individual register errors; our control adapter
     * latches the first failure and refuses all later writes in that operation. */
    if(error==ESP_OK)error=d->control_error;
    if(error!=ESP_OK)goto failed;
    error=d->codec->enable(d->codec,true);if(error==ESP_OK)error=d->control_error;if(error!=ESP_OK)goto failed;d->codec_enabled=true;
#if !UVM_AUDIO_OMIT_CAPTURE
    if(d->rx){error=d->codec->set_mic_gain(d->codec,24.0f);if(error==ESP_OK)error=d->control_error;if(error!=ESP_OK)goto failed;}
#endif
    if(d->tx){error=audio_volume(d,volume);if(error!=ESP_OK)goto failed;}
    error=amplifier(d,true);if(error!=ESP_OK)goto failed;
    return ESP_OK;
failed:
    /* Retain the partial owner on cleanup failure so a later shutdown can retry. */
    audio_close(owner);return error;
}
#if !UVM_AUDIO_OMIT_CAPTURE
static esp_err_t audio_read(uvm_audio_device *d,void *bytes,size_t length,size_t *actual,uint32_t timeout) {
    if(!d || !bytes || !actual || length>4096 || (length&1))return ESP_ERR_INVALID_ARG;
    if(d->config.data_in<0)return ESP_ERR_NOT_SUPPORTED;
    *actual=0;
    esp_err_t error=audio_start_capture(d);
    if(error!=ESP_OK)return error;
    return i2s_channel_read(d->rx,bytes,length,actual,timeout);
}
#endif
static esp_err_t audio_write(uvm_audio_device *d,const void *bytes,size_t length,size_t *actual,uint32_t timeout) {
    if(!d || !bytes || !actual || length>4096 || (length&1))return ESP_ERR_INVALID_ARG;
    if(d->config.data_out<0)return ESP_ERR_NOT_SUPPORTED;
    if(!d->tx_enabled || d->closing)return ESP_ERR_INVALID_STATE;
    return i2s_channel_write(d->tx,bytes,length,actual,timeout);
}
static esp_err_t audio_playback_capacity(uvm_audio_device *d,size_t *bytes) {
    if(!d || !bytes)return ESP_ERR_INVALID_ARG;
    if(d->config.data_out<0)return ESP_ERR_NOT_SUPPORTED;
    if(!d->tx_enabled || d->closing)return ESP_ERR_INVALID_STATE;
    i2s_chan_info_t info;
    esp_err_t error=i2s_channel_get_info(d->tx,&info);
    if(error==ESP_OK)*bytes=info.total_dma_buf_size;
    return error;
}
const uvm_audio_driver *uvm_audio_es8311_driver(void) {
    static const uvm_audio_driver driver={
        .open=audio_open,.write=audio_write,.volume=audio_volume,.close=audio_close,
        .playback_capacity=audio_playback_capacity,.reserve=audio_reserve,
#if !UVM_AUDIO_OMIT_CAPTURE
        .read=audio_read,
#endif
#if !UVM_AUDIO_OMIT_GAIN
        .gain=audio_gain,
#endif
#if UVM_AUDIO_STREAM
        .playback_misses=audio_playback_misses,
#endif
        .playback_block_bytes=UVM_AUDIO_TX_BLOCK_BYTES
    };
    return &driver;
}
