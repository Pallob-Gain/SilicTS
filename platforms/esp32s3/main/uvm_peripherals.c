/* uVM bounded ESP32-S3 peripheral drivers. Project license not yet selected.
 * Interrupts enqueue observations only. Application callbacks run on the VM
 * owner task. These drivers expose the subset documented by the uVM SDK. */
#include "uvm_peripherals.h"
#include "uvm_platform.h"
#include "uvm_owner_events.h"
#include "uvm_board_config.h"
#include <stdbool.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include "driver/gpio.h"
#if UVM_PERIPHERAL_LEDC
#include "driver/ledc.h"
#endif
#if UVM_PERIPHERAL_MCPWM
#include "driver/mcpwm_prelude.h"
#endif
#if UVM_PERIPHERAL_PCNT
#include "driver/pulse_cnt.h"
#endif
#if UVM_PERIPHERAL_RMT
#include "driver/rmt_tx.h"
#endif
#if UVM_PERIPHERAL_ADC
#include "uvm_adc_config.h"
#endif
#include "esp_err.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"

#define MAX_RESOURCES 32
#define MAX_RMT_SYMBOLS 256
#define GPIO_QUEUE_LENGTH 64
#define PCNT_LIMIT 32767
/* Two hardware-counter windows below INT32_MAX. IDF accumulates into int in
 * its ISR before invoking our callback, so stop before that arithmetic can
 * overflow, including one pending-wrap compensation in pcnt_unit_get_count. */
#define ENCODER_LIMIT 2147418112

typedef enum { EMPTY, ADC, LEDC, PCNT, MCPWM, RMT, ENCODER_INPUT, ENCODER_OUTPUT } resource_kind;
typedef struct {
    resource_kind kind;
    uint32_t pin, pin_b;
    bool enabled;
    union {
        uint8_t unused;
#if UVM_PERIPHERAL_ADC
        struct { adc_channel_t channel; } adc;
#endif
#if UVM_PERIPHERAL_LEDC
        struct { uint32_t channel, bits; bool timer; } ledc;
#endif
#if UVM_PERIPHERAL_MCPWM
        struct {
            mcpwm_timer_handle_t timer;
            mcpwm_oper_handle_t oper;
            mcpwm_cmpr_handle_t comparator;
            mcpwm_gen_handle_t generator;
            uint32_t period;
        } motor;
#endif
#if UVM_PERIPHERAL_PCNT
        struct {
            pcnt_unit_handle_t unit;
            pcnt_channel_handle_t channel;
            pcnt_channel_handle_t channel_b;
            bool started;
            volatile bool overflow;
        } counter;
#endif
#if UVM_PERIPHERAL_RMT
        struct {
            rmt_channel_handle_t channel;
            rmt_encoder_handle_t encoder;
            rmt_symbol_word_t *symbols;
            uint32_t resolution;
        } pulse;
        struct {
            rmt_channel_handle_t channels[2];
            rmt_encoder_handle_t encoders[2];
            rmt_sync_manager_handle_t sync;
            rmt_symbol_word_t symbols[2][2];
            uint32_t frequency;
            bool enabled[2], running;
        } quadrature;
#endif
    } data;
} resource;

static resource resources[MAX_RESOURCES];
#if UVM_PERIPHERAL_ADC
static adc_oneshot_unit_handle_t adc_unit;
#endif
#if UVM_PERIPHERAL_LEDC
static bool ledc_channels[4];
#endif
#if UVM_PERIPHERAL_MCPWM
static bool motor_groups[2];
#endif
#if UVM_PERIPHERAL_GPIO_INTERRUPT || UVM_PERIPHERAL_PCNT
static portMUX_TYPE event_lock = portMUX_INITIALIZER_UNLOCKED;
#endif
#define NP SOC_GPIO_PIN_COUNT /* Keep S3 source columns stable in the ELF debug line table. */
#if UVM_PERIPHERAL_GPIO_INTERRUPT
typedef struct { uint32_t pin, level; uint64_t timestamp_us; } gpio_event;
static QueueHandle_t gpio_events;
static bool interrupt_pins[NP];
static bool gpio_service_acquired;
static volatile bool gpio_overflow;
#endif

static bool valid_pin(uint32_t pin) {
    return pin < 64 && (UVM_BOARD_GPIO_MASK & (1ULL << pin)) != 0;
}
static bool valid_slot(uint32_t id, uint32_t pin) {
    return id < MAX_RESOURCES && resources[id].kind == EMPTY && valid_pin(pin);
}
static bool valid_duty(double duty) { return isfinite(duty) && duty >= 0 && duty <= 1; }

#if UVM_PERIPHERAL_GPIO_INTERRUPT
static void gpio_edge(void *argument) {
    uint32_t pin = (uint32_t)(uintptr_t)argument;
    gpio_event event = { pin, (uint32_t)gpio_get_level((gpio_num_t)pin), (uint64_t)esp_timer_get_time() };
    BaseType_t awakened = pdFALSE;
    /* A reused native-library ISR service may execute on another core. Keep
     * the queue alive through enqueue while reset atomically detaches it. */
    portENTER_CRITICAL_ISR(&event_lock);
    bool live = interrupt_pins[pin] && gpio_events;
    if (live && xQueueSendFromISR(gpio_events, &event, &awakened) != pdTRUE) {
        gpio_overflow = true;
    }
    portEXIT_CRITICAL_ISR(&event_lock);
    /* The owner dispatches the callback (or reports the overflow) now, not at
     * its next deadline. */
    if (live) uvm_owner_notify_from_isr(&awakened);
    if (awakened) portYIELD_FROM_ISR();
}

