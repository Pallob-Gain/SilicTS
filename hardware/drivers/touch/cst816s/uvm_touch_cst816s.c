/* SilicTS CST816S single-pointer input. Project license not yet selected.
 * The ISR only notifies a bounded native acquisition task. The runtime owner
 * dequeues coordinates; neither ISR nor worker calls LVGL or application code.
 */
#include "uvm_touch_cst816s.h"
#include "uvm_i2c.h"
#include "uvm_platform.h"
#include "uvm_owner.h"
#include "uvm_display_orientation.h"
#include "driver/gpio.h"
#include "esp_attr.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/semphr.h"
#include <stdbool.h>

#define TOUCH_QUEUE_CAPACITY 16
#define TOUCH_WORKER_STACK_BYTES 4096
#define TOUCH_READ_TIMEOUT_MS 20
#define TOUCH_RELEASE_CHECK_MS 20

typedef struct { uint32_t x, y; int32_t phase; } touch_event;
static i2c_master_dev_handle_t touch;
static uint32_t display_rotation, touch_calibration;
/* Only the acquisition task writes sensor state; close clears it after join. */
static bool pressed;
static uint32_t last_x, last_y;
static int32_t reset_pin = -1, interrupt_pin = -1;
static TaskHandle_t worker, irq_worker;
static SemaphoreHandle_t worker_done;
static bool stopping, failed, handler_added, service_acquired;
static portMUX_TYPE touch_lock = portMUX_INITIALIZER_UNLOCKED;
static touch_event events[TOUCH_QUEUE_CAPACITY];
static unsigned event_head, event_count;

#ifdef UVM_PROFILE
static uvm_touch_profile_t profile;
static int64_t last_read_started;
/* Owner-only diagnostic: lifecycle commands cannot close/reuse the task while
 * this query runs. ESP-IDF reports the high-water mark in bytes. */
uint32_t uvm_touch_worker_stack_free(void) {
    return worker ? (uint32_t)uxTaskGetStackHighWaterMark(worker) : 0;
}
void uvm_touch_profile_read(uvm_touch_profile_t *out) {
    if (!out) return;
    portENTER_CRITICAL(&touch_lock);
    *out = profile;
    portEXIT_CRITICAL(&touch_lock);
}
void uvm_touch_profile_reset(void) {
    portENTER_CRITICAL(&touch_lock);
    profile = (uvm_touch_profile_t){0};
    last_read_started = 0;
    portEXIT_CRITICAL(&touch_lock);
}
#endif

/* Caller holds touch_lock. Preserve every down/up transition until a bounded
 * overflow makes delivery ambiguous; the existing -1 contract then disposes
 * the renderer instead of leaving a pointer pressed or fabricating a click. */
static void enqueue_locked(int32_t phase, uint32_t x, uint32_t y) {
    if (failed || stopping) return;
    if (phase == 2 && event_count) {
        unsigned last = (event_head + event_count - 1) % TOUCH_QUEUE_CAPACITY;
        if (events[last].phase == 2) {
            events[last].x = x; events[last].y = y;
            return;
        }
    }
    if (event_count == TOUCH_QUEUE_CAPACITY) {
        /* Motion may be replaced/dropped, but never overwrite a down or up. */
        unsigned motion = event_count;
        for (unsigned i = 0; i < event_count; ++i) {
            if (events[(event_head + i) % TOUCH_QUEUE_CAPACITY].phase == 2) { motion = i; break; }
        }
        if (motion < event_count) {
            for (unsigned i = motion; i + 1 < event_count; ++i)
                events[(event_head + i) % TOUCH_QUEUE_CAPACITY] = events[(event_head + i + 1) % TOUCH_QUEUE_CAPACITY];
            event_count--;
        } else if (phase == 2) {
            return;
        } else {
            failed = true;
            event_count = 0;
#ifdef UVM_PROFILE
            profile.errors++;
#endif
            return;
        }
    }
    events[(event_head + event_count++) % TOUCH_QUEUE_CAPACITY] = (touch_event){x, y, phase};
}

