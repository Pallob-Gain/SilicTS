# Calling TypeScript from C++

Run this example from the repository root with the [host toolchain](../../docs/aot-guide.md#requirements) and Clang 20 installed. No sensor or display is required.

```sh
npm run sim:native-callback
```

The headless simulator builds the C++ library and prints a snapshot. Its `logs` array contains these four messages in order.

```text
Transform input: 10
Transform input: 13
Result: 16
Sample total: 5
```

## Follow the calls

Open [main.ts](main.ts) alongside [library.cpp](library.cpp).

1. TypeScript calls `twice(10, transform)`. The callback captures `step` from `demo(3)`. C++ calls it with `10`, gets `13`, then calls it with `13` and returns `16`.
2. TypeScript calls `visitSamples` with a callback that returns `void`. C++ supplies two signed readings, `-7` and `12`. The callback updates the local `total`, so TypeScript can read `5` as soon as the call returns.

The [header](library.h) ends each C++ signature with a function pointer and a `void* context`. The binding exposes that pair as one TypeScript function. Pass the context back unchanged. Both callbacks run synchronously on the caller's thread. Never save either pointer for later use or call back from a worker or interrupt.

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

For another port, use `npm run upload:binary -- --directory out/native-callback-device --port COM8` with your port name. Reopen the USB serial monitor to see the same four messages.