int32_t uvm_gpio_interrupt_open(uint32_t pin, uint32_t edge) {
    if (!valid_pin(pin) || pin >= NP || edge < 1 || edge > 3 || interrupt_pins[pin]) return ESP_ERR_INVALID_ARG;
    if (!gpio_events) {
        gpio_events = xQueueCreate(GPIO_QUEUE_LENGTH, sizeof(gpio_event));
        if (!gpio_events) return ESP_ERR_NO_MEM;
        esp_err_t error = uvm_gpio_isr_service_acquire();
        if (error != ESP_OK) {
            vQueueDelete(gpio_events); gpio_events = NULL; return error;
        }
        gpio_service_acquired = true;
    }
    /* The portable event filter needs both transitions to recognize repeated
     * rising-only/falling-only callbacks. Debouncing and requested-edge
     * selection happen on the VM owner; enqueue both physical transitions. */
    esp_err_t error = gpio_set_intr_type((gpio_num_t)pin, GPIO_INTR_ANYEDGE);
    portENTER_CRITICAL(&event_lock);
    interrupt_pins[pin] = true;
    portEXIT_CRITICAL(&event_lock);
    if (error == ESP_OK) error = gpio_isr_handler_add((gpio_num_t)pin, gpio_edge, (void *)(uintptr_t)pin);
    if (error != ESP_OK) {
        portENTER_CRITICAL(&event_lock);
        interrupt_pins[pin] = false;
        portEXIT_CRITICAL(&event_lock);
        gpio_intr_disable((gpio_num_t)pin);
        return error;
    }
    return ESP_OK;
}

int32_t uvm_gpio_interrupt_remove(uint32_t pin) {
    if (!valid_pin(pin) || pin >= NP) return ESP_ERR_INVALID_ARG;
    if (!interrupt_pins[pin]) return ESP_OK;
    /* An in-flight ISR on another core must not enqueue after this point.
     * The shared queue/service stays alive for remaining inputs until shutdown. */
    portENTER_CRITICAL(&event_lock);
    interrupt_pins[pin] = false;
    portEXIT_CRITICAL(&event_lock);
    esp_err_t error = gpio_intr_disable((gpio_num_t)pin);
    esp_err_t removed = gpio_isr_handler_remove((gpio_num_t)pin);
    portENTER_CRITICAL(&event_lock);
    if (gpio_events) {
        UBaseType_t count = uxQueueMessagesWaiting(gpio_events);
        for (UBaseType_t i = 0; i < count; ++i) {
            gpio_event event;
            if (xQueueReceive(gpio_events, &event, 0) != pdTRUE) break;
            if (event.pin != pin) xQueueSend(gpio_events, &event, 0);
        }
    }
    portEXIT_CRITICAL(&event_lock);
    return error != ESP_OK ? error : removed;
}

int32_t uvm_gpio_interrupt_next(uint32_t *pin, uint32_t *level, uint64_t *timestamp_us) {
    if (!pin || !level || !timestamp_us) return -1;
    portENTER_CRITICAL(&event_lock);
    bool overflow = gpio_overflow;
    portEXIT_CRITICAL(&event_lock);
    if (overflow) return -1;
    gpio_event event;
    if (!gpio_events || xQueueReceive(gpio_events, &event, 0) != pdTRUE) return 0;
    *pin = event.pin; *level = event.level; *timestamp_us = event.timestamp_us;
    return 1;
}

void uvm_gpio_interrupt_close_all(void) {
    for (uint32_t pin = 0; pin < NP; pin++) if (interrupt_pins[pin]) {
        uvm_gpio_interrupt_remove(pin);
    }
    portENTER_CRITICAL(&event_lock);
    QueueHandle_t detached = gpio_events;
    gpio_events = NULL;
    gpio_overflow = false;
    portEXIT_CRITICAL(&event_lock);
    if (detached) vQueueDelete(detached);
    /* Touch/native components can still own the shared service after this
     * queue is retired. Release only this component's lifecycle lease. */
    if (gpio_service_acquired) {
        uvm_gpio_isr_service_release();
        gpio_service_acquired = false;
    }
}
#else
int32_t uvm_gpio_interrupt_open(uint32_t pin, uint32_t edge) { return ESP_ERR_NOT_SUPPORTED; }
int32_t uvm_gpio_interrupt_remove(uint32_t pin) { return valid_pin(pin) && pin < NP ? ESP_OK : ESP_ERR_INVALID_ARG; }
int32_t uvm_gpio_interrupt_next(uint32_t *pin, uint32_t *level, uint64_t *timestamp_us) {
    return pin && level && timestamp_us ? 0 : -1;
}
void uvm_gpio_interrupt_close_all(void) {}
#endif
#undef NP
#if UVM_PERIPHERAL_ADC
int32_t uvm_adc_open(uint32_t id, uint32_t pin, uint32_t attenuation) {
    if (!valid_slot(id, pin) || pin > AP || attenuation > 3) return ESP_ERR_INVALID_ARG;
    adc_unit_t unit;
    adc_channel_t channel;
    esp_err_t error = adc_oneshot_io_to_channel((int)pin, &unit, &channel);
    if (error != ESP_OK || unit != ADC_UNIT_1) return ESP_ERR_INVALID_ARG;
    if (!adc_unit) {
        adc_oneshot_unit_init_cfg_t config = { .unit_id = ADC_UNIT_1, .ulp_mode = ADC_ULP_MODE_DISABLE };
        error = adc_oneshot_new_unit(&config, &adc_unit);
        if (error != ESP_OK) return error;
    }
    adc_oneshot_chan_cfg_t config = { .atten = (adc_atten_t)attenuation, .bitwidth = UVM_ADC_NATIVE_WIDTH };
    error = adc_oneshot_config_channel(adc_unit, channel, &config);
    if (error != ESP_OK) return error;
    resources[id].kind = ADC; resources[id].pin = pin; resources[id].data.adc.channel = channel;
    return ESP_OK;
}

