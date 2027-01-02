/* uVM ESP-IDF physical hardware implementation. Project license not selected. */
#include "uvm_platform.h"
#include "uvm_peripherals.h"
#include "uvm_usb_dfu.h"
#include "uvm_board_config.h"
#include "uvm_i2c.h"
#ifdef UVM_WITH_GUI
#include "uvm_selected_driver.h"
#include "uvm_display_orientation.h"
#endif
#include "uvm_owner_events.h"
#include "uvm_console.h"
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <sys/time.h>
#include "driver/gpio.h"
#include "driver/uart.h"
#include "driver/uart_select.h"
#include "esp_attr.h"
#include "uvm_spi_hosts.h"
#include "driver/i2c_master.h"
#include "esp_heap_caps.h"
#ifdef UVM_WITH_GUI
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_ops.h"
#include "esp_lcd_panel_vendor.h"
#endif
#include "esp_partition.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

// Optional Map/Set spare capacity only. Existing rows still occupy memory
// while the allocator obtains the replacement, so charge its entire size.
// This is a free-space query, never a change to the allocation policy.
bool uvm_table_reserve_ok(size_t bytes, size_t spare) {
#if CONFIG_HEAP_ABORT_WHEN_ALLOCATION_FAILS
    return false;
#else
    uint32_t caps = MALLOC_CAP_INTERNAL | MALLOC_CAP_DEFAULT;
    size_t floor = 48 * 1024;
#if CONFIG_SPIRAM_USE_MALLOC
    if (bytes > CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL) {
        caps = MALLOC_CAP_SPIRAM | MALLOC_CAP_DEFAULT;
        floor = heap_caps_get_total_size(caps) / 8;
    }
#endif
    const size_t free_bytes = heap_caps_get_free_size(caps);
    return free_bytes >= floor && bytes <= free_bytes - floor && spare <= free_bytes / 8;
#endif
}

#ifdef UVM_WITH_GUI
static esp_lcd_panel_io_handle_t panel_io;
static esp_lcd_panel_handle_t panel;
static SemaphoreHandle_t transfer_done;
static uint8_t *transfer_pixels;
static size_t transfer_capacity;
static uint32_t panel_width, panel_height;
static int panel_bus = -1;
static bool panel_backlight;
static int panel_pins[6] = {-1, -1, -1, -1, -1, -1};
/* The owner queues dirty bands in a full frame of PSRAM or a bounded
 * internal stage. The sender byte-swaps each band into the DMA buffer
 * and waits for SPI. The owner waits only when the stage or queue fills.
 * The sender and its queue are created once and outlive display resets.
 */
typedef struct { int32_t x1, y1, x2, y2; uint32_t offset, length; } display_band;
#define DISPLAY_BAND_SLOTS 32
#define DISPLAY_SENDER_STACK 3072
static uint8_t *stage_pixels;
static size_t stage_capacity, stage_used;
static QueueHandle_t band_queue;
static SemaphoreHandle_t band_sent;
static TaskHandle_t display_sender_task;
/* The owner counts submitted bands, the sender counts sent ones. */
static uint32_t bands_submitted, bands_sent;
static int32_t sender_error;
#endif
static int uart_pins[3][2] = {{-1,-1},{-1,-1},{-1,-1}};
/* Set by the UART driver's interrupt when bytes or an error arrive; the owner
 * reads a port only then, and is woken for it instead of polling. */
static volatile bool uart_input[3];

static void IRAM_ATTR uart_wake(uart_port_t port, uart_select_notif_t notification, BaseType_t *woken) {
    if (notification == UART_SELECT_WRITE_NOTIF || port < 0 || port > 2) return;
    uart_input[port] = true;
    uvm_owner_notify_from_isr(woken);
}
static const esp_partition_t *asset_partition;
static bool generic_spi_owned[2];
static int generic_spi_pins[2][3] = {{-1,-1,-1},{-1,-1,-1}};
static i2c_master_bus_handle_t generic_i2c[2];
/* Audio opens asynchronously while touch uses the same physical I2C bus.
 * IDF serializes transactions, but bus/device lifecycle needs our own lock. */
static SemaphoreHandle_t i2c_registry_mutex;
static portMUX_TYPE i2c_registry_init_mux=portMUX_INITIALIZER_UNLOCKED;
static bool i2c_registry_lock(void) {
    portENTER_CRITICAL(&i2c_registry_init_mux);
    SemaphoreHandle_t lock=i2c_registry_mutex;
    portEXIT_CRITICAL(&i2c_registry_init_mux);
    if(!lock){
        SemaphoreHandle_t candidate=xSemaphoreCreateMutex();if(!candidate)return false;
        portENTER_CRITICAL(&i2c_registry_init_mux);
        if(!i2c_registry_mutex){i2c_registry_mutex=candidate;candidate=NULL;}
        lock=i2c_registry_mutex;
        portEXIT_CRITICAL(&i2c_registry_init_mux);
        if(candidate)vSemaphoreDelete(candidate);
    }
    return xSemaphoreTake(lock,portMAX_DELAY)==pdTRUE;
}
static void i2c_registry_unlock(void){xSemaphoreGive(i2c_registry_mutex);}
static int generic_i2c_pins[2][2] = {{-1,-1},{-1,-1}};

int64_t uvm_wall_time_ms_i64(void) {
    struct timeval now;
    // Return an invalid sample on failure. Bound the multiplication before
    // the common runtime checks the exact epoch-millisecond limit.
    if (gettimeofday(&now, NULL) != 0 ||
        now.tv_sec < -8640000000000LL || now.tv_sec > 8640000000000LL) {
        return INT64_MAX;
    }
    return (int64_t)now.tv_sec * 1000 + now.tv_usec / 1000;
}

