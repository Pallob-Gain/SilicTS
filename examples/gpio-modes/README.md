# Runtime GPIO modes

This display-free example reserves GPIO4 once, then changes its mode every two seconds. The same handle supports `read()`, `write()`, `setMode()` and `getMode()`. Namespace helpers such as `gpio.setMode(pin, 'input-pullup')` are also available.

```powershell
npm.cmd run sim:gpio-modes
# Build ESP32-S3 firmware without uploading:
npm.cmd run build:gpio-modes
```

The simulator's GPIO panel updates the mode, direction and pull. The pin square is clickable while configured as an input and read-only while configured as an output. The Console reports each mode change. Reset restarts the program, including its initial output write.

For physical testing, use a free GPIO4 on the custom reference wiring. Do not connect it to another driven output while running this example. `output-open-drain` with a HIGH latch releases the line; an external pull-up is needed for a physical HIGH level. The simulator shows the requested digital level and does not model floating voltages or open-drain electrical wiring.

Output latch state is preserved across mode changes. The example first writes HIGH, switches through input modes, then returns to the same HIGH output latch. An originally input pin starts with a LOW output latch, even when its input pull-up reads HIGH.

Changing a mode removes that pin's interrupt and queued observations; selecting the current mode again is a no-op. Returning to input does not reattach an interrupt. Application reset restores the compiled declarations before rerunning startup. See the [GPIO guide](../../docs/gpios-guide.md#changing-a-pins-mode) for the full contract.