int32_t uvm_adc_read(uint32_t id, uint32_t *raw) {
    if (id >= MAX_RESOURCES || resources[id].kind != ADC || !raw) return ESP_ERR_INVALID_ARG;
    int value = 0;
    esp_err_t error = adc_oneshot_read(adc_unit, resources[id].data.adc.channel, &value);
    if (error == ESP_OK) *raw = UVM_ADC_SAMPLE(value);
    return error;
}
#else
int32_t uvm_adc_open(uint32_t id, uint32_t pin, uint32_t attenuation) { return ESP_ERR_NOT_SUPPORTED; }
int32_t uvm_adc_read(uint32_t id, uint32_t *raw) { return ESP_ERR_NOT_SUPPORTED; }
#endif

#if UVM_PERIPHERAL_LEDC
/* The display shares the same tracked channel/timer pairs as application PWM.
 * Allocate lazily: legacy applications retain all four pairs at full brightness. */
static int backlight_channel = -1;
static int backlight_pin = -1;
static bool backlight_timer;

static esp_err_t ledc_duty(uint32_t channel, uint32_t bits, double duty) {
    /* Exact endpoints avoid the full-scale timer overflow documented by IDF. */
    if (duty == 0 || duty == 1)
        return ledc_stop(LEDC_LOW_SPEED_MODE, (ledc_channel_t)channel, duty == 1);
    uint32_t ticks = (uint32_t)llround(duty * (1u << bits));
    if (!ticks) ticks = 1;
    if (ticks >= (1u << bits)) ticks = (1u << bits) - 1;
    /* Only the VM owner writes; no global fade service is needed. */
    esp_err_t error = ledc_set_duty(LEDC_LOW_SPEED_MODE, (ledc_channel_t)channel, ticks);
    if (error == ESP_OK) error = ledc_update_duty(LEDC_LOW_SPEED_MODE, (ledc_channel_t)channel);
    return error;
}

void uvm_backlight_close(void) {
    if (backlight_channel < 0) return;
    if (backlight_timer) {
        ledc_stop(LEDC_LOW_SPEED_MODE, (ledc_channel_t)backlight_channel, 0);
        ledc_timer_pause(LEDC_LOW_SPEED_MODE, (ledc_timer_t)backlight_channel);
        ledc_timer_config_t timer = { .speed_mode = LEDC_LOW_SPEED_MODE,
            .timer_num = (ledc_timer_t)backlight_channel, .deconfigure = true };
        ledc_timer_config(&timer);
    }
    ledc_channels[backlight_channel] = false;
    backlight_channel = backlight_pin = -1;
    backlight_timer = false;
}

int32_t uvm_backlight_set(uint32_t pin, double percent) {
    if (!isfinite(percent) || percent < 0 || percent > 100) return ESP_ERR_INVALID_ARG;
    if (backlight_channel >= 0) {
        if (backlight_pin != (int)pin) return ESP_ERR_INVALID_STATE;
        return ledc_duty(backlight_channel, 12, percent / 100);
    }
    if (percent == 0 || percent == 100) return gpio_set_level((gpio_num_t)pin, percent == 100);
    for (uint32_t channel = 0; channel < 4; channel++) {
        if (ledc_channels[channel]) continue;
        backlight_channel = channel; backlight_pin = pin; ledc_channels[channel] = true;
        break;
    }
    if (backlight_channel < 0) return ESP_ERR_NOT_FOUND;
    ledc_timer_config_t timer = {
        .speed_mode = LEDC_LOW_SPEED_MODE, .timer_num = (ledc_timer_t)backlight_channel,
        .duty_resolution = (ledc_timer_bit_t)12, .freq_hz = 5000, .clk_cfg = LEDC_USE_APB_CLK,
    };
    esp_err_t error = ledc_timer_config(&timer);
    if (error == ESP_OK) {
        backlight_timer = true;
        ledc_channel_config_t output = {
            .gpio_num = (int)pin, .speed_mode = LEDC_LOW_SPEED_MODE,
            .channel = (ledc_channel_t)backlight_channel, .timer_sel = (ledc_timer_t)backlight_channel,
            .duty = 0, .hpoint = 0, .intr_type = LEDC_INTR_DISABLE,
        };
        error = ledc_channel_config(&output);
    }
    if (error == ESP_OK) error = ledc_duty(backlight_channel, 12, percent / 100);
    if (error != ESP_OK) uvm_backlight_close();
    return error;
}

