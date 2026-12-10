/* SilicTS build-selected firmware console. Project license not selected. */
#include "uvm_console.h"
#include <stddef.h>
#include <stdio.h>
#include "sdkconfig.h"
#include "esp_err.h"

/* UVM_CONSOLE_INPUT: test and profiling builds read console commands.
 * Production firmware reads no console input; its console carries output only,
 * and neither the reader nor its input interrupt hook is compiled. */
#ifdef UVM_CONSOLE_INPUT
#include "uvm_owner_events.h"
#include "esp_attr.h"
#endif

#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
#include "freertos/FreeRTOS.h"
#include "driver/usb_serial_jtag.h"
#include "driver/usb_serial_jtag_vfs.h"
#ifdef UVM_CONSOLE_INPUT
#include "driver/usb_serial_jtag_select.h"
#endif
#elif CONFIG_ESP_CONSOLE_UART
#include "driver/uart.h"
#include "driver/uart_vfs.h"
#ifdef UVM_CONSOLE_INPUT
#include "driver/uart_select.h"
#endif
#if CONFIG_ESP_CONSOLE_UART_NUM != 0 || CONFIG_ESP_CONSOLE_UART_BAUDRATE != 115200
#error "SilicTS UART console requires UART0 at 115200 baud"
#endif
#elif !CONFIG_ESP_CONSOLE_NONE
#error "Select the SilicTS UART, USB Serial/JTAG, or none console"
#endif

static bool initialized;

/* Receive ring buffers. Without console input, the drivers' minimums (they
 * must exceed the USB packet and UART FIFO sizes): unread input is dropped. */
#ifdef UVM_CONSOLE_INPUT
#define UVM_CONSOLE_USB_RX 4096
#define UVM_CONSOLE_UART_RX 4096
#else
#define UVM_CONSOLE_USB_RX 128
#define UVM_CONSOLE_UART_RX 256
#endif

#ifdef UVM_CONSOLE_INPUT
/* Set by the console driver's interrupt when input arrives. The owner reads
 * the console only then and is woken for it instead of polling. Nothing may
 * select() or poll() the console's descriptors: IDF's VFS takes over this hook
 * for a select and clears it when the select ends, which would stop console
 * input until reboot. */
static volatile bool input_ready = true;

#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
static void IRAM_ATTR console_input(usj_select_notif_t notification, BaseType_t *woken) {
    if (notification == USJ_SELECT_WRITE_NOTIF) return;
    input_ready = true;
    uvm_owner_notify_from_isr(woken);
}
#elif CONFIG_ESP_CONSOLE_UART
static void IRAM_ATTR console_input(uart_port_t port, uart_select_notif_t notification, BaseType_t *woken) {
    (void)port;
    if (notification == UART_SELECT_WRITE_NOTIF) return;
    input_ready = true;
    uvm_owner_notify_from_isr(woken);
}
#endif
#endif

#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
#define UVM_CONSOLE_USB_BUFFER 4096
/* usb_serial_jtag_write_bytes queues all of a write or none of it, and refuses
   any write larger than the TX ring buffer. Frames are written in chunks of
   half the buffer so the next chunk can queue while the previous one drains. */
#ifndef UVM_CONSOLE_USB_CHUNK
#define UVM_CONSOLE_USB_CHUNK (UVM_CONSOLE_USB_BUFFER / 2)
#endif
_Static_assert(UVM_CONSOLE_USB_CHUNK > 0 && UVM_CONSOLE_USB_CHUNK <= UVM_CONSOLE_USB_BUFFER, "USB console chunk must fit the TX buffer");
#endif