int64_t uvm_monotonic_us_i64(void) {
    return esp_timer_get_time();
}

#ifdef UVM_PROFILE
#include "esp_cpu.h"
uint32_t uvm_profile_cycle_count(void) {
    return esp_cpu_get_cycle_count();
}
#endif

// Queried on demand; absent from the hot execution/rendering paths.
void uvm_memory_profile(uint32_t *values) {
    values[0] = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    values[1] = heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    values[2] = heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    values[3] = heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    // ESP-IDF reports this high-water mark in bytes, unlike upstream FreeRTOS.
    values[4] = uxTaskGetStackHighWaterMark(NULL);
}

static bool valid_pin(uint32_t pin) {
    return pin < 64 && (UVM_BOARD_GPIO_MASK & (1ULL << pin)) != 0;
}
const char *uvm_board_id(void) { return UVM_BOARD_ID; }

/* Shared GPIO ISR service: lifecycle calls are serialized by the execution
 * owner. No allocation or lock is needed in this bookkeeping, and no ISR uses
 * it. Function/data section GC removes it when no component acquires a lease. */
static uint32_t gpio_isr_service_leases;
static bool gpio_isr_service_owned;

int32_t uvm_gpio_isr_service_acquire(void) {
    if (gpio_isr_service_leases == UINT32_MAX) return ESP_ERR_INVALID_STATE;
    if (gpio_isr_service_leases) {
        ++gpio_isr_service_leases;
        return ESP_OK;
    }
    esp_err_t error = gpio_install_isr_service(0);
    if (error != ESP_OK && error != ESP_ERR_INVALID_STATE) return error;
    gpio_isr_service_owned = error == ESP_OK;
    gpio_isr_service_leases = 1;
    return ESP_OK;
}

void uvm_gpio_isr_service_release(void) {
    if (!gpio_isr_service_leases || --gpio_isr_service_leases) return;
    if (gpio_isr_service_owned) gpio_uninstall_isr_service();
    gpio_isr_service_owned = false;
}

enum { UVM_GPIO_INPUT, UVM_GPIO_INPUT_PULLUP, UVM_GPIO_INPUT_PULLDOWN,
       UVM_GPIO_OUTPUT, UVM_GPIO_OUTPUT_OPEN_DRAIN };
static uint64_t gpio_owned;
static uint8_t gpio_modes[64];

static bool gpio_mode_valid(uint32_t pin, uint32_t mode, uint32_t initial) {
    return valid_pin(pin) && GPIO_IS_VALID_GPIO((int)pin) && mode <= UVM_GPIO_OUTPUT_OPEN_DRAIN && initial <= 1 &&
        (mode < UVM_GPIO_OUTPUT || GPIO_IS_VALID_OUTPUT_GPIO((int)pin));
}

