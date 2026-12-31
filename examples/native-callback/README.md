# Calling TypeScript from C++

Run this example from the repository root with the [host toolchain](../../docs/aot-guide.md#requirements) and Clang 20 installed. No sensor or display is required.

```sh
npm run sim:native-callback
```

The headless simulator builds the C++ library and prints a snapshot. Its `logs` array contains these two messages in order.

```text
Result: 16
Sample total: 5
```

## Follow the calls

Open [main.ts](src/main.ts) alongside [library.cpp](library.cpp).

The [header](library.h) uses ordinary C++ function pointers. Only `<stdint.h>` is needed.

```cpp
int32_t twice(int32_t input, int32_t (*transform)(int32_t));
void visitSamples(void (*visit)(int32_t));
```

1. `twice(10, value => value + 3)` has no captures. C++ calls `transform(10)`, then `transform(13)`, and returns `16`. For this example the fixed firmware compiler can pass a native arithmetic function directly.
2. `visitSamples` calls `visit(-7)` and `visit(12)`. The TypeScript function adds both readings to `total` in `sumSamples()`. The generated binding supplies the captured local internally. When C++ returns, `total` is `5`.

Both callbacks run synchronously on the caller's thread. Never save a callback, invoke it from a worker or interrupt, or register another native callback from inside it.

## Generate the binding

The simulation and build commands run `npm run bind:native-callback` automatically. Run it separately after a fresh checkout if the editor cannot resolve `@silicts-libs/native-callback` or before a project-wide type check. It runs the following command.

```sh
node tools/silicts.mjs bind examples/native-callback/library.h --name native-callback --source examples/native-callback/library.cpp --target esp32s3 --target host --sync-callback twice --sync-callback visitSamples --platform-needs none
```

Each `--sync-callback` names a C++ function that accepts a callback. The library only performs arithmetic and passes samples, so it declares no platform dependencies. See the [callback contract](../../docs/native-libraries-guide.md#synchronous-callbacks) for supported signatures and error handling.

## Run on the ESP32-S3

With the [firmware toolchain](../../docs/firmware-guide.md) ready, build the ES3C28P image with its native USB console.

```sh
npm run build:native-callback
```

This writes `out/native-callback.uvm` and `out/native-callback-device/`. To flash the board on COM46, close the serial monitor and run the separate upload command.

```sh
npm run upload:native-callback
```

For another port, use `npm run upload:binary -- --directory out/native-callback-device --port COM8` with your port name. Reopen the USB serial monitor to see the same two messages.
