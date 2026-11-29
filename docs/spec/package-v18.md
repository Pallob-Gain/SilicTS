# UVM18 sliders and display brightness

UVM18 uses magic `UVMI`, numeric version 18, and minimum reader 18. Its byte
layout is identical to UVM17. It extends the accepted widget kinds, event
signatures, and native import catalog; no new opcode or metadata section is added.
Packages using Slider or display brightness require this version. Other GUI
packages continue to use UVM17; UVM1–17 retain their previous interpretation.

## Slider contract

- Widget kind `5` is a horizontal `Slider`, with no text or children.
- Exactly one existing Value property binding and one existing Progress
  descriptor are required. Its descriptor variant must be `0` (bar).
- The value binding must return a finite number in the inclusive range 0..100.
  It is subject to the existing pure-binding rules and shared binding budget.
- Optional `onChange` uses the existing widget event table. Its function has
  exactly one numeric argument, registered in the callable table with arity 1.
  Captures, receiver, and rest metadata are forbidden for this entry; lexical
  state and ordinary helper calls retain their existing semantics.
- Button events remain zero-argument callbacks. A click command cannot invoke
  a Slider's numeric callback.

Slider styles are `width`, `height`, `color`, and `backgroundColor`. Defaults are
160×24 logical pixels; explicit dimensions are integers from 1 through 1024.
Snapshot widgets use `kind: "Slider"`, `value`, and `variant: "bar"`.

`change ID VALUE` delivers a numeric Slider event. Wrong widget kinds, missing
handlers, hidden ancestors, invalid numbers/ranges, and disposed/faulted mounts
reject input. Accepted callbacks use the shared interpreter/LLVM execution and
reactive flush boundary. Updating the slider is controlled by its value binding:
the handler must update state to retain the new value.

Renderer tap/drag input emits rounded integer percentages. Pointer capture is
retained through reactive updates and cleared when a control disappears or a
mount is replaced. A button activates once per press; motion does not repeat it.
FT6336G remains single-contact; pointer movement supports sliders without adding
application gesture or multi-touch APIs.

## Display brightness

The trusted native import `uvm.display.brightness.set`, version 1, accepts one
number and returns void. `@silicts/display` exports `setBrightness(percent)`.
The percent must be finite and between 0 and 100, and a display must be mounted.
This is an effectful operation and cannot run in a reactive binding.

The `displayBrightness` snapshot field reports the current percentage for a
mounted display. Mount/reset starts at 100. Simulator presentation dims only
the application viewport; host controls and console remain usable. Physical
backends implement the platform brightness operation or report it unsupported.

Hosyond controls its display-owned active-high GPIO45. Intermediate brightness
allocates a free LEDC channel/timer pair lazily, without replacing application
PWM configuration. Zero and 100 select fully off/on. Exhausted PWM resources
fail explicitly; teardown releases only display-owned resources. A runtime
failure follows normal panic cleanup. Backlight brightness does not rotate
input or alter touch-controller power.
