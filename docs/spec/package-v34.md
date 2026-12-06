# SilicTS package v34

UVM34 uses magic `UVMY` and numeric format/minimum reader version 34. It retains
v33 sections and adds internal constants, function metadata and operations for
packed scalar records, iterator protocols, synchronous generators, packed-array
callbacks and RegExp string methods. Older packages retain their previous formats.

## Constants

Tag 8 is an immutable record layout: one `u8` field count (1–64), followed by a
`u8` numeric kind, `u16` UTF-8 key byte length, and key bytes for each field.
Kinds 1–10 are native numeric kinds; 11 is ordinary binary64 `number`; 12 is
Boolean. Keys are nonempty, unique and total at most 4096 UTF-8 bytes per layout.
The loader derives natural field alignment and offsets; serialized offsets are
never trusted. Storage is rounded to eight bytes and bounded to 512 bytes.
All layouts together have a portable 64 KiB metadata budget, charging
`32 + 40 * field_count + key_bytes` per layout. Metadata is static and is not
recharged for each temporary register holding the internal layout constant.

Tag 9 is a well-known Symbol followed by `u8` 1 (`Symbol.iterator`) or 2
(`Symbol.asyncIterator`). These are distinct property keys, not hidden strings.
Arbitrary `Symbol()` and the global Symbol registry remain unsupported.

## Functions and generator operations

The existing function flags byte is 0 for ordinary, 1 for async, or 2 for a
synchronous generator. Async generators remain unsupported. New opcodes:

| Opcode | Operation | Operands |
| --- | --- | --- |
| 61 | Generator call | result register, function ID, argument window |
| 62 | Generator start | all zero; separates eager parameters from deferred body |
| 63 | Yield | resume-value register, yielded-value register, resume-kind register in low 16 bits; bit 16 forwards a delegated iterator-result object |
| 64 | Generator resume | result register, mode 0/1/2 (`next`/`return`/`throw`), two-argument window |

For opcode 63, operand c bits 0-15 identify the resume-kind register, bit 16
selects raw delegated-result forwarding, and bits 17-31 must be zero. The two
resume destination registers must be valid and distinct. With bit 16 clear,
resumption returns a fresh { value, done: false } result. With bit 16 set, it
returns the supplied iterator-result object itself, preserving identity and
accessor behavior. Opcode 64 takes [generator, suppliedValue]; its mode is
0 for next, 1 for return, and 2 for throw.

Generator state is owner-local and bounded. Registers are moved at suspension;
frames participate in memory quotas, cycle collection, cancellation and reset.
LLVM resumes compiled native blocks directly. Native ABI v8 adds yield status 5,
separate from async suspension status 3 and specialization-declined status 4.
No new OS thread is created by either kind of suspension.

## Value and buffer operations

Value selectors 200–207 implement RegExp match, search, string replacement,
split and bounded callback-replacement plans. Selector 208 creates a record from
an internal layout hint. Every field store validates its actual runtime kind;
structural or incompatible changes fall back in place while preserving aliases.
Selectors 220–224 provide iterator object/callable guards, property-key normalization, catchable protocol
TypeErrors and enumerable own Symbol keys.

Buffer selector 34 allocates an independent result with the receiver's native
kind and requested length. Selector 35 validates a callback. The compiler lowers
`map`, `filter` and `reduce` to regular bounded loops; callbacks run on the owner.
All new selectors require v34 and validate argument windows in both loaders.

## Firmware selection

`packed-records`, `iterator-protocols`, `generators`, and `regexp-strings` are
selected only by verified program metadata and used operations. Generators
require iterator protocols; RegExp string methods require the RegExp matcher.
The simulator includes their implementations without changing MCU selection.

See [packed memory](../packed-memory-guide.md), [object layouts](../object-layout-guide.md)
and [RegExp](../regexp-guide.md) for source APIs and limits.
