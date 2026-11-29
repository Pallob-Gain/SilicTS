/* SilicTS bounded native worker allocation. Project license not selected. */
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdatomic.h>

#define UVM_NETWORK_MAX_WORKERS 4
#define UVM_NETWORK_WORKER_STACK_BYTES 6144
typedef struct {
    atomic_uint count;
    bool growth_failed;
} uvm_network_pool;
typedef bool (*uvm_network_spawn_fn)(unsigned index, size_t stack_bytes, void *context);
typedef void (*uvm_network_stop_fn)(unsigned index, void *context);

/* The runtime owner is the only allocator. Native workers may read count. */
static inline bool uvm_network_pool_start(uvm_network_pool *pool, uvm_network_spawn_fn spawn, void *context) {
    if (atomic_load(&pool->count)) return true;
    if (!spawn(0, UVM_NETWORK_WORKER_STACK_BYTES, context)) return false;
    atomic_store(&pool->count, 1);
    return true;
}

/* Grow only when ready work cannot run because every allocated worker is
 * inside native blocking I/O. An allocation failure preserves existing work. */
static inline int uvm_network_pool_grow(uvm_network_pool *pool, unsigned blocked, bool ready,
                                       uvm_network_spawn_fn spawn, void *context) {
    unsigned count = atomic_load(&pool->count);
    if (!ready || !count || blocked < count || count >= UVM_NETWORK_MAX_WORKERS || pool->growth_failed) return 0;
    if (!spawn(count, UVM_NETWORK_WORKER_STACK_BYTES, context)) {
        pool->growth_failed = true;
        return -1;
    }
    atomic_store(&pool->count, count + 1);
    return 1;
}

/* Called only after jobs stop and every worker is idle. Keep the initial
 * worker for the next mount; reclaim all concurrency-only internal stacks. */
static inline void uvm_network_pool_shrink(uvm_network_pool *pool, uvm_network_stop_fn stop, void *context) {
    unsigned count = atomic_load(&pool->count);
    while (count > 1) {
        stop(count - 1, context);
        count--;
        atomic_store(&pool->count, count);
    }
    pool->growth_failed = false;
}