int32_t uvm_ledc_open(uint32_t id, uint32_t pin, uint32_t channel, uint32_t frequency, uint32_t bits, double duty) {
    if (!valid_slot(id, pin) || channel >= 4 || ledc_channels[channel] || !frequency ||
        bits < 1 || bits > 14 || !valid_duty(duty)) return ESP_ERR_INVALID_ARG;
    double divider = 80000000.0 / (frequency * (double)(1u << bits));
    if (divider < 1 || divider > 1023) return ESP_ERR_INVALID_ARG;
    resource *state = &resources[id];
    state->kind = LEDC; state->pin = pin; state->data.ledc.channel = channel; state->data.ledc.bits = bits;
    ledc_timer_config_t timer = {
        .speed_mode = LEDC_LOW_SPEED_MODE, .timer_num = (ledc_timer_t)channel,
        .duty_resolution = (ledc_timer_bit_t)bits, .freq_hz = frequency, .clk_cfg = LEDC_USE_APB_CLK,
    };
    esp_err_t error = ledc_timer_config(&timer);
    if (error != ESP_OK) return error;
    state->data.ledc.timer = true; ledc_channels[channel] = true;
    ledc_channel_config_t output = {
        .gpio_num = (int)pin, .speed_mode = LEDC_LOW_SPEED_MODE, .channel = (ledc_channel_t)channel,
        .timer_sel = (ledc_timer_t)channel, .duty = 0, .hpoint = 0, .intr_type = LEDC_INTR_DISABLE,
    };
    error = ledc_channel_config(&output);
    if (error != ESP_OK) return error;
    state->enabled = true;
    return uvm_pwm_set_duty(id, duty);
}
#else
int32_t uvm_ledc_open(uint32_t id, uint32_t pin, uint32_t channel, uint32_t frequency, uint32_t bits, double duty) { return ESP_ERR_NOT_SUPPORTED; }
int32_t uvm_backlight_set(uint32_t pin, double percent) { return ESP_ERR_NOT_SUPPORTED; }
void uvm_backlight_close(void) {}
#endif

#if UVM_PERIPHERAL_MCPWM
int32_t uvm_mcpwm_open(uint32_t id, uint32_t pin, uint32_t group, uint32_t frequency, double duty) {
    if (!valid_slot(id, pin) || group >= 2 || motor_groups[group] || frequency < 50 || frequency > 20000 ||
        1000000 % frequency || !valid_duty(duty)) return ESP_ERR_INVALID_ARG;
    resource *state = &resources[id]; state->kind = MCPWM; state->pin = pin;
    state->data.motor.period = 1000000 / frequency;
    mcpwm_timer_config_t timer = { .group_id = (int)group, .clk_src = MCPWM_TIMER_CLK_SRC_DEFAULT,
        .resolution_hz = 1000000, .period_ticks = state->data.motor.period, .count_mode = MCPWM_TIMER_COUNT_MODE_UP };
    esp_err_t error = mcpwm_new_timer(&timer, &state->data.motor.timer);
    if (error != ESP_OK) return error;
    motor_groups[group] = true;
    mcpwm_operator_config_t oper = { .group_id = (int)group };
    error = mcpwm_new_operator(&oper, &state->data.motor.oper);
    if (error == ESP_OK) error = mcpwm_operator_connect_timer(state->data.motor.oper, state->data.motor.timer);
    mcpwm_comparator_config_t comparator = { .flags.update_cmp_on_tez = true };
    if (error == ESP_OK) error = mcpwm_new_comparator(state->data.motor.oper, &comparator, &state->data.motor.comparator);
    mcpwm_generator_config_t generator = { .gen_gpio_num = (int)pin };
    if (error == ESP_OK) error = mcpwm_new_generator(state->data.motor.oper, &generator, &state->data.motor.generator);
    if (error == ESP_OK) error = mcpwm_generator_set_force_level(state->data.motor.generator, 0, true);
    if (error == ESP_OK) error = mcpwm_generator_set_action_on_timer_event(state->data.motor.generator,
        MCPWM_GEN_TIMER_EVENT_ACTION(MCPWM_TIMER_DIRECTION_UP, MCPWM_TIMER_EVENT_EMPTY, MCPWM_GEN_ACTION_HIGH));
    if (error == ESP_OK) error = mcpwm_generator_set_action_on_compare_event(state->data.motor.generator,
        MCPWM_GEN_COMPARE_EVENT_ACTION(MCPWM_TIMER_DIRECTION_UP, state->data.motor.comparator, MCPWM_GEN_ACTION_LOW));
    if (error == ESP_OK) error = mcpwm_timer_enable(state->data.motor.timer);
    if (error != ESP_OK) return error;
    state->enabled = true;
    error = mcpwm_timer_start_stop(state->data.motor.timer, MCPWM_TIMER_START_NO_STOP);
    if (error == ESP_OK) error = uvm_pwm_set_duty(id, duty);
    return error;
}
#else
int32_t uvm_mcpwm_open(uint32_t id, uint32_t pin, uint32_t group, uint32_t frequency, double duty) { return ESP_ERR_NOT_SUPPORTED; }
#endif

int32_t uvm_pwm_set_duty(uint32_t id, double duty) {
    if (id >= MAX_RESOURCES || !valid_duty(duty)) return ESP_ERR_INVALID_ARG;
    resource *state = &resources[id];
#if UVM_PERIPHERAL_LEDC
    if (state->kind == LEDC && state->enabled) {
        return ledc_duty(state->data.ledc.channel, state->data.ledc.bits, duty);
    }
#endif
#if UVM_PERIPHERAL_MCPWM
    if (state->kind == MCPWM && state->enabled) {
        if (duty == 0 || duty == 1) return mcpwm_generator_set_force_level(state->data.motor.generator, duty == 1, true);
        uint32_t ticks = (uint32_t)llround(duty * state->data.motor.period);
        if (!ticks) ticks = 1;
        if (ticks >= state->data.motor.period) ticks = state->data.motor.period - 1;
        esp_err_t error = mcpwm_comparator_set_compare_value(state->data.motor.comparator, ticks);
        if (error == ESP_OK) error = mcpwm_generator_set_force_level(state->data.motor.generator, -1, true);
        return error;
    }
#endif
    return ESP_ERR_NOT_SUPPORTED;
}

