# Blink without a display

[The program](src/main.ts) toggles the board's `STATUS_LED` every 500 ms. The example uses GPIO7 on the S3 reference wiring and GPIO13 on Teensy 4.1.

From the repository root, compile the same TypeScript file for two different chips.

```powershell
node tools/silicts.mjs build examples/core-blink/src/main.ts --target uvm-esp32c3-reference -o out/c3.uvm
node tools/silicts.mjs build examples/core-blink/src/main.ts --target teensy41 -o out/t41.uvm
```

Use a board definition that matches the hardware. A board with an addressable RGB LED needs a different driver. For a single external LED, use a current-limiting resistor and choose a free output using the [Blink template](../../docs/chip-cores.md#start-without-a-display).
