/* SilicTS execution-owner sleep and interrupt wakeups. Project license not selected.
 * uvm_owner.h stays unchanged: native drivers include it and their identity
 * hashes cover it. Firmware's owner loop sleeps with uvm_owner_sleep. */
#pragma once
#include <stdint.h>
#include "freertos/FreeRTOS.h"
#include "uvm_owner.h"
#ifdef __cplusplus
extern "C" {
#endif
/* uvm_owner_notify for an ISR, or an IDF driver hook running in one; yield
 * if *woken. Safe before uvm_owner_initialize. */
void uvm_owner_notify_from_isr(BaseType_t *woken);
/* Sleep until notified or for at most `microseconds`, ending on time to the
 * microsecond; 0 only consumes a pending notification. Either way, an owner
 * that has not slept across a scheduler tick for UVM_OWNER_REST_TICKS first
 * gives lower-priority tasks, IDLE and its watchdog reset one tick and
 * returns, so a stream of ready work or notifications cannot starve them. */
void uvm_owner_sleep(uint32_t microseconds);
/* Owner task only. Account for both timer sleeps and explicit yields. */
int32_t uvm_owner_checkpoint_due(void);
void uvm_owner_record_rest(void);
#ifdef UVM_ASYNC_IDLE_ACK
/* Returns nonzero after an idle pass or a one-tick timeout. */
int32_t uvm_owner_idle_ack(void);
#endif
#ifdef __cplusplus
}
#endif
