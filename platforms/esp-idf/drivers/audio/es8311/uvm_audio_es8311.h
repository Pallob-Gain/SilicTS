/* ESP-IDF factory for the ES8311 codec. MIT licensed. */
#pragma once
#include "uvm_audio_driver.h"

#ifdef __cplusplus
extern "C" {
#endif
const uvm_audio_driver *uvm_audio_es8311_driver(void);
#ifdef __cplusplus
}
#endif
