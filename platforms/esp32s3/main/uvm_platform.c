/* uVM ESP-IDF physical hardware implementation. Project license not selected. */
#include "uvm_platform.h"
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <sys/time.h>
#include "driver/gpio.h"
#include "driver/uart.h"
#include "driver/spi_master.h"
#include "driver/usb_serial_jtag.h"
#include "driver/usb_serial_jtag_vfs.h"
#include "esp_heap_caps.h"
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_ops.h"
#include "esp_lcd_panel_vendor.h"
#include "esp_partition.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

static esp_lcd_panel_io_handle_t panel_io;
static esp_lcd_panel_handle_t panel;
static SemaphoreHandle_t transfer_done;
static uint8_t *transfer_pixels;
static size_t transfer_capacity;
static uint32_t panel_width, panel_height;
static int panel_bus = -1;
static int panel_pins[6] = {-1, -1, -1, -1, -1, -1};
static int uart_pins[3][2] = {{-1,-1},{-1,-1},{-1,-1}};
static const esp_partition_t *asset_partition;

double uvm_wall_time_ms(void) {
    struct timeval now;
    gettimeofday(&now, NULL);
    return (double)now.tv_sec * 1000.0 + (double)(now.tv_usec / 1000);
}

double uvm_monotonic_us(void) {
    return (double)esp_timer_get_time();
}

static bool valid_pin(uint32_t pin) {
    if (pin >= 49 || (pin >= 22 && pin <= 34)) return false;
    /* Reference reserves boot straps, USB JTAG and octal PSRAM. */
    return pin != 0 && pin != 3 && pin != 19 && pin != 20 &&
           pin != 35 && pin != 36 && pin != 37 && pin != 45 && pin != 46;
}