#if UVM_PERIPHERAL_PCNT
static bool count_limit(pcnt_unit_handle_t unit, const pcnt_watch_event_data_t *event, void *context) {
    (void)event;
    resource *state = context;
    int count = 0;
    /* IDF documents get_count as ISR-safe and releases its accumulator lock
     * before this callback. Inspect the compensated total, not a second count
     * that could drift when a clear races with a pending watch observation. */
    esp_err_t error = state->kind == ENCODER_INPUT ? pcnt_unit_get_count(unit, &count) : ESP_OK;
    portENTER_CRITICAL_ISR(&event_lock);
    bool overflow = state->kind == PCNT || error != ESP_OK || count <= -ENCODER_LIMIT || count >= ENCODER_LIMIT;
    if (overflow) state->data.counter.overflow = true;
    portEXIT_CRITICAL_ISR(&event_lock);
    /* pcnt_unit_stop is documented ISR-safe. Stop instead of silently wrapping. */
    if (overflow) pcnt_unit_stop(unit);
    return false;
}

static int32_t pcnt_open(uint32_t id, uint32_t pin, uint32_t pin_b, bool encoder, uint32_t edge, uint32_t glitch_ns) {
    if (!valid_slot(id, pin) || edge < 1 || edge > 3 || glitch_ns > 10000 ||
        (encoder && (!valid_pin(pin_b) || pin == pin_b))) return ESP_ERR_INVALID_ARG;
    resource *state = &resources[id]; state->kind = encoder ? ENCODER_INPUT : PCNT;
    state->pin = pin; state->pin_b = pin_b;
    /* IDF get_count includes pending-overflow compensation with accumulation
     * enabled. The ISR flag alone can lag the hardware counter wrapping. */
    pcnt_unit_config_t config = { .low_limit = -PCNT_LIMIT, .high_limit = PCNT_LIMIT,
        .flags.accum_count = true };
    esp_err_t error = pcnt_new_unit(&config, &state->data.counter.unit);
    if (error != ESP_OK) return error;
    pcnt_chan_config_t channel = { .edge_gpio_num = (int)pin, .level_gpio_num = encoder ? (int)pin_b : -1 };
    error = pcnt_new_channel(state->data.counter.unit, &channel, &state->data.counter.channel);
    if (error == ESP_OK) error = pcnt_channel_set_edge_action(state->data.counter.channel,
        encoder ? PCNT_CHANNEL_EDGE_ACTION_DECREASE : (edge == 2 ? PCNT_CHANNEL_EDGE_ACTION_HOLD : PCNT_CHANNEL_EDGE_ACTION_INCREASE),
        edge == 1 ? PCNT_CHANNEL_EDGE_ACTION_HOLD : PCNT_CHANNEL_EDGE_ACTION_INCREASE);
    if (error == ESP_OK) error = pcnt_channel_set_level_action(state->data.counter.channel,
        PCNT_CHANNEL_LEVEL_ACTION_KEEP, encoder ? PCNT_CHANNEL_LEVEL_ACTION_INVERSE : PCNT_CHANNEL_LEVEL_ACTION_KEEP);
    if (error == ESP_OK && encoder) {
        pcnt_chan_config_t second = { .edge_gpio_num = (int)pin_b, .level_gpio_num = (int)pin };
        error = pcnt_new_channel(state->data.counter.unit, &second, &state->data.counter.channel_b);
        if (error == ESP_OK) error = pcnt_channel_set_edge_action(state->data.counter.channel_b,
            PCNT_CHANNEL_EDGE_ACTION_INCREASE, PCNT_CHANNEL_EDGE_ACTION_DECREASE);
        if (error == ESP_OK) error = pcnt_channel_set_level_action(state->data.counter.channel_b,
            PCNT_CHANNEL_LEVEL_ACTION_KEEP, PCNT_CHANNEL_LEVEL_ACTION_INVERSE);
        if (error == ESP_OK) error = gpio_set_pull_mode((gpio_num_t)pin_b, GPIO_FLOATING);
    }
    if (error == ESP_OK) error = gpio_set_pull_mode((gpio_num_t)pin, encoder ? GPIO_FLOATING : GPIO_PULLDOWN_ONLY);
    if (error == ESP_OK && glitch_ns) {
        pcnt_glitch_filter_config_t filter = { .max_glitch_ns = glitch_ns };
        error = pcnt_unit_set_glitch_filter(state->data.counter.unit, &filter);
    }
    if (error == ESP_OK) error = pcnt_unit_add_watch_point(state->data.counter.unit, PCNT_LIMIT);
    if (error == ESP_OK && encoder) error = pcnt_unit_add_watch_point(state->data.counter.unit, -PCNT_LIMIT);
    pcnt_event_callbacks_t callbacks = { .on_reach = count_limit };
    if (error == ESP_OK) error = pcnt_unit_register_event_callbacks(state->data.counter.unit, &callbacks, state);
    if (error == ESP_OK) error = pcnt_unit_enable(state->data.counter.unit);
    if (error != ESP_OK) return error;
    state->enabled = true;
    error = pcnt_unit_clear_count(state->data.counter.unit);
    if (error == ESP_OK) error = pcnt_unit_start(state->data.counter.unit);
    if (error == ESP_OK) state->data.counter.started = true;
    return error;
}

int32_t uvm_pcnt_open(uint32_t id, uint32_t pin, uint32_t edge, uint32_t glitch_ns) {
    return pcnt_open(id, pin, 0, false, edge, glitch_ns);
}
int32_t uvm_pcnt_encoder_open(uint32_t id, uint32_t pin_a, uint32_t pin_b, uint32_t glitch_ns) {
    return pcnt_open(id, pin_a, pin_b, true, 3, glitch_ns);
}

