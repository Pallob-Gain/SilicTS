# Real threads on ESP32-S3

This example runs real FreeRTOS tasks through `@silicts/thread`. The main
application and each worker retain independent async schedulers. No display,
Wi-Fi or filesystem is required.

`src/main.ts` demonstrates:

- A producer and consumer on cores 0 and 1 using a bounded queue.
- `Shared<T>.value`, `read()` and atomic `update()`, plus a mutex transaction.
- `Notify` as a retained wake-up and `Signal<T>` as a latest-value mailbox.
- Promise-returning `join()` and a worker with its own timer and `await`.
- Cooperative cancellation with `requestStop()` and `Thread.shouldStop()`.
- Separate `Thread.yield()` and `scheduler.yield()` behavior.

At most two workers coexist in this example. Worker stacks use internal RAM;
the builder calculates their sizes without a user-supplied stack setting.

## Build and upload

Set up the [ESP32 toolchain](../../readme.md) first, then run from the repository
root:

```sh
npm run build:thread
```

This selects `hosyond-esp32s3-2.8cap`, writes the intermediate package to
`out/thread.uvm`, and creates firmware in `out/thread-device` with USB console
output. Inspect `out/thread-device/thread-stacks.json` for stack calculations.
The build does not flash the board.

```sh
npm run upload:binary -- --directory out/thread-device --port COM46
```

Use the port shown for your board. The `upload:thread` convenience script uses
COM46. Open its USB serial console after upload to see the example output.

Expected result lines include `Producer count: 20`, `Consumer sum: 210`,
`Latest signal: 20`, `Protected value: 20`, `Worker-local async completed` and
`Real-thread example completed`.

If older firmware reports `pthread: Failed to create task` / `Not enough space`,
rebuild with the current builder before uploading. Thread-enabled firmware uses
PSRAM for ordinary allocations and a 128 KiB internal reserve, while task stacks
remain internal. The builder also rebuilds Rust's standard library with
PSRAM-safe atomics; changing the heap settings alone is insufficient.

For allocation diagnostics, build with:

```sh
node tools/silicts.mjs firmware out/thread.uvm -o out/thread-device --console usb --core-debug-level debug
```

The console reports the calculated stack size, largest free internal block, and
minimum unused stack at worker exit. A stack needs one contiguous block; total
free RAM alone does not establish whether another worker can start.

## Desktop checks

```sh
npm run sim:thread
npm run test:thread
```

The desktop version uses real OS threads. Explicit core affinity requires those
cores to be available to the process. Tests cover interpreter/native execution,
worker-local async, cancellation, synchronization, copied buffers and reset.

Read the [thread guide](../../docs/thread-guide.md) before adapting this example:
ordinary mutable objects and hardware handles cannot be shared with workers,
blocking waits suspend the calling thread, and `Shared.value++` is not atomic.
