/* uVM ESP32-S3 peripheral bridge. Project license not yet selected. */
#pragma once
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif

int32_t uvm_gpio_interrupt_open(uint32_t pin, uint32_t edge);
int32_t uvm_gpio_interrupt_remove(uint32_t pin);
/* 1 event, 0 empty, negative on overflow/invalid arguments. */
int32_t uvm_gpio_interrupt_next(uint32_t *pin, uint32_t *level, uint64_t *timestamp_us);
void uvm_gpio_interrupt_close_all(void);
int32_t uvm_adc_open(uint32_t id, uint32_t pin, uint32_t attenuation);
int32_t uvm_adc_read(uint32_t id, uint32_t *raw);
int32_t uvm_ledc_open(uint32_t id, uint32_t pin, uint32_t channel, uint32_t frequency, uint32_t bits, double duty);
int32_t uvm_mcpwm_open(uint32_t id, uint32_t pin, uint32_t group, uint32_t frequency, double duty);
int32_t uvm_pwm_set_duty(uint32_t id, double duty);
/* Onboard display only. ESP_ERR_NOT_FOUND means all tracked PWM pairs are busy. */
int32_t uvm_backlight_set(uint32_t pin, double percent);
void uvm_backlight_close(void);
int32_t uvm_pcnt_open(uint32_t id, uint32_t pin, uint32_t edge, uint32_t glitch_ns);
int32_t uvm_pcnt_encoder_open(uint32_t id, uint32_t pin_a, uint32_t pin_b, uint32_t glitch_ns);
int32_t uvm_pcnt_read(uint32_t id, int32_t *count);
int32_t uvm_pcnt_clear(uint32_t id);
int32_t uvm_rmt_open(uint32_t id, uint32_t pin, uint32_t resolution_hz);
int32_t uvm_rmt_transmit(uint32_t id, const uint8_t *bytes, uint32_t length);
int32_t uvm_rmt_encoder_open(uint32_t id, uint32_t pin_a, uint32_t pin_b, uint32_t frequency_hz);
int32_t uvm_encoder_generate(uint32_t id, uint32_t cycles, int32_t direction);
int32_t uvm_encoder_start(uint32_t id, int32_t direction);
int32_t uvm_encoder_stop(uint32_t id);
void uvm_peripherals_close_all(void);

#ifdef __cplusplus
}
#endif
