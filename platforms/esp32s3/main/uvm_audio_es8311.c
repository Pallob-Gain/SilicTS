/* SilicTS ES8311 adapter: native I2S DMA and hardware codec volume.
 * Project license not selected. Uses pinned Apache-2.0 esp_codec_dev 1.3.6.
 * The microphone is analog; ADC/DAC conversion occurs in the ES8311. */
#include <stdlib.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "driver/gpio.h"
#include "driver/i2s_std.h"
#include "es8311_codec.h"
#include "uvm_audio_driver.h"
#include "uvm_i2c.h"

struct uvm_audio_device {
    audio_codec_ctrl_if_t control;
    const audio_codec_if_t *codec;
    i2c_master_dev_handle_t i2c;
    i2s_chan_handle_t tx, rx;
    uvm_audio_config config;
    esp_err_t control_error;
    bool tx_enabled, rx_initialized, rx_enabled, amplifier_owned, codec_enabled, closing;
    uint32_t rate;
};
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
static esp_err_t audio_volume(uvm_audio_device *d,uint32_t percent) {
    if(!d || !d->codec || percent>100)return ESP_ERR_INVALID_ARG;
    if(d->closing)return ESP_ERR_INVALID_STATE;
    if(d->config.data_out<0)return ESP_ERR_NOT_SUPPORTED;
    d->control_error=ESP_OK;
    /* Codec hardware gain; no PCM conversions, floating mixing, or software DSP. */
    int error=d->codec->set_vol(d->codec,percent ? ((float)percent-100.0f)*0.5f : -96.0f);
    if(error==ESP_OK)error=d->codec->mute(d->codec,percent==0);
    return d->control_error!=ESP_OK ? d->control_error : error;
}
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
    if(d->rx_enabled){esp_err_t e=i2s_channel_disable(d->rx);if(e==ESP_OK)d->rx_enabled=false;else error=e;}
    if(d->tx && !d->tx_enabled){esp_err_t e=i2s_del_channel(d->tx);if(e==ESP_OK)d->tx=NULL;else error=e;}
    if(d->rx && !d->rx_enabled){esp_err_t e=i2s_del_channel(d->rx);if(e==ESP_OK)d->rx=NULL;else error=e;}
    if(d->i2c){esp_err_t e=uvm_i2c_device_close(d->i2c);if(e==ESP_OK)d->i2c=NULL;else error=e;}
    if(d->tx || d->rx || d->i2c || error!=ESP_OK)return error==ESP_OK?ESP_FAIL:error;
    if(d->amplifier_owned)gpio_reset_pin((gpio_num_t)d->config.amplifier_pin);
    free(d);*owner=NULL;return ESP_OK;
}
static i2s_std_config_t audio_bus_config(const uvm_audio_device *d) {
    const uvm_audio_config *config=&d->config;
    i2s_std_config_t bus={
        .clk_cfg=I2S_STD_CLK_DEFAULT_CONFIG(d->rate),
        .slot_cfg=I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT,I2S_SLOT_MODE_MONO),
        .gpio_cfg={.mclk=config->mclk,.bclk=config->bclk,.ws=config->ws,.dout=config->data_out,.din=config->data_in},
    };
    bus.clk_cfg.mclk_multiple=I2S_MCLK_MULTIPLE_256;
    bus.slot_cfg.slot_mask=I2S_STD_SLOT_LEFT;
    return bus;
}
static esp_err_t audio_start_capture(uvm_audio_device *d) {
    if(!d->rx || d->closing)return ESP_ERR_INVALID_STATE;
    if(!d->rx_initialized){
        i2s_std_config_t bus=audio_bus_config(d);
        esp_err_t error=i2s_channel_init_std_mode(d->rx,&bus);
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
static esp_err_t audio_open(const uvm_audio_config *config,uint32_t rate,uint32_t channels,uint32_t volume,uvm_audio_device **owner) {
    if(!config || !owner || *owner || config->mclk<0 || (config->data_out<0 && config->data_in<0) || channels!=1 || volume>100 ||
       (rate!=8000 && rate!=11025 && rate!=12000 && rate!=16000 && rate!=22050 && rate!=24000 && rate!=32000 && rate!=44100 && rate!=48000))return ESP_ERR_INVALID_ARG;
    uvm_audio_device *d=calloc(1,sizeof(*d));if(!d)return ESP_ERR_NO_MEM;
    *owner=d;d->config=*config;d->rate=rate;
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
    i2s_chan_config_t channel=I2S_CHANNEL_DEFAULT_CONFIG(config->port,I2S_ROLE_MASTER);
    /* Roughly 256 ms of buffered mono 16-bit PCM at 16 kHz (8192 bytes per
     * direction). The runtime owner thread shares rendering, touch polling and
     * PCM submission; this depth absorbs a full SPI display flush between
     * chunk submissions. Each 2048-byte descriptor divides the 4096-byte PCM
     * chunk limit exactly, avoiding partial DMA descriptors at chunk boundaries. */
    channel.dma_desc_num=4;channel.dma_frame_num=1024;channel.auto_clear=true;
    error=i2s_new_channel(&channel,config->data_out>=0?&d->tx:NULL,config->data_in>=0?&d->rx:NULL);if(error!=ESP_OK)goto failed;
    i2s_std_config_t bus=audio_bus_config(d);
    if(d->tx){error=i2s_channel_init_std_mode(d->tx,&bus);if(error!=ESP_OK)goto failed;}
    if(d->tx){error=i2s_channel_enable(d->tx);if(error!=ESP_OK)goto failed;d->tx_enabled=true;}
    /* Reserve the paired RX channel now, but allocate its 8192-byte DMA ring
     * only when capture is requested. Speaker-only PCM on a duplex board must
     * not consume microphone DMA memory. RX uses the already-running TX clock;
     * initialization does not stop/reconfigure the TX DMA channel. */
    if(d->rx && !d->tx){error=audio_start_capture(d);if(error!=ESP_OK)goto failed;}
    es8311_codec_cfg_t codec={.ctrl_if=&d->control,.codec_mode=(d->tx?ESP_CODEC_DEV_WORK_MODE_DAC:0)|(d->rx?ESP_CODEC_DEV_WORK_MODE_ADC:0),
        .pa_pin=-1,.master_mode=false,.use_mclk=true,.digital_mic=false,.no_dac_ref=true,.mclk_div=256,
        .hw_gain={.pa_voltage=5.0f,.codec_dac_voltage=3.3f}};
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
    if(d->rx){error=d->codec->set_mic_gain(d->codec,24.0f);if(error==ESP_OK)error=d->control_error;if(error!=ESP_OK)goto failed;}
    if(d->tx){error=audio_volume(d,volume);if(error!=ESP_OK)goto failed;}
    error=amplifier(d,true);if(error!=ESP_OK)goto failed;
    return ESP_OK;
failed:
    /* Retain the partial owner on cleanup failure so a later shutdown can retry. */
    audio_close(owner);return error;
}
static esp_err_t audio_read(uvm_audio_device *d,void *bytes,size_t length,size_t *actual,uint32_t timeout) {
    if(!d || !bytes || !actual || length>4096 || (length&1))return ESP_ERR_INVALID_ARG;
    if(d->config.data_in<0)return ESP_ERR_NOT_SUPPORTED;
    *actual=0;
    esp_err_t error=audio_start_capture(d);
    if(error!=ESP_OK)return error;
    return i2s_channel_read(d->rx,bytes,length,actual,timeout);
}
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
    static const uvm_audio_driver driver={audio_open,audio_read,audio_write,audio_volume,audio_close,audio_playback_capacity};
    return &driver;
}