int32_t uvm_pcnt_read(uint32_t id, int32_t *count) {
    if (id >= MAX_RESOURCES || (resources[id].kind != PCNT && resources[id].kind != ENCODER_INPUT) || !count) return ESP_ERR_INVALID_ARG;
    resource *state = &resources[id];
    portENTER_CRITICAL(&event_lock); bool overflow = state->data.counter.overflow; portEXIT_CRITICAL(&event_lock);
    if (overflow) return ESP_ERR_INVALID_SIZE;
    int value = 0;
    esp_err_t error = pcnt_unit_get_count(state->data.counter.unit, &value);
    portENTER_CRITICAL(&event_lock); overflow = state->data.counter.overflow; portEXIT_CRITICAL(&event_lock);
    int limit = state->kind == ENCODER_INPUT ? ENCODER_LIMIT : PCNT_LIMIT;
    if (overflow || (error == ESP_OK && (value <= -limit || value >= limit ||
        (state->kind == PCNT && value < 0)))) {
        portENTER_CRITICAL(&event_lock); state->data.counter.overflow = true; portEXIT_CRITICAL(&event_lock);
        pcnt_unit_stop(state->data.counter.unit);
        return ESP_ERR_INVALID_SIZE;
    }
    if (error == ESP_OK) *count = value;
    return error;
}
int32_t uvm_pcnt_clear(uint32_t id) {
    if (id >= MAX_RESOURCES || (resources[id].kind != PCNT && resources[id].kind != ENCODER_INPUT)) return ESP_ERR_INVALID_ARG;
    resource *state = &resources[id];
    esp_err_t error = pcnt_unit_stop(state->data.counter.unit);
    if (error == ESP_OK) error = pcnt_unit_clear_count(state->data.counter.unit);
    if (error != ESP_OK) return error;
    portENTER_CRITICAL(&event_lock);
    state->data.counter.overflow = false;
    portEXIT_CRITICAL(&event_lock);
    return pcnt_unit_start(state->data.counter.unit);
}
#else
int32_t uvm_pcnt_open(uint32_t id, uint32_t pin, uint32_t edge, uint32_t glitch_ns) { return ESP_ERR_NOT_SUPPORTED; }
int32_t uvm_pcnt_encoder_open(uint32_t id, uint32_t pin_a, uint32_t pin_b, uint32_t glitch_ns) { return ESP_ERR_NOT_SUPPORTED; }
int32_t uvm_pcnt_read(uint32_t id, int32_t *count) { return ESP_ERR_NOT_SUPPORTED; }
int32_t uvm_pcnt_clear(uint32_t id) { return ESP_ERR_NOT_SUPPORTED; }
#endif

#if UVM_PERIPHERAL_RMT
int32_t uvm_rmt_open(uint32_t id, uint32_t pin, uint32_t resolution_hz) {
    if (!valid_slot(id, pin) || resolution_hz != 1000000) return ESP_ERR_INVALID_ARG;
    resource *state = &resources[id]; state->kind = RMT; state->pin = pin;
    state->data.pulse.resolution = resolution_hz;
    state->data.pulse.symbols = calloc(MAX_RMT_SYMBOLS, sizeof(rmt_symbol_word_t));
    if (!state->data.pulse.symbols) return ESP_ERR_NO_MEM;
    rmt_tx_channel_config_t config = { .gpio_num = (gpio_num_t)pin, .clk_src = RMT_CLK_SRC_DEFAULT,
        .resolution_hz = resolution_hz, .mem_block_symbols = 48, .trans_queue_depth = 1 };
    esp_err_t error = rmt_new_tx_channel(&config, &state->data.pulse.channel);
    rmt_copy_encoder_config_t encoder = {};
    if (error == ESP_OK) error = rmt_new_copy_encoder(&encoder, &state->data.pulse.encoder);
    if (error == ESP_OK) error = rmt_enable(state->data.pulse.channel);
    if (error == ESP_OK) state->enabled = true;
    return error;
}

int32_t uvm_rmt_transmit(uint32_t id, const uint8_t *bytes, uint32_t length) {
    if (id >= MAX_RESOURCES || resources[id].kind != RMT || !resources[id].enabled || !bytes ||
        !length || length % 4 || length > MAX_RMT_SYMBOLS * 4) return ESP_ERR_INVALID_ARG;
    resource *state = &resources[id]; uint64_t ticks = 0;
    for (uint32_t offset = 0; offset < length; offset += 4) {
        uint32_t word = (uint32_t)bytes[offset] | (uint32_t)bytes[offset+1] << 8 |
                        (uint32_t)bytes[offset+2] << 16 | (uint32_t)bytes[offset+3] << 24;
        uint32_t first = word & 0x7fff, second = (word >> 16) & 0x7fff;
        if (!first || !second) return ESP_ERR_INVALID_ARG;
        ticks += first + second;
        state->data.pulse.symbols[offset / 4].val = word;
    }
    if (ticks > state->data.pulse.resolution) return ESP_ERR_INVALID_SIZE;
    rmt_transmit_config_t config = { .loop_count = 0, .flags.eot_level = 0, .flags.queue_nonblocking = 1 };
    esp_err_t error = rmt_transmit(state->data.pulse.channel, state->data.pulse.encoder,
        state->data.pulse.symbols, length, &config);
    if (error == ESP_OK) error = rmt_tx_wait_all_done(state->data.pulse.channel, 1100);
    if (error != ESP_OK) {
        /* Stop hardware before a failing native call releases application data.
         * The persistent copy remains valid through channel destruction. */
        rmt_disable(state->data.pulse.channel); state->enabled = false;
    }
    return error;
}