int32_t uvm_console_initialize(void) {
    if (initialized) return ESP_OK;
#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
    usb_serial_jtag_driver_config_t config = { .tx_buffer_size=UVM_CONSOLE_USB_BUFFER, .rx_buffer_size=UVM_CONSOLE_USB_RX };
    esp_err_t error = usb_serial_jtag_driver_install(&config);
    if (error != ESP_OK) return error;
    /* Both C stdio and Rust writes to fd 1 must use the installed ISR driver. */
    usb_serial_jtag_vfs_use_driver();
    usb_serial_jtag_vfs_set_tx_line_endings(ESP_LINE_ENDINGS_CRLF);
#ifdef UVM_CONSOLE_INPUT
    usb_serial_jtag_set_select_notif_callback(console_input);
#endif
#elif CONFIG_ESP_CONSOLE_UART
    const uart_port_t port = CONFIG_ESP_CONSOLE_UART_NUM;
    if (uart_is_driver_installed(port)) return ESP_ERR_INVALID_STATE;
    const uart_config_t config = {
        .baud_rate=CONFIG_ESP_CONSOLE_UART_BAUDRATE,
        .data_bits=UART_DATA_8_BITS,
        .parity=UART_PARITY_DISABLE,
        .stop_bits=UART_STOP_BITS_1,
        .flow_ctrl=UART_HW_FLOWCTRL_DISABLE,
        .source_clk=UART_SCLK_DEFAULT,
    };
    esp_err_t error = uart_param_config(port, &config);
    if (error == ESP_OK) error = uart_set_pin(port, CONFIG_ESP_CONSOLE_UART_TX_GPIO, CONFIG_ESP_CONSOLE_UART_RX_GPIO, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE);
    if (error == ESP_OK) error = uart_driver_install(port, UVM_CONSOLE_UART_RX, 4096, 0, NULL, 0);
    if (error != ESP_OK) return error;
    uart_vfs_dev_use_driver(port);
    uart_vfs_dev_port_set_tx_line_endings(port, ESP_LINE_ENDINGS_CRLF);
#ifdef UVM_CONSOLE_INPUT
    uart_set_select_notif_callback(port, console_input);
#endif
#else
    /* ESP-IDF initializes /dev/console with its null VFS in this build mode.
       Keep valid stdio descriptors so Rust println! succeeds without output. */
#endif
    initialized = true;
    return ESP_OK;
}

#ifdef UVM_CONSOLE_INPUT
int32_t uvm_console_read(uint8_t *bytes, uint32_t length) {
    if (length > 256 || (!bytes && length)) return -1;
    if (!initialized || length == 0 || !input_ready) return 0;
    /* Clear before reading: input arriving meanwhile sets it again. */
    input_ready = false;
#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
    /* One USB read stops at the end of the receive ring buffer, so a short
     * read does not mean it is empty: read on until it is, or the request is
     * full. The UART driver already reads until one of the two. */
    int count = 0;
    while ((uint32_t)count < length) {
        int part = usb_serial_jtag_read_bytes(bytes + count, length - (uint32_t)count, 0);
        if (part <= 0) break;
        count += part;
    }
#elif CONFIG_ESP_CONSOLE_UART
    int count = uart_read_bytes(CONFIG_ESP_CONSOLE_UART_NUM, bytes, length, 0);
#else
    int count = 0;
#endif
    /* A full read may leave more buffered; a short one emptied the driver. */
    if (count < 0 || (uint32_t)count == length) input_ready = true;
    return count;
}
#endif

/* Binary protocol frames bypass the VFS so CRLF conversion cannot alter them.
   Pending stdio text is flushed first to keep console output in order. A USB
   host that stops reading fails the write after one second per chunk instead
   of stalling the execution owner. */
int32_t uvm_console_write(const uint8_t *bytes, uint32_t length) {
    if (!bytes && length) return -1;
    if (!initialized || length == 0) return (int32_t)length;
    fflush(stdout);
#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
    uint32_t written = 0;
    while (written < length) {
        uint32_t chunk = length - written;
        if (chunk > UVM_CONSOLE_USB_CHUNK) chunk = UVM_CONSOLE_USB_CHUNK;
        int count = usb_serial_jtag_write_bytes(bytes + written, chunk, pdMS_TO_TICKS(1000));
        if (count <= 0) return -1;
        written += (uint32_t)count;
    }
    return (int32_t)written;
#elif CONFIG_ESP_CONSOLE_UART
    return uart_write_bytes(CONFIG_ESP_CONSOLE_UART_NUM, bytes, length);
#else
    return (int32_t)length;
#endif
}

const char *uvm_console_name(void) {
#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
    return "USB";
#elif CONFIG_ESP_CONSOLE_UART
    return "UART0";
#else
    return NULL;
#endif
}

bool uvm_console_uart_reserved(uint32_t port) {
#if CONFIG_ESP_CONSOLE_UART
    return port == CONFIG_ESP_CONSOLE_UART_NUM;
#else
    (void)port;
    return false;
#endif
}
