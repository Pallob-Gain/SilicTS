# UVM29 package and protocol

UVM29 uses four-byte magic `UVMT` with numeric version 29. It extends the
[UVM19](package-v19.md) native-control descriptor table with one additional
widget kind and is otherwise identical to [UVM28](package-v28.md). Older
packages remain valid and unchanged; packages without a Canvas control keep
their existing versions.

## Canvas control (widget kind 16)

`Canvas` is a native bounded drawing surface and container. Its descriptor
configuration is `{ "capacity": N }` with integer `N` in 1..64. The renderer
executes the retained command list natively during the object's main draw
phase, before drawing any children, so a child (for example a centred `Image`)
composes on top of the drawing.

Like `Chart`, the control's reactive value uses property binding id 7 with the
UVM19 nested-array purity rules: binding literals may only construct fresh
bounded arrays from pure scalar expressions. A value contains 1..`capacity`
rows; every row is exactly eight finite numbers:

```text
[op, a, b, c, d, e, color, width]
```

| `op` | Command | Arguments |
| --- | --- | --- |
| 0 | Skip | all ignored |
| 1 | Line | from (`a`,`b`) to (`c`,`d`); `width` ≥ 1, rounded caps |
| 2 | Filled rectangle | at (`a`,`b`), size `c`×`d` (positive), corner radius `e` |
| 3 | Arc | centred (`a`,`b`), radius `c` > 0, angles `d`..`e` degrees, stroke `width` |

Coordinates are logical pixels relative to the Canvas origin and must stay
within −4096..4096. `color` is an integer `0xRRGGBB` (0..16777215) and `width`
an integer 0..256. The runtime rejects rows violating any bound; the renderer
additionally revalidates shape at its own boundary. Stored command values share
the existing 128 KiB native widget value quota (each row costs 64 bytes).

## Compatibility

The compiler selects version 29 only when a package contains a Canvas widget.
The verifier rejects kind 16 below version 29 and continues to reject unknown
kinds and malformed descriptors. All other sections — hardware, board policy,
fonts, audio, execution metadata — retain their UVM26..UVM28 contracts.
