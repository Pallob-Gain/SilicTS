# UVM25 packed numeric memory

UVM25 uses magic `UVMP` and numeric version 25. It preserves the UVM24 structure,
primitive constants and typed arithmetic. Programs without the new operations
keep their previous minimum package version.

Opcode 54 retains its buffer instruction layout: `a` is destination register,
`b` operation selector, and `c` packs argument count in the upper 16 bits and
argument-base register in the lower 16 bits. It gains:

| Selector | Arguments | Result |
| --- | --- | --- |
| 31 | primitive kind, source, byte offset, element count | packed view |
| 32 | binary view, primitive kind, byte offset, little endian | exact primitive |
| 33 | binary view, primitive kind, byte offset, value, little endian | Buffer: next byte offset; DataView: undefined |

Primitive kind uses UVM24 values 1–10. Constructor source may be a length,
supported numeric array/view or shared ArrayBuffer. Omitted bounds are encoded
with the existing undefined sentinel. Alignment, length, allocation quota,
source kind and checked element conversion are validated by the runtime.

New internal view kinds 11–20 represent primitive kinds 1–10. Existing indexing,
view properties, slicing/copying and supported edits preserve primitive kind and
bits when operating on such a view. These runtime view tags are not serialized
application pointers or a public Rust memory layout. Legacy constructor selector
2 cannot create them. Standard typed-array operations retain their previous
semantics.

Selectors 31–33 require package version 25 and their exact arities. Older versions
reject them. Thread transfers preserve element kind, byte payload and element
count while creating independent bounded backing storage on the receiver.

The existing opaque buffer operation bridge executes these instructions for both
the interpreter and LLVM. This addition does not authorize unchecked raw pointer
access or imply that all packed-array loops have been vectorized.