int32_t uvm_gpio_open(uint32_t pin, uint32_t output, uint32_t initial, uint32_t pull) {
    if (!valid_pin(pin) || output > 1 || initial > 1 || pull > 2) return ESP_ERR_INVALID_ARG;
    gpio_config_t config = {
        .pin_bit_mask = 1ULL << pin,
        .mode = output ? GPIO_MODE_INPUT_OUTPUT : GPIO_MODE_INPUT,
        .pull_up_en = pull == 1 ? GPIO_PULLUP_ENABLE : GPIO_PULLUP_DISABLE,
        .pull_down_en = pull == 2 ? GPIO_PULLDOWN_ENABLE : GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    if (output) gpio_set_level((gpio_num_t)pin, initial);
    esp_err_t error = gpio_config(&config);
    if (error != ESP_OK) gpio_reset_pin((gpio_num_t)pin);
    return error;
}
int32_t uvm_gpio_read(uint32_t pin) {
    return valid_pin(pin) ? gpio_get_level((gpio_num_t)pin) : -1;
}
int32_t uvm_gpio_write(uint32_t pin, uint32_t value) {
    return valid_pin(pin) && value <= 1 ? gpio_set_level((gpio_num_t)pin, value) : ESP_ERR_INVALID_ARG;
}
void uvm_gpio_close(uint32_t pin) {
    if (valid_pin(pin)) gpio_reset_pin((gpio_num_t)pin);
}

int32_t uvm_uart_open(uint32_t port, uint32_t tx, uint32_t rx, uint32_t baud, uint32_t bits, uint32_t parity, uint32_t stop) {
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
    if (error != ESP_OK) uvm_uart_close(port);
    return error;
}
int32_t uvm_uart_read(uint32_t port, uint8_t *bytes, uint32_t length) {
    if (port > 2 || length > 256) return -1;
    return uart_read_bytes((uart_port_t)port, bytes, length, 0);
}
int32_t uvm_uart_write_some(uint32_t port, const uint8_t *bytes, uint32_t length) {
    if (port > 2 || length > 256) return -1;
    /* No wait for slow hardware: the bounded Rust queue owns unsent bytes. */
    return uart_tx_chars((uart_port_t)port, (const char *)bytes, length);
}
void uvm_uart_close(uint32_t port) {
    if (port > 2) return;
    if (uart_is_driver_installed((uart_port_t)port)) uart_driver_delete((uart_port_t)port);
    for (int i = 0; i < 2; i++) {
        if (uart_pins[port][i] >= 0) gpio_reset_pin((gpio_num_t)uart_pins[port][i]);
        uart_pins[port][i] = -1;
    }
}

static bool color_done(esp_lcd_panel_io_handle_t io, esp_lcd_panel_io_event_data_t *event, void *context) {
    (void)io; (void)event;
    BaseType_t wake = pdFALSE;
    xSemaphoreGiveFromISR((SemaphoreHandle_t)context, &wake);
    return wake == pdTRUE;
}

void uvm_display_close(void) {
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
    transfer_capacity = 0;
    panel_width = panel_height = 0;
}

int32_t uvm_display_open(uint32_t port, uint32_t width, uint32_t height, int32_t sck, int32_t mosi, int32_t miso, int32_t cs, int32_t dc, int32_t reset, uint32_t hz, uint32_t mode) {
    if ((port != 2 && port != 3) || width < 1 || width > 320 || height < 1 || height > 320 || mode > 3 || hz == 0 || hz > 40000000 || !valid_pin(sck) || !valid_pin(mosi) || !valid_pin(dc) || (miso >= 0 && !valid_pin(miso)) || (cs >= 0 && !valid_pin(cs)) || (reset >= 0 && !valid_pin(reset))) return ESP_ERR_INVALID_ARG;
    uvm_display_close();
    int pins[6] = {sck, mosi, miso, cs, dc, reset};
    memcpy(panel_pins, pins, sizeof(pins));
    spi_host_device_t host = port == 2 ? SPI2_HOST : SPI3_HOST;
    transfer_capacity = width * 32 * 2;
    panel_width = width; panel_height = height;
    transfer_pixels = heap_caps_malloc(transfer_capacity, MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL);
    transfer_done = xSemaphoreCreateBinary();
    if (!transfer_pixels || !transfer_done) { uvm_display_close(); return ESP_ERR_NO_MEM; }
    spi_bus_config_t bus = { .mosi_io_num = mosi, .miso_io_num = miso, .sclk_io_num = sck, .quadwp_io_num = -1, .quadhd_io_num = -1, .max_transfer_sz = (int)transfer_capacity };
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
    esp_lcd_panel_dev_config_t device = { .reset_gpio_num = reset, .rgb_ele_order = LCD_RGB_ELEMENT_ORDER_RGB, .bits_per_pixel = 16 };
    if (error == ESP_OK) error = esp_lcd_new_panel_st7789(panel_io, &device, &panel);
    if (error == ESP_OK) error = esp_lcd_panel_reset(panel);
    if (error == ESP_OK) error = esp_lcd_panel_init(panel);
    if (error == ESP_OK) error = esp_lcd_panel_swap_xy(panel, width > height);
    if (error == ESP_OK) error = esp_lcd_panel_disp_on_off(panel, true);
    if (error != ESP_OK) uvm_display_close();
    return error;
}

int32_t uvm_display_flush(int32_t x1, int32_t y1, int32_t x2, int32_t y2, const uint8_t *pixels, uint32_t length) {
    if (!panel || !pixels || x1 < 0 || y1 < 0 || x2 < x1 || y2 < y1 || x2 >= panel_width || y2 >= panel_height || length > transfer_capacity || length != (uint32_t)(x2 - x1 + 1) * (uint32_t)(y2 - y1 + 1) * 2) return ESP_ERR_INVALID_ARG;
    /* ST7789 consumes big-endian RGB565; LVGL renders native-endian pixels. */
    for (uint32_t i = 0; i < length; i += 2) { transfer_pixels[i] = pixels[i + 1]; transfer_pixels[i + 1] = pixels[i]; }
    xSemaphoreTake(transfer_done, 0);
    esp_err_t error = esp_lcd_panel_draw_bitmap(panel, x1, y1, x2 + 1, y2 + 1, transfer_pixels);
    if (error == ESP_OK && xSemaphoreTake(transfer_done, pdMS_TO_TICKS(500)) != pdTRUE) return ESP_ERR_TIMEOUT;
    return error;
}

int32_t uvm_asset_read(uint32_t offset, uint8_t *bytes, uint32_t length) {
    if (!asset_partition) asset_partition = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_ANY, "uvm_assets");
    if (!asset_partition || offset > asset_partition->size || length > asset_partition->size - offset) return ESP_ERR_INVALID_SIZE;
    return esp_partition_read(asset_partition, offset, bytes, length);
}
int32_t uvm_console_read(uint8_t *bytes, uint32_t length) {
    return length <= 256 ? usb_serial_jtag_read_bytes(bytes, length, 0) : -1;
}
void uvm_delay(uint32_t milliseconds) { vTaskDelay(pdMS_TO_TICKS(milliseconds)); }
/* A bare taskYIELD() can immediately reschedule this task ahead of idle work.
 * Blocking for one complete tick allows lower-priority tasks to make progress.
 * This deliberately does not feed the application watchdog. */
void uvm_scheduler_yield(void) { vTaskDelay(1); }
void uvm_reboot(void) { esp_restart(); }

#ifdef UVM_WITH_ARDUINO
extern void uvm_initialize_arduino(void);
#endif
void app_main(void) {
    usb_serial_jtag_driver_config_t console = { .tx_buffer_size = 4096, .rx_buffer_size = 4096 };
    ESP_ERROR_CHECK(usb_serial_jtag_driver_install(&console));
    /* Keep console writes on the installed interrupt-driven driver too;
       mixing raw FIFO writes with its ISR can lose console bytes. */
    usb_serial_jtag_vfs_use_driver();
    usb_serial_jtag_vfs_set_tx_line_endings(ESP_LINE_ENDINGS_CRLF);
#ifdef UVM_WITH_ARDUINO
    uvm_initialize_arduino();
#endif
    puts("SilicTS ESP32-S3 firmware: USB console ready (snapshot, reset, dispose, click ID, touch X Y, reboot)");
    uvm_firmware_main();
    puts("SilicTS firmware initialization failed; reset the board to retry");
    for (;;) uvm_delay(1000);
}