static void acquire_sample(void) {
    uint8_t address = 0x02, data[5];
#ifdef UVM_PROFILE
    int64_t read_started = esp_timer_get_time();
    bool was_pressed = pressed;
#endif
    esp_err_t error = i2c_master_transmit_receive(touch, &address, 1, data, sizeof(data), TOUCH_READ_TIMEOUT_MS);
    portENTER_CRITICAL(&touch_lock);
#ifdef UVM_PROFILE
    uint64_t duration = (uint64_t)(esp_timer_get_time() - read_started);
    /* Idle interrupt waits are intentional, not acquisition starvation. */
    if (profile.samples && (was_pressed || interrupt_pin < 0)) {
        uint64_t gap = (uint64_t)(read_started - last_read_started);
        if (gap > profile.max_gap_us) profile.max_gap_us = gap;
    }
    last_read_started = read_started;
    profile.samples++;
    if (duration > profile.max_read_us) profile.max_read_us = duration;
    if (error != ESP_OK) profile.errors++;
#endif
    if (error != ESP_OK) {
        failed = true; event_count = 0;
        portEXIT_CRITICAL(&touch_lock);
        uvm_owner_notify();
        return;
    }
    uint8_t count = data[0], event = data[1] >> 6;
    if (count == 0 || event == 1) {
        if (pressed) {
            pressed = false;
#ifdef UVM_PROFILE
            profile.up++;
#endif
            enqueue_locked(3, last_x, last_y);
        }
    } else if (count == 1 && event != 3) {
        uint32_t px = ((data[1] & 0x0F) << 8) | data[2];
        uint32_t py = ((data[3] & 0x0F) << 8) | data[4];
        uint32_t x, y;
        /* Sensor mounting is independent of the LCD address-order correction. */
        if (uvm_touch_orientation_point(display_rotation, touch_calibration, 240, 240, px, py, &x, &y)
            && (!pressed || x != last_x || y != last_y)) {
#ifdef UVM_PROFILE
            if (pressed) profile.move++; else profile.down++;
#endif
            enqueue_locked(pressed ? 2 : 1, x, y);
            pressed = true; last_x = x; last_y = y;
        }
    }
    bool notify = event_count != 0 || failed;
    portEXIT_CRITICAL(&touch_lock);
    if (notify) uvm_owner_notify();
}

static TickType_t acquisition_wait(void) {
    if (failed) return portMAX_DELAY;
    /* Triggered reports wake immediately. A contact-only safety check handles
     * a lost/coalesced release IRQ; no periodic reads while interrupt-idle.
     * Boards without INT retain a worker-based 20 ms polling fallback. */
    return interrupt_pin < 0 || pressed ? pdMS_TO_TICKS(TOUCH_RELEASE_CHECK_MS) + (pdMS_TO_TICKS(TOUCH_RELEASE_CHECK_MS) == 0) : portMAX_DELAY;
}
static void acquisition_task(void *unused) {
    (void)unused;
    for (;;) {
        ulTaskNotifyTake(pdTRUE, acquisition_wait());
        portENTER_CRITICAL(&touch_lock);
        bool stop = stopping, fault = failed;
        portEXIT_CRITICAL(&touch_lock);
        if (stop) break;
        if (!fault) acquire_sample();
    }
    /* Nothing after this acknowledgement accesses driver/I2C state. The task
     * deletes itself; the owner may release the device after taking done. */
    xSemaphoreGive(worker_done);
    vTaskDelete(NULL);
}
static void IRAM_ATTR touch_interrupt(void *unused) {
    (void)unused;
    BaseType_t awakened = pdFALSE;
    portENTER_CRITICAL_ISR(&touch_lock);
    if (irq_worker) vTaskNotifyGiveFromISR(irq_worker, &awakened);
    portEXIT_CRITICAL_ISR(&touch_lock);
    if (awakened) portYIELD_FROM_ISR();
}

void uvm_touch_close(void) {
    /* Detach the ISR target under the same lock used by a possibly remote
     * GPIO service ISR before notifying/joining and destroying its task. */
    portENTER_CRITICAL(&touch_lock);
    irq_worker = NULL;
    stopping = true;
    portEXIT_CRITICAL(&touch_lock);
    if (handler_added) {
        gpio_intr_disable((gpio_num_t)interrupt_pin);
        gpio_isr_handler_remove((gpio_num_t)interrupt_pin);
        handler_added = false;
    }
    if (worker) {
        xTaskNotifyGive(worker);
        xSemaphoreTake(worker_done, portMAX_DELAY);
        worker = NULL;
    }
    if (worker_done) { vSemaphoreDelete(worker_done); worker_done = NULL; }
    if (service_acquired) { uvm_gpio_isr_service_release(); service_acquired = false; }
    if (touch) { if (uvm_i2c_device_close(touch) != ESP_OK) return; touch = NULL; }
    if (reset_pin >= 0) uvm_gpio_close(reset_pin);
    if (interrupt_pin >= 0) uvm_gpio_close(interrupt_pin);
    reset_pin = interrupt_pin = -1;
    pressed = false; last_x = last_y = 0;
    display_rotation = touch_calibration = 0;
    portENTER_CRITICAL(&touch_lock);
    failed = stopping = false;
    event_head = event_count = 0;
    portEXIT_CRITICAL(&touch_lock);
}

