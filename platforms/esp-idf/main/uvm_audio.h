/* SilicTS owned asynchronous audio transport. Project license not selected. */
#pragma once
#include "uvm_native_transport.h"
/* operation is an AUDIO_OPERATIONS code (index + 1), never a name. */
int uvm_audio_submit(uint64_t token, uint32_t operation, const uvm_native_argument *arguments, uint32_t count);
void uvm_audio_cancel(uint64_t token);
void uvm_audio_acknowledge(uint64_t token);
/* Zero means none; otherwise one plus the required byte capacity. */
uint32_t uvm_audio_completion_size(void);
int uvm_audio_next(uint64_t *token, int *kind, double *number, uint8_t *bytes, uint32_t capacity, uint32_t *length);
int uvm_audio_ready(void);
/* Must finish before uvm_buses_close; a failure retains owned hardware. */
int uvm_audio_shutdown(void);

int uvm_audio_prepare(void);
