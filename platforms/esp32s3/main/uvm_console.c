/* SilicTS build-selected firmware console. Project license not selected. */
#include "uvm_console.h"
#include <stddef.h>
#include "sdkconfig.h"
#include "esp_err.h"

#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
#include "driver/usb_serial_jtag.h"
#include "driver/usb_serial_jtag_vfs.h"
#elif CONFIG_ESP_CONSOLE_UART
#include "driver/uart.h"
#include "driver/uart_vfs.h"
#if CONFIG_ESP_CONSOLE_UART_NUM != 0 || CONFIG_ESP_CONSOLE_UART_BAUDRATE != 115200
#error "SilicTS UART console requires UART0 at 115200 baud"
#endif
#elif !CONFIG_ESP_CONSOLE_NONE
#error "Select the SilicTS UART, USB Serial/JTAG, or none console"
#endif

static bool initialized;

int32_t uvm_console_initialize(void) {
    if (initialized) return ESP_OK;
#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
    usb_serial_jtag_driver_config_t config = { .tx_buffer_size=4096, .rx_buffer_size=4096 };
    esp_err_t error = usb_serial_jtag_driver_install(&config);
    if (error != ESP_OK) return error;
    /* Both C stdio and Rust writes to fd 1 must use the installed ISR driver. */
    usb_serial_jtag_vfs_use_driver();
    usb_serial_jtag_vfs_set_tx_line_endings(ESP_LINE_ENDINGS_CRLF);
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
    if (error == ESP_OK) error = uart_driver_install(port, 4096, 4096, 0, NULL, 0);
    if (error != ESP_OK) return error;
    uart_vfs_dev_use_driver(port);
    uart_vfs_dev_port_set_tx_line_endings(port, ESP_LINE_ENDINGS_CRLF);
#else
    /* ESP-IDF initializes /dev/console with its null VFS in this build mode.
       Keep valid stdio descriptors so Rust println! succeeds without output. */
#endif
    initialized = true;
    return ESP_OK;
}

int32_t uvm_console_read(uint8_t *bytes, uint32_t length) {
    if (length > 256 || (!bytes && length)) return -1;
    if (!initialized || length == 0) return 0;
#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG
    return usb_serial_jtag_read_bytes(bytes, length, 0);
#elif CONFIG_ESP_CONSOLE_UART
    return uart_read_bytes(CONFIG_ESP_CONSOLE_UART_NUM, bytes, length, 0);
#else
    return 0;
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