static esp_err_t gpio_apply_mode(uint32_t pin, uint32_t mode, uint32_t initial) {
    /* Release the driver before changing open-drain behavior. Setting direction
     * directly to INPUT_OUTPUT_OD enables output before setting OD in IDF. A
     * released input stage prevents an unintended push-pull high pulse. */
    esp_err_t error = gpio_set_direction((gpio_num_t)pin, GPIO_MODE_INPUT);
    if (error == ESP_OK && mode >= UVM_GPIO_OUTPUT) {
        error = gpio_set_level((gpio_num_t)pin, initial);
    }
    gpio_config_t config = {
        .pin_bit_mask = 1ULL << pin,
        .mode = mode == UVM_GPIO_OUTPUT_OPEN_DRAIN ? GPIO_MODE_INPUT_OUTPUT_OD :
            mode == UVM_GPIO_OUTPUT ? GPIO_MODE_INPUT_OUTPUT : GPIO_MODE_INPUT,
        .pull_up_en = mode == UVM_GPIO_INPUT_PULLUP ? GPIO_PULLUP_ENABLE : GPIO_PULLUP_DISABLE,
        .pull_down_en = mode == UVM_GPIO_INPUT_PULLDOWN ? GPIO_PULLDOWN_ENABLE : GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    if (error == ESP_OK) error = gpio_config(&config);
    return error;
}

int32_t uvm_gpio_open(uint32_t pin, uint32_t output, uint32_t initial, uint32_t pull) {
    if (output > 1 || pull > 2 || (output && pull)) return ESP_ERR_INVALID_ARG;
    uint32_t mode = output ? UVM_GPIO_OUTPUT : pull;
    if (!gpio_mode_valid(pin, mode, initial)) return ESP_ERR_INVALID_ARG;
    if (gpio_owned & (1ULL << pin)) return ESP_ERR_INVALID_STATE;
    esp_err_t error = gpio_apply_mode(pin, mode, initial);
    if (error != ESP_OK) {
        gpio_reset_pin((gpio_num_t)pin);
        return error;
    }
    gpio_owned |= 1ULL << pin;
    gpio_modes[pin] = (uint8_t)mode;
    return ESP_OK;
}

int32_t uvm_gpio_set_mode(uint32_t pin, uint32_t mode, uint32_t initial) {
    if (!gpio_mode_valid(pin, mode, initial)) return ESP_ERR_INVALID_ARG;
    if (!(gpio_owned & (1ULL << pin))) return ESP_ERR_INVALID_STATE;
    if (gpio_modes[pin] == mode) return ESP_OK;
    /* Only this pin's owned subscription is retired; other/native subscribers
     * and the shared ISR service remain alive. Removed callbacks never rearm. */
    esp_err_t error = ESP_OK;
#ifndef UVM_OMIT_GPIO_INTERRUPT_BRIDGE
    error = uvm_gpio_interrupt_remove(pin);
#endif
    if (error == ESP_OK) error = gpio_apply_mode(pin, mode, initial);
    if (error != ESP_OK) {
        gpio_reset_pin((gpio_num_t)pin);
        gpio_owned &= ~(1ULL << pin);
        return error;
    }
    gpio_modes[pin] = (uint8_t)mode;
    return ESP_OK;
}

int32_t uvm_gpio_read(uint32_t pin) {
    return valid_pin(pin) && (gpio_owned & (1ULL << pin)) ? gpio_get_level((gpio_num_t)pin) : -1;
}
int32_t uvm_gpio_write(uint32_t pin, uint32_t value) {
    if (!valid_pin(pin) || value > 1) return ESP_ERR_INVALID_ARG;
    if (!(gpio_owned & (1ULL << pin)) || gpio_modes[pin] < UVM_GPIO_OUTPUT) return ESP_ERR_INVALID_STATE;
    return gpio_set_level((gpio_num_t)pin, value);
}
void uvm_gpio_close(uint32_t pin) {
    if (valid_pin(pin) && (gpio_owned & (1ULL << pin))) {
#ifndef UVM_OMIT_GPIO_INTERRUPT_BRIDGE
        uvm_gpio_interrupt_remove(pin);
#endif
        gpio_reset_pin((gpio_num_t)pin);
        gpio_owned &= ~(1ULL << pin);
    }
}

int32_t uvm_uart_open(uint32_t port, uint32_t tx, uint32_t rx, uint32_t baud, uint32_t bits, uint32_t parity, uint32_t stop) {
    if (uvm_console_uart_reserved(port)) return ESP_ERR_INVALID_STATE;
    if (port > 2 || !valid_pin(tx) || !valid_pin(rx) || tx == rx || bits < 5 || bits > 8 || parity > 2 || (stop != 1 && stop != 2)) return ESP_ERR_INVALID_ARG;
    if (uart_is_driver_installed((uart_port_t)port)) return ESP_ERR_INVALID_STATE;
    uart_pins[port][0] = tx; uart_pins[port][1] = rx;
    uart_config_t config = {
        .baud_rate = (int)baud,
        .data_bits = (uart_word_length_t)(bits - 5),
        .parity = parity == 1 ? UART_PARITY_ODD : parity == 2 ? UART_PARITY_EVEN : UART_PARITY_DISABLE,
        .stop_bits = stop == 2 ? UART_STOP_BITS_2 : UART_STOP_BITS_1,
        .flow_ctrl = UART_HW_FLOWCTRL_DISABLE,
        .source_clk = UART_SCLK_DEFAULT,
    };
    esp_err_t error = uart_param_config((uart_port_t)port, &config);
    if (error == ESP_OK) error = uart_set_pin((uart_port_t)port, tx, rx, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE);
    if (error == ESP_OK) error = uart_driver_install((uart_port_t)port, 4096, 0, 0, NULL, 0);
    if (error == ESP_OK) {
        uart_input[port] = true;
        /* The driver's select hook. IDF's VFS takes it over for a select() on
         * a UART descriptor and clears it afterwards; nothing selects
         * application UART ports, so it stays ours while the port is open. */
        uart_set_select_notif_callback((uart_port_t)port, uart_wake);
    }
    if (error != ESP_OK) uvm_uart_close(port);
    return error;
}
int32_t uvm_uart_read(uint32_t port, uint8_t *bytes, uint32_t length) {
    if (port > 2 || length > 256) return -1;
    if (!uart_input[port]) return 0;
    /* Clear before reading: bytes arriving meanwhile set it again. */
    uart_input[port] = false;
    int count = uart_read_bytes((uart_port_t)port, bytes, length, 0);
    /* A full read may leave more buffered. */
    if (count < 0 || (uint32_t)count == length) uart_input[port] = true;
    return count;
}
int32_t uvm_uart_write_some(uint32_t port, const uint8_t *bytes, uint32_t length) {
    if (port > 2 || length > 256) return -1;
    /* No wait for slow hardware: the bounded Rust queue owns unsent bytes. */
    return uart_tx_chars((uart_port_t)port, (const char *)bytes, length);
}
void uvm_uart_close(uint32_t port) {
    if (port > 2 || uvm_console_uart_reserved(port)) return;
    if (uart_is_driver_installed((uart_port_t)port)) uart_driver_delete((uart_port_t)port);
    uart_input[port] = false;
    for (int i = 0; i < 2; i++) {
        if (uart_pins[port][i] >= 0) gpio_reset_pin((gpio_num_t)uart_pins[port][i]);
        uart_pins[port][i] = -1;
    }
}

/* SilicTS bus transactions execute synchronously on the runtime owner thread.
 * No transaction or application buffer outlives this call. Configuration is
 * supplied only from the already validated static hardware description. */
static int32_t bus_transaction_result(esp_err_t error) {
    if (error == ESP_OK) return 0;
    if (error == ESP_ERR_TIMEOUT || error == ESP_FAIL || error == ESP_ERR_NOT_FOUND) return 1;
    return error;
}

int32_t uvm_spi_transfer(uint32_t port, int32_t sck, int32_t mosi, int32_t miso, uint32_t hz, uint32_t mode, const uint8_t *tx, uint8_t *rx, uint32_t length) {
    if ((port != 2 && port != 3) || !valid_pin(sck) || !valid_pin(mosi) || (miso >= 0 && !valid_pin(miso)) || hz < 100000 || hz > 40000000 || mode > 3 || !tx || !rx || length == 0 || length > 4096) return ESP_ERR_INVALID_ARG;
    const unsigned index = port - 2;
    spi_host_device_t host = port == 2 ? SPI2_HOST : UVM_SPI_3;
#ifdef UVM_WITH_GUI
    if (panel_bus == host) {
        if (panel_pins[0] != sck || panel_pins[1] != mosi || panel_pins[2] != miso) return ESP_ERR_INVALID_STATE;
    } else
#endif
    if (generic_spi_owned[index]) {
        if (generic_spi_pins[index][0] != sck || generic_spi_pins[index][1] != mosi || generic_spi_pins[index][2] != miso) return ESP_ERR_INVALID_STATE;
    } else {
        spi_bus_config_t config = { .mosi_io_num=mosi, .miso_io_num=miso, .sclk_io_num=sck, .quadwp_io_num=-1, .quadhd_io_num=-1, .max_transfer_sz=4096 };
        esp_err_t error = spi_bus_initialize(host, &config, SPI_DMA_CH_AUTO);
        if (error != ESP_OK) return error;
        generic_spi_owned[index] = true;
        generic_spi_pins[index][0] = sck; generic_spi_pins[index][1] = mosi; generic_spi_pins[index][2] = miso;
    }
    spi_device_interface_config_t config = { .clock_speed_hz=(int)hz, .mode=mode, .spics_io_num=-1, .queue_size=1 };
    spi_device_handle_t device = NULL;
    esp_err_t error = spi_bus_add_device(host, &config, &device);
    if (error != ESP_OK) return error;
    spi_transaction_t transaction = { .length=(size_t)length * 8, .tx_buffer=tx, .rx_buffer=rx };
    /* At the minimum supported clock, 4096 bytes takes less than 330 ms. */
    error = spi_device_polling_transmit(device, &transaction);
    esp_err_t removed = spi_bus_remove_device(device);
    return removed == ESP_OK ? bus_transaction_result(error) : removed;
}

static esp_err_t i2c_device_open_locked(uint32_t port, uint32_t sda, uint32_t scl, uint32_t hz, uint32_t address, i2c_master_dev_handle_t *device) {
    if (!device) return ESP_ERR_INVALID_ARG;
    *device = NULL;
    if (port > 1 || !valid_pin(sda) || !valid_pin(scl) || sda == scl || hz < 1 || hz > 1000000 || address < 0x08 || address > 0x77) return ESP_ERR_INVALID_ARG;
    if (generic_i2c[port]) {
        if (generic_i2c_pins[port][0] != (int)sda || generic_i2c_pins[port][1] != (int)scl) return ESP_ERR_INVALID_STATE;
    } else {
        i2c_master_bus_config_t config = { .i2c_port=(i2c_port_num_t)port, .sda_io_num=(gpio_num_t)sda, .scl_io_num=(gpio_num_t)scl, .clk_source=I2C_CLK_SRC_DEFAULT, .glitch_ignore_cnt=7, .flags.enable_internal_pullup=true };
        esp_err_t error = i2c_new_master_bus(&config, &generic_i2c[port]);
        if (error != ESP_OK) return error;
        generic_i2c_pins[port][0] = sda; generic_i2c_pins[port][1] = scl;
    }
    i2c_device_config_t config = { .dev_addr_length=I2C_ADDR_BIT_LEN_7, .device_address=address, .scl_speed_hz=hz };
    return i2c_master_bus_add_device(generic_i2c[port], &config, device);
}

esp_err_t uvm_i2c_device_open(uint32_t port,uint32_t sda,uint32_t scl,uint32_t hz,uint32_t address,i2c_master_dev_handle_t *device) {
    if(!device)return ESP_ERR_INVALID_ARG;
    *device=NULL;
    if(!i2c_registry_lock())return ESP_ERR_NO_MEM;
    esp_err_t error=i2c_device_open_locked(port,sda,scl,hz,address,device);
    i2c_registry_unlock();return error;
}
esp_err_t uvm_i2c_device_close(i2c_master_dev_handle_t device) {
    if(!device)return ESP_ERR_INVALID_ARG;
    if(!i2c_registry_lock())return ESP_ERR_NO_MEM;
    esp_err_t error=i2c_master_bus_rm_device(device);i2c_registry_unlock();return error;
}

int32_t uvm_i2c_transfer(uint32_t port, uint32_t sda, uint32_t scl, uint32_t hz, uint32_t address, const uint8_t *tx, uint32_t tx_length, uint8_t *rx, uint32_t rx_length) {
    if (tx_length > 4096 || rx_length > 4096 || (tx_length && !tx) || (rx_length && !rx) || (!tx_length && !rx_length)) return ESP_ERR_INVALID_ARG;
    i2c_master_dev_handle_t device = NULL;
    esp_err_t error = uvm_i2c_device_open(port, sda, scl, hz, address, &device);
    if (error != ESP_OK) return error;
    if (tx_length && rx_length) error = i2c_master_transmit_receive(device, tx, tx_length, rx, rx_length, 1000);
    else if (tx_length) error = i2c_master_transmit(device, tx, tx_length, 1000);
    else error = i2c_master_receive(device, rx, rx_length, 1000);
    esp_err_t removed = uvm_i2c_device_close(device);
    return removed == ESP_OK ? bus_transaction_result(error) : removed;
}

void uvm_buses_close(void) {
#ifndef UVM_OMIT_I2C_REGISTRY
    if(!i2c_registry_lock())return;
#endif
    for (unsigned i=0; i<2; i++) {
#ifndef UVM_OMIT_I2C_REGISTRY
        if (generic_i2c[i]) {
            /* Failed device teardown retains its bus and pins until retry. */
            if(i2c_del_master_bus(generic_i2c[i])!=ESP_OK)continue;
            generic_i2c[i] = NULL;
        }
        for (unsigned j=0; j<2; j++) {
            if (generic_i2c_pins[i][j] >= 0) gpio_reset_pin((gpio_num_t)generic_i2c_pins[i][j]);
            generic_i2c_pins[i][j] = -1;
        }
#endif
#ifndef UVM_OMIT_SPI_REGISTRY
        if (generic_spi_owned[i]) { spi_bus_free(i == 0 ? SPI2_HOST : UVM_SPI_3); generic_spi_owned[i] = false; }
        for (unsigned j=0; j<3; j++) {
            if (generic_spi_pins[i][j] >= 0) gpio_reset_pin((gpio_num_t)generic_spi_pins[i][j]);
            generic_spi_pins[i][j] = -1;
        }
#endif
    }
#ifndef UVM_OMIT_I2C_REGISTRY
    i2c_registry_unlock();
#endif
}

#ifdef UVM_WITH_GUI
static bool color_done(esp_lcd_panel_io_handle_t io, esp_lcd_panel_io_event_data_t *event, void *context) {
    (void)io; (void)event;
    BaseType_t wake = pdFALSE;
    xSemaphoreGiveFromISR((SemaphoreHandle_t)context, &wake);
    return wake == pdTRUE;
}

/* Send one staged band and wait for its transfer. After a failure nothing more
 * is sent; the owner reports the error at its next flush. */
static void display_send_band(const display_band *band) {
    int32_t error = __atomic_load_n(&sender_error, __ATOMIC_ACQUIRE);
    if (error == ESP_OK) {
        /* SPI panels consume big-endian RGB565; LVGL renders native-endian
         * pixels. Swap two pixels per aligned word (bands start on 4 bytes). */
        uint8_t *target = __builtin_assume_aligned(transfer_pixels, 4);
        const uint8_t *source = __builtin_assume_aligned(stage_pixels + band->offset, 4);
        uint32_t length = band->length;
        for (uint32_t i = 0; i < length / 4; i++) {
            uint32_t value;
            memcpy(&value, source + i * 4, 4);
            value = ((value & 0xff00ff00u) >> 8) | ((value & 0x00ff00ffu) << 8);
            memcpy(target + i * 4, &value, 4);
        }
        if (length & 2) { target[length - 2] = source[length - 1]; target[length - 1] = source[length - 2]; }
        xSemaphoreTake(transfer_done, 0);
        error = esp_lcd_panel_draw_bitmap(panel, band->x1, band->y1, band->x2 + 1, band->y2 + 1, transfer_pixels);
        if (error == ESP_OK && xSemaphoreTake(transfer_done, pdMS_TO_TICKS(500)) != pdTRUE) error = ESP_ERR_TIMEOUT;
        if (error != ESP_OK) __atomic_store_n(&sender_error, error, __ATOMIC_RELEASE);
    }
    __atomic_add_fetch(&bands_sent, 1, __ATOMIC_RELEASE);
    xSemaphoreGive(band_sent);
    /* The owner renders the next frame once the panel has caught up. */
    uvm_owner_notify();
}

static void display_sender(void *unused) {
    (void)unused;
    display_band band;
    while (true) {
        if (xQueueReceive(band_queue, &band, portMAX_DELAY) == pdTRUE) display_send_band(&band);
    }
}

static bool display_sender_start(void) {
    static StaticQueue_t queue_storage;
    static uint8_t queue_items[DISPLAY_BAND_SLOTS * sizeof(display_band)];
    static StaticSemaphore_t sent_storage;
    static StaticTask_t task_storage;
    static StackType_t task_stack[DISPLAY_SENDER_STACK / sizeof(StackType_t)];
    if (display_sender_task) return true;
    band_queue = xQueueCreateStatic(DISPLAY_BAND_SLOTS, sizeof(display_band), queue_items, &queue_storage);
    band_sent = xSemaphoreCreateBinaryStatic(&sent_storage);
    if (!band_queue || !band_sent) return false;
    /* Above the owner, so the next band starts as soon as the previous one ends. */
    display_sender_task = xTaskCreateStatic(display_sender, "silicts-display", DISPLAY_SENDER_STACK / sizeof(StackType_t), NULL, 5, task_stack, &task_storage);
    return display_sender_task != NULL;
}

static bool display_idle(void) {
    return __atomic_load_n(&bands_sent, __ATOMIC_ACQUIRE) == bands_submitted;
}

/* Every queued band ends within its 500 ms transfer timeout, or is skipped
 * after a failure, so the wait is bounded by the queue depth. */
static esp_err_t display_wait_idle(void) {
    while (!display_idle()) {
        if (xSemaphoreTake(band_sent, pdMS_TO_TICKS(1000)) != pdTRUE && !display_idle()) return ESP_ERR_TIMEOUT;
    }
    return ESP_OK;
}

int32_t uvm_display_busy(void) {
    return panel && !display_idle() && __atomic_load_n(&sender_error, __ATOMIC_ACQUIRE) == ESP_OK;
}

void uvm_display_close(void) {
    /* The sender reads the panel and the DMA buffer; let it finish first. A
     * timed-out transfer is drained by panel_io_spi_del below. */
    if (display_sender_task) display_wait_idle();
    uvm_backlight_close();
    if (panel_backlight) {
        gpio_set_level(UVM_BOARD_BACKLIGHT_PIN, 0);
        gpio_reset_pin(UVM_BOARD_BACKLIGHT_PIN);
        panel_backlight = false;
    }
    if (panel) { esp_lcd_panel_disp_on_off(panel, false); esp_lcd_panel_del(panel); panel = NULL; }
    /* IDF panel_io_spi_del drains every queued SPI transaction before returning,
       including after a flush timeout. Keep DMA storage and callback state alive. */
    if (panel_io) { esp_lcd_panel_io_del(panel_io); panel_io = NULL; }
    if (panel_bus >= 0) { spi_bus_free((spi_host_device_t)panel_bus); panel_bus = -1; }
    for (int i = 0; i < 6; i++) {
        if (panel_pins[i] >= 0) gpio_reset_pin((gpio_num_t)panel_pins[i]);
        panel_pins[i] = -1;
    }
    if (transfer_done) { vSemaphoreDelete(transfer_done); transfer_done = NULL; }
    if (transfer_pixels) { heap_caps_free(transfer_pixels); transfer_pixels = NULL; }
    if (stage_pixels) { heap_caps_free(stage_pixels); stage_pixels = NULL; }
    transfer_capacity = stage_capacity = stage_used = 0;
    __atomic_store_n(&sender_error, ESP_OK, __ATOMIC_RELEASE);
    panel_width = panel_height = 0;
}

int32_t uvm_display_set_brightness(double percent) {
    if (!panel || !panel_backlight) return ESP_ERR_NOT_SUPPORTED;
    return uvm_backlight_set(UVM_BOARD_BACKLIGHT_PIN, percent);
}

int32_t uvm_display_open(uint32_t driver, uint32_t port, uint32_t width, uint32_t height, int32_t sck, int32_t mosi, int32_t miso, int32_t cs, int32_t dc, int32_t reset, uint32_t hz, uint32_t mode, int32_t rotation, uint32_t mirrors, uint32_t color_order, uint32_t invert_color) {
    /* One selected native factory; reject mismatched setup before allocation. */
    if (driver != UVM_SELECTED_DISPLAY_SELECTOR) return ESP_ERR_NOT_SUPPORTED;
    if ((port != 2 && port != 3) || width < 1 || width > 4096 || height < 1 || height > 4096 || mode > 3 || hz == 0 || hz > 40000000 || !valid_pin(sck) || !valid_pin(mosi) || !valid_pin(dc) || (miso >= 0 && !valid_pin(miso)) || (cs >= 0 && !valid_pin(cs)) || (reset >= 0 && !valid_pin(reset))) return ESP_ERR_INVALID_ARG;
    if (!uvm_rotation_valid(rotation) || mirrors > 3 || color_order > 1 || invert_color > 1) return ESP_ERR_INVALID_ARG;
    bool swap = rotation == 90 || rotation == 270;
    uint32_t max_width = swap ? UVM_SELECTED_DISPLAY_HEIGHT : UVM_SELECTED_DISPLAY_WIDTH;
    uint32_t max_height = swap ? UVM_SELECTED_DISPLAY_WIDTH : UVM_SELECTED_DISPLAY_HEIGHT;
    if (width > max_width || height > max_height || (UVM_SELECTED_DISPLAY_EXACT && (width != max_width || height != max_height))) return ESP_ERR_INVALID_ARG;
    uvm_display_close();
    bool onboard = UVM_BOARD_BACKLIGHT_PIN >= 0 && port == UVM_BOARD_DISPLAY_PORT &&
        sck == UVM_BOARD_DISPLAY_SCK && mosi == UVM_BOARD_DISPLAY_MOSI && miso == UVM_BOARD_DISPLAY_MISO &&
        cs == UVM_BOARD_DISPLAY_CS && dc == UVM_BOARD_DISPLAY_DC && reset == UVM_BOARD_DISPLAY_RESET;
    if (onboard) {
        gpio_config_t backlight = { .pin_bit_mask = 1ULL << (UVM_BOARD_BACKLIGHT_PIN & 63), .mode = GPIO_MODE_OUTPUT };
        esp_err_t error = gpio_set_level(UVM_BOARD_BACKLIGHT_PIN, 0);
        if (error == ESP_OK) error = gpio_config(&backlight);
        if (error != ESP_OK) { gpio_reset_pin(UVM_BOARD_BACKLIGHT_PIN); return error; }
        panel_backlight = true;
    }
    int pins[6] = {sck, mosi, miso, cs, dc, reset};
    memcpy(panel_pins, pins, sizeof(pins));
    spi_host_device_t host = port == 2 ? SPI2_HOST : UVM_SPI_3;
#if !CONFIG_SPIRAM
#ifndef UVM_DISPLAY_STAGE_ROWS
#define UVM_DISPLAY_STAGE_ROWS 64
#endif
#ifndef UVM_STARTUP_BUFFER_BYTES
#define UVM_STARTUP_BUFFER_BYTES 0
#endif
    /* Match the LVGL RGB565 partial draw buffer. Every legal flush must
     * fit even when the internal heap can only stage one strip. */
    const size_t draw_rows = height < 32 ? height : 32;
    const size_t stage_rows = height < UVM_DISPLAY_STAGE_ROWS ? height : UVM_DISPLAY_STAGE_ROWS;
    if (stage_rows < draw_rows) { uvm_display_close(); return ESP_ERR_INVALID_ARG; }
    transfer_capacity = width * draw_rows * 2;
    panel_width = width; panel_height = height;
    transfer_pixels = heap_caps_malloc(transfer_capacity, MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL);
    transfer_done = xSemaphoreCreateBinary();
    const uint32_t caps = MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT;
    const size_t single_strip = transfer_capacity + DISPLAY_BAND_SLOTS * 2;
    stage_capacity = width * stage_rows * 2 + DISPLAY_BAND_SLOTS * 2;
    if (stage_capacity > single_strip) {
        /* The panel opens before LVGL. Only spend optional staging bytes
         * if the same block can still fit its draw strip and the heap
         * has room for the compiler's startup buffers at the same time. */
        multi_heap_info_t heap;
        heap_caps_get_info(&heap, caps);
        const size_t strips = stage_capacity + transfer_capacity;
        if (heap.largest_free_block < strips ||
            heap.total_free_bytes < (uint64_t)strips + UVM_STARTUP_BUFFER_BYTES)
            stage_capacity = single_strip;
    }
    stage_pixels = heap_caps_malloc(stage_capacity, caps);
    if (!stage_pixels && stage_capacity > single_strip) {
        /* Fragmentation can leave room for only a single strip. The sender
         * already drains before reuse, so this needs no special flush path. */
        stage_capacity = single_strip;
        stage_pixels = heap_caps_malloc(stage_capacity, caps);
    }
#else
    /* Keep existing PSRAM images reproducible, including debug locations. */
#line 553
    transfer_capacity = width * 32 * 2;
    panel_width = width; panel_height = height;
    transfer_pixels = heap_caps_malloc(transfer_capacity, MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL);
    transfer_done = xSemaphoreCreateBinary();
    /* One whole frame, plus word-alignment padding for every queued band: a
     * full redraw is queued without waiting for the panel. */
    stage_capacity = (size_t)width * height * 2 + DISPLAY_BAND_SLOTS * 2;
    stage_pixels = heap_caps_malloc(stage_capacity, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
#endif
#if CONFIG_SPIRAM
#line 560
#endif
    if (!transfer_pixels || !transfer_done || !stage_pixels || !display_sender_start()) { uvm_display_close(); return ESP_ERR_NO_MEM; }
    spi_bus_config_t bus = { .mosi_io_num = mosi, .miso_io_num = miso, .sclk_io_num = sck, .quadwp_io_num = -1, .quadhd_io_num = -1, .max_transfer_sz = (int)(transfer_capacity < 4096 ? 4096 : transfer_capacity) };
    esp_err_t error = spi_bus_initialize(host, &bus, SPI_DMA_CH_AUTO);
    if (error != ESP_OK) { uvm_display_close(); return error; }
    panel_bus = host;
    esp_lcd_panel_io_spi_config_t io = {
        .cs_gpio_num = cs, .dc_gpio_num = dc, .spi_mode = mode,
        .pclk_hz = hz, .trans_queue_depth = 2,
        .on_color_trans_done = color_done, .user_ctx = transfer_done,
        .lcd_cmd_bits = 8, .lcd_param_bits = 8,
    };
    error = esp_lcd_new_panel_io_spi((esp_lcd_spi_bus_handle_t)host, &io, &panel_io);
    esp_lcd_panel_dev_config_t device = { .reset_gpio_num = reset, .rgb_ele_order = color_order == 1 ? LCD_RGB_ELEMENT_ORDER_BGR : LCD_RGB_ELEMENT_ORDER_RGB, .bits_per_pixel = 16 };
    if (error == ESP_OK) error = UVM_SELECTED_PANEL_FACTORY(panel_io, &device, &panel);
    if (error == ESP_OK) error = esp_lcd_panel_reset(panel);
    if (error == ESP_OK) error = esp_lcd_panel_init(panel);
    if (error == ESP_OK) {
        uint8_t axes = uvm_orientation_madctl(rotation, mirrors, UVM_SELECTED_DISPLAY_REVERSE_AXES);
        error = esp_lcd_panel_mirror(panel, (axes & 0x40) != 0, (axes & 0x80) != 0);
        if (error == ESP_OK) error = esp_lcd_panel_swap_xy(panel, (axes & 0x20) != 0);
        if (error == ESP_OK) error = esp_lcd_panel_invert_color(panel, invert_color != 0);
    }
    if (error == ESP_OK) error = esp_lcd_panel_disp_on_off(panel, true);
    if (error == ESP_OK && onboard) error = gpio_set_level(UVM_BOARD_BACKLIGHT_PIN, 1);
    if (error != ESP_OK) uvm_display_close();
    return error;
}

int32_t uvm_display_flush(int32_t x1, int32_t y1, int32_t x2, int32_t y2, const uint8_t *pixels, uint32_t length) {
    if (!panel || !pixels || x1 < 0 || y1 < 0 || x2 < x1 || y2 < y1 || x2 >= panel_width || y2 >= panel_height || length > transfer_capacity || length != (uint32_t)(x2 - x1 + 1) * (uint32_t)(y2 - y1 + 1) * 2) return ESP_ERR_INVALID_ARG;
    int32_t error = __atomic_load_n(&sender_error, __ATOMIC_ACQUIRE);
    if (error != ESP_OK) return error;
    /* Keep each band word aligned. A full-frame PSRAM stage normally
     * wraps at a frame boundary. A smaller internal stage or overlapping
     * dirty areas may need to wrap earlier. Never reuse bytes until the
     * sender has consumed every queued band. */
    size_t offset = (stage_used + 3) & ~(size_t)3;
    if (display_idle()) offset = 0;
    else if (offset + length > stage_capacity) {
        error = display_wait_idle();
        if (error == ESP_OK) error = __atomic_load_n(&sender_error, __ATOMIC_ACQUIRE);
        if (error != ESP_OK) return error;
        offset = 0;
    }
    memcpy(stage_pixels + offset, pixels, length);
    display_band band = { x1, y1, x2, y2, (uint32_t)offset, length };
    bands_submitted++;
    if (xQueueSend(band_queue, &band, pdMS_TO_TICKS(1000)) != pdTRUE) { bands_submitted--; return ESP_ERR_TIMEOUT; }
    stage_used = offset + length;
    return ESP_OK;
}


#ifdef UVM_PROFILE
/* Diagnostic only: identical path/buffers on baseline and selected-driver builds.
 * Allocation/setup is outside timing; every flush includes the stage copy, the
 * sender's byte swap and DMA completion. */
int32_t uvm_display_benchmark(uint32_t iterations, uint64_t *metrics) {
    if (!panel || !metrics || iterations < 1 || iterations > 500) return ESP_ERR_INVALID_ARG;
    const uint32_t rows = panel_height < 16 ? panel_height : 16;
    const uint32_t length = panel_width * rows * 2;
    uint8_t *pixels = heap_caps_malloc(length, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (!pixels) return ESP_ERR_NO_MEM;
    memset(pixels, 0x5a, length);
    metrics[0] = metrics[1] = metrics[2] = 0;
    const int64_t started = esp_timer_get_time();
    int32_t error = ESP_OK;
    for (uint32_t i = 0; i < iterations; i++) {
        error = uvm_display_flush(0, 0, panel_width - 1, rows - 1, pixels, length);
        if (error != ESP_OK) break;
        metrics[0]++;
    }
    /* Count completed transfers only. */
    if (error == ESP_OK) error = display_wait_idle();
    if (error == ESP_OK) error = __atomic_load_n(&sender_error, __ATOMIC_ACQUIRE);
    metrics[2] = (uint64_t)(esp_timer_get_time() - started);
    metrics[1] = metrics[0] * panel_width * rows;
    heap_caps_free(pixels);
    return error;
}
#endif

#endif /* UVM_WITH_GUI */

/* Preserve source locations for headless builds as well. */
#if CONFIG_SPIRAM || !defined(UVM_WITH_GUI)
#line 644
#endif
int32_t uvm_asset_read(uint32_t offset, uint8_t *bytes, uint32_t length) {
    if (!asset_partition) asset_partition = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_ANY, "uvm_assets");
    if (!asset_partition || offset > asset_partition->size || length > asset_partition->size - offset) return ESP_ERR_INVALID_SIZE;
    return esp_partition_read(asset_partition, offset, bytes, length);
}
#ifdef UVM_WITH_GUI
/* Keep immutable font data flash-backed for its entire LVGL lifetime. The
 * asset partition is never written by the running application. */
int32_t uvm_asset_map(uint32_t offset, uint32_t length, const uint8_t **bytes, uint32_t *handle) {
    if (!bytes || !handle || !length) return ESP_ERR_INVALID_ARG;
    if (!asset_partition) asset_partition = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_ANY, "uvm_assets");
    if (!asset_partition || offset > asset_partition->size || length > asset_partition->size - offset) return ESP_ERR_INVALID_SIZE;
    const void *mapped = NULL;
    esp_partition_mmap_handle_t mapping;
    esp_err_t error = esp_partition_mmap(asset_partition, offset, length, ESP_PARTITION_MMAP_DATA, &mapped, &mapping);
    if (error != ESP_OK) return error;
    *bytes = mapped;
    *handle = mapping;
    return ESP_OK;
}
void uvm_asset_unmap(uint32_t handle) { esp_partition_munmap(handle); }
#endif
void uvm_delay(uint32_t milliseconds) { vTaskDelay(pdMS_TO_TICKS(milliseconds)); }
/* A bare taskYIELD() can immediately reschedule this task ahead of idle work.
 * Blocking for one complete tick allows lower-priority tasks to make progress.
 * This deliberately does not feed the application watchdog. */
void uvm_scheduler_yield(void) { vTaskDelay(1); }
void uvm_reboot(void) { esp_restart(); }

#ifdef UVM_WITH_ARDUINO
extern void uvm_initialize_arduino(void);
#endif
#ifdef UVM_CONSOLE_INPUT
/* Rust lists the console commands this build accepts (a static string). */
extern const char *uvm_console_commands(void);
#endif
void app_main(void) {
    ESP_ERROR_CHECK(uvm_console_initialize());
    ESP_ERROR_CHECK(uvm_usb_dfu_initialize());
#ifdef UVM_WITH_ARDUINO
    uvm_initialize_arduino();
#endif
    const char *console = uvm_console_name();
#ifdef UVM_CONSOLE_INPUT
    if (console) printf("SilicTS " SILICTS_TARGET_NAME " firmware: %s console ready (%s)\n", console, uvm_console_commands());
#else
    /* Production firmware reads no console input: the console is output only. */
    if (console) printf("SilicTS " SILICTS_TARGET_NAME " firmware: %s console output\n", console);
#endif
    uvm_firmware_main();
    puts("SilicTS firmware initialization failed; reset the board to retry");
    for (;;) uvm_delay(1000);
}

