/* SilicTS execution-owner wakeups. Project license not selected. */
#pragma once
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
/* Initialize before starting any native worker. The static signal outlives all
 * application resets and worker shutdowns. Notify from tasks, never from ISRs. */
void uvm_owner_initialize(void);
void uvm_owner_notify(void);
/* Block until the next scheduler tick for lower-priority/idle tasks, then wait
 * interruptibly for the remainder of the bounded host service interval. */
void uvm_owner_wait(uint32_t milliseconds);
#ifdef __cplusplus
}
#endif
