/* SilicTS firmware DFU runtime interface. Project license not selected.
 * Host DETACH switches to the ESP32-S3 ROM downloader; no OTA writes, efuse
 * changes, VM callbacks, or JS execution happen in the USB task.
 */
#include "uvm_usb_dfu.h"
#include "sdkconfig.h"
#include "esp_err.h"
#if CONFIG_SILICTS_USB_DFU_ON_BOOT
#if CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG || CONFIG_ESP_CONSOLE_USB_CDC || defined(UVM_WITH_ARDUINO)
#error "DFU runtime requires UART/none console and a single owner of the USB stack"
#endif
#include <stdbool.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include "esp_attr.h"
#include "esp_mac.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_private/usb_phy.h"
#include "esp32s3/rom/usb/chip_usb_dw_wrapper.h"
#include "esp32s3/rom/usb/usb_persist.h"
#include "soc/rtc_cntl_reg.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "tusb.h"
#if !configSUPPORT_STATIC_ALLOCATION
#error "SilicTS DFU requires TinyUSB's bounded static RTOS queues"
#endif

static usb_phy_handle_t phy;
static TaskHandle_t task;
static bool initialized;
static atomic_bool reboot_requested;
static int64_t reboot_at;
static char serial[13];

static const tusb_desc_device_t device = {
    .bLength = sizeof(tusb_desc_device_t), .bDescriptorType = TUSB_DESC_DEVICE,
    .bcdUSB = 0x0200, .bDeviceClass = 0, .bDeviceSubClass = 0, .bDeviceProtocol = 0,
    .bMaxPacketSize0 = 64, .idVendor = 0x303A, .idProduct = 0x0002,
    .bcdDevice = 0x0100, .iManufacturer = 1, .iProduct = 2, .iSerialNumber = 3,
    .bNumConfigurations = 1,
};
static const uint8_t configuration[] = {
    TUD_CONFIG_DESCRIPTOR(1, 1, 0, TUD_CONFIG_DESC_LEN + TUD_DFU_RT_DESC_LEN, 0, 100),
    TUD_DFU_RT_DESCRIPTOR(0, 4, DFU_ATTR_WILL_DETACH | DFU_ATTR_CAN_DOWNLOAD, 1000, 64),
};
const uint8_t *tud_descriptor_device_cb(void) { return (const uint8_t *)&device; }
const uint8_t *tud_descriptor_configuration_cb(uint8_t index) { return index == 0 ? configuration : NULL; }
const uint16_t *tud_descriptor_string_cb(uint8_t index, uint16_t language) {
    (void)language;
    static uint16_t output[32];
    static const char *const strings[] = { NULL, "SilicTS", "SilicTS DFU Runtime", serial, "ROM DFU upgrade" };
    size_t length;
    if (index == 0) { output[1] = 0x0409; length = 1; }
    else {
        if (index >= sizeof(strings) / sizeof(strings[0])) return NULL;
        length = strlen(strings[index]);
        if (length > 31) length = 31;
        for (size_t i = 0; i < length; ++i) output[i + 1] = (uint8_t)strings[index][i];
    }
    output[0] = (TUSB_DESC_STRING << 8) | (2 * length + 2);
    return output;
}
static void IRAM_ATTR before_restart(void) {
    if (atomic_load_explicit(&reboot_requested, memory_order_acquire)) {
        chip_usb_set_persist_flags(USBDC_BOOT_DFU);
        REG_WRITE(RTC_CNTL_OPTION1_REG, RTC_CNTL_FORCE_DOWNLOAD_BOOT);
    }
}
void tud_dfu_runtime_reboot_to_dfu_cb(void) {
    /* TinyUSB calls this after queuing control status, before its ACK.
       Continue processing USB for 100 ms rather than restarting in callback. */
    if (!atomic_load_explicit(&reboot_requested, memory_order_relaxed)) {
        reboot_at = esp_timer_get_time() + 100000;
        atomic_store_explicit(&reboot_requested, true, memory_order_release);
    }
}
static void usb_task(void *unused) {
    (void)unused;
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
    for (;;) {
        tud_task_ext(10, false);
        if (atomic_load_explicit(&reboot_requested, memory_order_acquire) && esp_timer_get_time() >= reboot_at) esp_restart();
    }
}
int32_t uvm_usb_dfu_initialize(void) {
    if (initialized) return ESP_OK;
    uint8_t mac[6];
    esp_err_t error = esp_efuse_mac_get_default(mac);
    if (error != ESP_OK) return error;
    snprintf(serial, sizeof(serial), "%02X%02X%02X%02X%02X%02X", mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
    error = esp_register_shutdown_handler(before_restart);
    if (error != ESP_OK) return error;
    if (xTaskCreate(usb_task, "silicts-usb", 4096, NULL, 5, &task) != pdPASS) {
        esp_unregister_shutdown_handler(before_restart);
        return ESP_ERR_NO_MEM;
    }
    const usb_phy_config_t config = {
        .controller = USB_PHY_CTRL_OTG, .target = USB_PHY_TARGET_INT,
        .otg_mode = USB_OTG_MODE_DEVICE, .otg_speed = USB_PHY_SPEED_FULL,
    };
    error = usb_new_phy(&config, &phy);
    if (error == ESP_OK && !tud_init(0)) error = ESP_FAIL;
    if (error != ESP_OK) {
        if (tud_inited()) tud_deinit(0);
        if (phy) { usb_del_phy(phy); phy = NULL; }
        vTaskDelete(task); task = NULL;
        esp_unregister_shutdown_handler(before_restart);
        return error;
    }
    initialized = true;
    xTaskNotifyGive(task);
    return ESP_OK;
}
#else
int32_t uvm_usb_dfu_initialize(void) { return ESP_OK; }
#endif
