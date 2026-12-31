# Exact-width C++ calls on ESP32-S3

This example sends exact integers and f32 values to C++ through native-library
ABI2. Numeric types are global; values are not converted through `number`.

From the repository root:

```powershell
node tools/silicts.mjs bind examples/native-numbers/library.h --name native-numbers --source examples/native-numbers/library.cpp --target esp32s3
node tools/silicts.mjs build examples/native-numbers/src/main.ts --target hosyond-esp32s3-2.8cap -o out/native-numbers.uvm
node tools/silicts.mjs firmware out/native-numbers.uvm -o out/native-numbers-device --console usb
npm run upload:binary -- --directory out/native-numbers-device --port COM46
```

Binding generates the editor declarations and native wrappers under `.uvm`.
Run it before type-checking this optional example on a fresh checkout.

Expected serial output includes exact sum `9007199254740995`, unsigned wrap `0`,
signed minimum `-9223372036854775808`, f32 rounded value `16777216`, and negative
zero's raw f32 bits `2147483648`.

The simulator cannot execute arbitrary C++ library functions. Host LLVM tests
exercise actual C++ wrappers; physical firmware validation is separate. See
[native-library ABI2](../../docs/spec/native-library-abi-v2.md).