int32_t uvm_rmt_encoder_open(uint32_t id, uint32_t pin_a, uint32_t pin_b, uint32_t frequency_hz) {
    if (!valid_slot(id, pin_a) || !valid_pin(pin_b) || pin_a == pin_b || frequency_hz < 10 ||
        frequency_hz > 25000 || 250000 % frequency_hz) return ESP_ERR_INVALID_ARG;
    resource *state = &resources[id];
    state->kind = ENCODER_OUTPUT; state->pin = pin_a; state->pin_b = pin_b;
    state->data.quadrature.frequency = frequency_hz;
    for (uint32_t channel = 0; channel < 2; channel++) {
        rmt_tx_channel_config_t config = {
            .gpio_num = (gpio_num_t)(channel ? pin_b : pin_a), .clk_src = RMT_CLK_SRC_DEFAULT,
            .resolution_hz = 1000000, .mem_block_symbols = 48, .trans_queue_depth = 1,
        };
        esp_err_t error = rmt_new_tx_channel(&config, &state->data.quadrature.channels[channel]);
        rmt_copy_encoder_config_t encoder = {};
        if (error == ESP_OK) error = rmt_new_copy_encoder(&encoder, &state->data.quadrature.encoders[channel]);
        if (error == ESP_OK) error = rmt_enable(state->data.quadrature.channels[channel]);
        if (error != ESP_OK) return error; /* close_all owns every partial allocation. */
        state->data.quadrature.enabled[channel] = true;
    }
    rmt_sync_manager_config_t sync = { .tx_channel_array = state->data.quadrature.channels, .array_size = 2 };
    return rmt_new_sync_manager(&sync, &state->data.quadrature.sync);
}

int32_t uvm_encoder_stop(uint32_t id) {
    if (id >= MAX_RESOURCES || resources[id].kind != ENCODER_OUTPUT) return ESP_ERR_INVALID_ARG;
    resource *state = &resources[id];
    esp_err_t result = ESP_OK;
    /* IDF's asynchronous TX stop returns each output to its configured idle
     * level (zero). It can truncate a cycle; stop never claims an exact count.
     * Payloads are owned by the resource until BOTH engines have stopped. */
    for (uint32_t channel = 0; channel < 2; channel++) if (state->data.quadrature.enabled[channel]) {
        esp_err_t error = rmt_disable(state->data.quadrature.channels[channel]);
        if (error == ESP_OK) state->data.quadrature.enabled[channel] = false;
        else if (result == ESP_OK) result = error;
    }
    if (result == ESP_OK) state->data.quadrature.running = false;
    return result;
}

static int32_t encoder_transmit(uint32_t id, int32_t loops, int32_t direction) {
    if (id >= MAX_RESOURCES || resources[id].kind != ENCODER_OUTPUT ||
        (direction != 1 && direction != -1)) return ESP_ERR_INVALID_ARG;
    resource *state = &resources[id];
    if (state->data.quadrature.running || !state->data.quadrature.sync) return ESP_ERR_INVALID_STATE;
    uint32_t quarter = 250000 / state->data.quadrature.frequency;
    /* Four phases, two packed symbols per signal. A leads B by one quarter:
     * 00 -> 10 -> 11 -> 01 -> 00, +4 with the PCNT cross-level actions.
     * Reverse exchanges A/B. Equal quarter durations avoid inter-channel drift. */
    const uint8_t phases[2][4] = { { 0, 1, 1, 0 }, { 0, 0, 1, 1 } };
    for (uint32_t channel = 0; channel < 2; channel++) {
        uint32_t signal = direction == 1 ? channel : 1 - channel;
        for (uint32_t symbol = 0; symbol < 2; symbol++) {
            state->data.quadrature.symbols[channel][symbol] = (rmt_symbol_word_t) {
                .duration0 = quarter, .level0 = phases[signal][symbol * 2],
                .duration1 = quarter, .level1 = phases[signal][symbol * 2 + 1],
            };
        }
        if (!state->data.quadrature.enabled[channel]) {
            esp_err_t error = rmt_enable(state->data.quadrature.channels[channel]);
            if (error != ESP_OK) { uvm_encoder_stop(id); return error; }
            state->data.quadrature.enabled[channel] = true;
        }
    }
    esp_err_t error = rmt_sync_reset(state->data.quadrature.sync);
    rmt_transmit_config_t config = { .loop_count = loops, .flags.eot_level = 0, .flags.queue_nonblocking = 1 };
    for (uint32_t channel = 0; channel < 2 && error == ESP_OK; channel++) {
        error = rmt_transmit(state->data.quadrature.channels[channel], state->data.quadrature.encoders[channel],
            state->data.quadrature.symbols[channel], sizeof(state->data.quadrature.symbols[channel]), &config);
    }
    if (error != ESP_OK) { uvm_encoder_stop(id); return error; }
    state->data.quadrature.running = true;
    return ESP_OK;
}

int32_t uvm_encoder_start(uint32_t id, int32_t direction) {
    return encoder_transmit(id, -1, direction);
}