esp_err_t uvm_touch_open(uint32_t port, uint32_t sda, uint32_t scl, uint32_t hz,
    uint32_t address, int32_t reset, int32_t interrupt, uint32_t width, uint32_t height,
    int32_t rotation, uint32_t calibration_flags) {
    uvm_touch_close();
    if (touch) return ESP_ERR_INVALID_STATE;
    if ((width != 240 || height != 240) ||
        port > 1 || hz < 1 || hz > 400000 || address != 0x15 || calibration_flags > 7 || reset < -1 || interrupt < -1 ||
        (reset >= 0 && ((uint32_t)reset == sda || (uint32_t)reset == scl || reset == interrupt)) ||
        (interrupt >= 0 && ((uint32_t)interrupt == sda || (uint32_t)interrupt == scl))) return ESP_ERR_INVALID_ARG;
    if (rotation == -1) rotation = 0;
    if (!uvm_rotation_valid(rotation)) return ESP_ERR_INVALID_ARG;
    display_rotation = rotation;
    touch_calibration = calibration_flags;
    esp_err_t error = ESP_OK;
    if (reset >= 0) {
        error = uvm_gpio_open(reset, 1, 0, 0);
        if (error == ESP_OK) {
            reset_pin = reset;
            error = uvm_gpio_write(reset, 0);
            if (error == ESP_OK) {
                vTaskDelay(pdMS_TO_TICKS(10));
                error = uvm_gpio_write(reset, 1);
            }
            if (error == ESP_OK) vTaskDelay(pdMS_TO_TICKS(200));
        }
    }
    if (error == ESP_OK && interrupt >= 0) {
        error = uvm_gpio_open(interrupt, 0, 0, 1);
        if (error == ESP_OK) interrupt_pin = interrupt;
    }
    if (error == ESP_OK) error = uvm_i2c_device_open(port, sda, scl, hz, address, &touch);
    /* CST816S registers: keep the GUI sensor awake, disable gesture-triggered
     * auto-reset (long drags must not reboot the controller), then enable both
     * touch and change low-pulse interrupts. No periodic test/gesture IRQs.
     * See the register declaration linked in this package's README. */
    const uint8_t setup[][2] = {
        {0xFE, 0x01}, {0xFB, 0x00}, {0xFC, 0x00},
        {0xFA, interrupt >= 0 ? 0x60 : 0x00},
    };
    for (unsigned i = 0; error == ESP_OK && i < sizeof(setup) / sizeof(setup[0]); ++i)
        error = i2c_master_transmit(touch, setup[i], sizeof(setup[i]), TOUCH_READ_TIMEOUT_MS);
    if (error == ESP_OK) {
        worker_done = xSemaphoreCreateBinary();
        if (!worker_done) error = ESP_ERR_NO_MEM;
    }
#ifdef UVM_PROFILE
    if (error == ESP_OK) uvm_touch_profile_reset();
#endif
    if (error == ESP_OK && xTaskCreate(acquisition_task, "silicts-touch", TOUCH_WORKER_STACK_BYTES, NULL, 4, &worker) != pdPASS)
        error = ESP_ERR_NO_MEM;
    if (error == ESP_OK && interrupt >= 0) {
        error = uvm_gpio_isr_service_acquire();
        if (error == ESP_OK) service_acquired = true;
        if (error == ESP_OK) error = gpio_set_intr_type((gpio_num_t)interrupt, GPIO_INTR_NEGEDGE);
        portENTER_CRITICAL(&touch_lock);
        irq_worker = worker;
        portEXIT_CRITICAL(&touch_lock);
        if (error == ESP_OK) {
            error = gpio_isr_handler_add((gpio_num_t)interrupt, touch_interrupt, NULL);
            if (error == ESP_OK) handler_added = true;
        }
    }
    if (error == ESP_OK) {
        /* One initial sample catches a finger already down before IRQ setup. */
        xTaskNotifyGive(worker);
    } else {
        uvm_touch_close();
    }
    return error;
}

int32_t uvm_touch_poll(uint32_t *x, uint32_t *y) {
    if (!x || !y) return 0;
    portENTER_CRITICAL(&touch_lock);
    int32_t result = 0;
    if (failed) result = -1;
    else if (event_count) {
        touch_event event = events[event_head];
        event_head = (event_head + 1) % TOUCH_QUEUE_CAPACITY;
        event_count--;
        *x = event.x; *y = event.y; result = event.phase;
    }
    portEXIT_CRITICAL(&touch_lock);
    return result;
}
