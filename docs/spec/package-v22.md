# UVM22: quadrature encoder resources

UVM22 uses magic `UVMM` with numeric version and minimum runtime version 22. It extends [UVM21](package-v21.md) without new instructions or value kinds. Encoder resources or encoder-generation native imports select UVM22; unused SDK imports do not upgrade the package.

## Resource encoding

For version 22, append one little-endian `u16` **phase-B pin** immediately after the attenuation byte of every record in the [UVM12 peripheral table](package-v12.md). `65535` means absent. All other resource fields and section ordering remain unchanged. Versions 12..21 retain their original record layout and decode with no second pin.

| Kind | Name | Existing field interpretation | Second pin |
| --- | --- | --- | --- |
| 0..4 | ADC, LEDC, PCNT, MCPWM, RMT | Unchanged | Must be absent |
| 5 | `encoder` | `pin` is A, `channel` is PCNT unit, `resolution=4`, `filterNs=0..10000`; frequency, duty and attenuation are zero | B, required |
| 6 | `encoder-generator` | `pin` is A, `channel` is first of two consecutive RMT slots, `frequency` is complete cycles/second; resolution, duty, filter and attenuation are zero | B, required |

Both pins are validated and exclusively claimed before startup. PCNT kinds 2 and 5 share four unit slots. RMT kinds 4 and 6 share four transmitter slots; kind 6 reserves `channel` and `channel+1`. At most one generator is allowed, matching the shared synchronization manager. Generator frequency is an integer from 10..25000 that divides 250000 exactly. Old versions cannot contain either new kind or the new imports.

## Native operations

All use binding version 1 and the existing opaque peripheral handle.

| Import | Arguments after handle | Result |
| --- | --- | --- |
| `uvm.pcnt.read` | None | Signed number for kind 5; existing kind 2 behavior unchanged |
| `uvm.pcnt.clear` | None | void |
| `uvm.encoder.generate` | Integer cycles 1..1023, direction +1 or -1 | void; finite synchronous burst |
| `uvm.encoder.start` | Direction +1 or -1 | void; continuous hardware output |
| `uvm.encoder.stop` | None | void |

The new imports require version 22. Resource type and mount identity are checked at runtime. Finite generation lasts at most one second. An active continuous generator must be stopped before reuse. Hardware operations remain prohibited in reactive bindings, including indirect helper calls. Native validation failures retain the existing fatal trap policy.

## Simulation and ownership

The `encoder PIN_A DELTA` command injects signed x4 edges; existing `wire` commands connect both phase outputs to decoder inputs. Reset/disposal remove simulated wires and active generation. Continuous simulation advances on the runtime owner using monotonic elapsed time. No ISR or background worker executes application callbacks.

Native firmware uses PCNT cross-channel level/edge actions and paired synchronized RMT loops. Resource cleanup covers both channels, synchronization manager, encoders and retained waveform buffers. See the [encoder guide](../encoder-guide.md) for position bounds and generation limits.