int32_t uvm_encoder_generate(uint32_t id, uint32_t cycles, int32_t direction) {
    if (id >= MAX_RESOURCES || resources[id].kind != ENCODER_OUTPUT || !cycles || cycles > 1023 ||
        cycles > resources[id].data.quadrature.frequency) return ESP_ERR_INVALID_ARG;
    /* S3 auto-stops at <=1023 loops without ISR batch restarts. Larger IDF
     * batches restart channels independently and would lose phase alignment. */
    esp_err_t error = encoder_transmit(id, (int32_t)cycles, direction);
    if (error != ESP_OK) return error;
    resource *state = &resources[id];
    for (uint32_t channel = 0; channel < 2 && error == ESP_OK; channel++)
        error = rmt_tx_wait_all_done(state->data.quadrature.channels[channel], 1100);
    if (error != ESP_OK) { uvm_encoder_stop(id); return error; }
    state->data.quadrature.running = false;
    return ESP_OK;
}
#else
int32_t uvm_rmt_open(uint32_t id, uint32_t pin, uint32_t resolution_hz) { return ESP_ERR_NOT_SUPPORTED; }
int32_t uvm_rmt_transmit(uint32_t id, const uint8_t *bytes, uint32_t length) { return ESP_ERR_NOT_SUPPORTED; }
int32_t uvm_rmt_encoder_open(uint32_t id, uint32_t pin_a, uint32_t pin_b, uint32_t frequency_hz) { return ESP_ERR_NOT_SUPPORTED; }
int32_t uvm_encoder_generate(uint32_t id, uint32_t cycles, int32_t direction) { return ESP_ERR_NOT_SUPPORTED; }
int32_t uvm_encoder_start(uint32_t id, int32_t direction) { return ESP_ERR_NOT_SUPPORTED; }
int32_t uvm_encoder_stop(uint32_t id) { return ESP_ERR_NOT_SUPPORTED; }
#endif

void uvm_peripherals_close_all(void) {
#ifndef UVM_OMIT_GPIO_INTERRUPT_BRIDGE
    uvm_gpio_interrupt_close_all();
#endif
    for (uint32_t id = 0; id < MAX_RESOURCES; id++) {
        resource *state = &resources[id];
        switch (state->kind) {
#if UVM_PERIPHERAL_LEDC
        case LEDC:
            if (state->enabled) ledc_stop(LEDC_LOW_SPEED_MODE, (ledc_channel_t)state->data.ledc.channel, 0);
            if (state->data.ledc.timer) {
                ledc_timer_pause(LEDC_LOW_SPEED_MODE, (ledc_timer_t)state->data.ledc.channel);
                ledc_timer_config_t timer = { .speed_mode = LEDC_LOW_SPEED_MODE,
                    .timer_num = (ledc_timer_t)state->data.ledc.channel, .deconfigure = true };
                ledc_timer_config(&timer);
                ledc_channels[state->data.ledc.channel] = false;
            }
            break;
#endif
#if UVM_PERIPHERAL_MCPWM
        case MCPWM:
            if (state->data.motor.generator) mcpwm_generator_set_force_level(state->data.motor.generator, 0, true);
            if (state->enabled) {
                mcpwm_timer_start_stop(state->data.motor.timer, MCPWM_TIMER_STOP_EMPTY);
                mcpwm_timer_disable(state->data.motor.timer);
            }
            if (state->data.motor.generator) mcpwm_del_generator(state->data.motor.generator);
            if (state->data.motor.comparator) mcpwm_del_comparator(state->data.motor.comparator);
            if (state->data.motor.oper) mcpwm_del_operator(state->data.motor.oper);
            if (state->data.motor.timer) mcpwm_del_timer(state->data.motor.timer);
            break;
#endif
#if UVM_PERIPHERAL_PCNT
        case PCNT:
        case ENCODER_INPUT:
            if (state->data.counter.started) pcnt_unit_stop(state->data.counter.unit);
            if (state->enabled) pcnt_unit_disable(state->data.counter.unit);
            if (state->data.counter.channel_b) pcnt_del_channel(state->data.counter.channel_b);
            if (state->data.counter.channel) pcnt_del_channel(state->data.counter.channel);
            if (state->data.counter.unit) pcnt_del_unit(state->data.counter.unit);
            break;
#endif
#if UVM_PERIPHERAL_RMT && !defined(UVM_OMIT_RMT_TX)
        case RMT:
            if (state->enabled) rmt_disable(state->data.pulse.channel);
            if (state->data.pulse.channel) rmt_del_channel(state->data.pulse.channel);
            if (state->data.pulse.encoder) rmt_del_encoder(state->data.pulse.encoder);
            free(state->data.pulse.symbols);
            break;
#endif
#if UVM_PERIPHERAL_RMT && !defined(UVM_OMIT_RMT_ENCODER)
        case ENCODER_OUTPUT:
            uvm_encoder_stop(id);
            if (state->data.quadrature.sync) rmt_del_sync_manager(state->data.quadrature.sync);
            for (uint32_t channel = 0; channel < 2; channel++) {
                if (state->data.quadrature.channels[channel]) rmt_del_channel(state->data.quadrature.channels[channel]);
                if (state->data.quadrature.encoders[channel]) rmt_del_encoder(state->data.quadrature.encoders[channel]);
            }
            break;
#endif
        default: break;
        }
        if (state->kind != EMPTY) gpio_reset_pin((gpio_num_t)state->pin);
        if (state->kind == ENCODER_INPUT || state->kind == ENCODER_OUTPUT) gpio_reset_pin((gpio_num_t)state->pin_b);
        memset(state, 0, sizeof(*state));
    }
#if UVM_PERIPHERAL_ADC
    if (adc_unit) { adc_oneshot_del_unit(adc_unit); adc_unit = NULL; }
#endif
#if UVM_PERIPHERAL_MCPWM
    memset(motor_groups, 0, sizeof(motor_groups));
#endif
}
