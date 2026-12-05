# Networking capabilities and raw resources: package v15

Status: experimental implemented contract. UVM15 extends [UVM14](package-v14.md). Older package encodings remain accepted. SSR itself uses ordinary functions, closures, objects and async instructions; it does not introduce a virtual DOM or HTML bytecode instruction.

## Header and payload

The 16-byte header contains magic **`UVMF`**, numeric format and package ABI version **15**, payload byte length and CRC-32. All integer fields use little endian. The payload retains the UVM14 layout and appends this table after the UVM13 receiver/rest function metadata:

| Field | Encoding |
| --- | --- |
| Resource count | `u16`, at most 128 |
| Resource route | `string` (`u32` UTF-8 byte count, then bytes) |
| MIME type | `string` |
| Original byte length | `u32` |
| Original content checksum | `u32` CRC-32 |
| Storage kind | `u8`: 0 embedded, 1 external |
| Embedded body, kind 0 | Exactly `byte length` unmodified bytes |
| External path, kind 1 | `string`, exactly `assets/<64 lowercase hex digits>.bin` |

Repeat the fields after resource count for each resource. An empty table is required in a UVM15 package that uses networking but contains no public resources. Resource IDs are zero-based table indices. They are not image asset IDs; image assets and their existing `.rgba8` representation are unchanged.

Routes start with `/`, contain 2–256 ASCII bytes, and consist of nonempty path segments using letters, digits, underscore, hyphen and dot. Segments cannot start with dot. Duplicate routes, traversal, percent escapes, queries, empty segments, backslashes and trailing slashes are rejected. MIME strings are 1–128 printable ASCII bytes. Each resource is at most 4 MiB; embedded raw resources total at most 4 MiB and all raw resources total at most 64 MiB. Existing 8 MiB package and image-specific limits still apply.

`build --public-dir DIR` collects ordinary files recursively and assigns routes relative to DIR. Symlinks and unsupported filenames are rejected. `--assets embedded|external` selects storage for both compiled images and raw resources. Raw PNG, CSS and other public files retain their original bytes; they do not pass through the display-image decoder. External filenames are SHA-256 content addresses. Runtime integrity uses the separately stored CRC-32; this is corruption detection, not authentication.

## Bounded access and platform storage

File/flash package loading indexes embedded byte offsets and checks package/resource CRCs with bounded scratch space. It does not retain complete embedded resource bodies in RAM. The compatibility `Package::from_bytes` loader can retain embedded bytes, as it already does for images; file/flash and generated AOT paths use the indexed reader.

The trusted synchronous native imports use the existing versioned registry:

| Name | Native version | Arguments | Result |
| --- | --- | --- | --- |
| `uvm.resource.info` | 1 | Route string | JSON descriptor string, or `"null"` |
| `uvm.resource.read` | 1 | Resource ID, byte offset, maximum length | Legacy immutable native bytes, at most 4096 bytes |
| `uvm.resource.read` | 2 | Resource ID, byte offset, maximum length | Owned mutable `Buffer`, at most 4096 bytes |

Native read version 2 transfers its allocated byte vector directly into the managed Buffer registry, avoiding the former immutable-buffer conversion and SDK `Buffer.from` copy. The SDK selects version 2; version 1 remains supported for existing packages. Each read owns independent bytes; subarrays share that read's backing, and mutations never modify the packaged resource. Ordinary buffer, view and combined live-payload limits still apply. The package table/layout is unchanged.

These imports require UVM15. SDK `@silicts/resources.info()` parses metadata into `ResourceInfo | null`; `read()` validates integer arguments and defaults to 4096 bytes. Reads at end-of-file return an empty buffer. Invalid IDs/ranges, unavailable sources and integrity failures retain the fatal native-trap policy. Metadata lookup does not open resource files.

Package descriptions with a nonempty resource table add `resources: [{ id, route, mime, byteLength, checksum, storage, path? }]`. The field is omitted for an empty table, preserving older description shapes. `storage` is `embedded` or `external`; `path` occurs only for external storage. The AOT and ESP32 builders copy/pack these raw sidecars alongside existing image sidecars and verify length/checksum first.

External providers implement `ExternalAssetSource::open_at` for efficient bounded ranges. The desktop provider confines `.bin` and `.rgba8` files to the package's real assets directory, rejecting links/reparse points and verifying opened paths. ESP32 reads bounded offsets from its flash partition. The default trait implementation discards preceding bytes using bounded scratch when a platform cannot seek.

Before returning the first external resource byte, the runtime scans that resource using at most 4096 bytes of scratch and validates its length and CRC. It caches verification for the immutable package/source. Generated content-addressed sidecars must remain unchanged while mounted. Replacing the external source with `Package::set_asset_source` invalidates verification. This is not a live-edit asset watcher; rebuilding/reloading is required after changing files. Range reads then allocate at most 4096 bytes and do not load other resources.

## Owned asynchronous network capabilities

The existing native import table and `NATIVE_CALL` instruction remain unchanged. Trusted asynchronous descriptors may now use `Handle` parameters/results and the built-in `silicts.wifi.*`, `silicts.net.*`, `silicts.tcp.*` and `silicts.http.*` registry. These require UVM15; ordinary asynchronous imports without network capabilities remain available in UVM14.

An owned provider handle contains a kind, numeric ID and generation. The managed wrapper also records the runtime mount identity. Handles contain no application-visible pointer and cannot be created from a numeric value, object shape or TypeScript assertion. The runtime checks mount ownership before native submission; providers check kind, generation and resource lifetime. Listener, socket, HTTP server and HTTP request handles are distinct capabilities. Closing/resetting/disposal invalidates them and cancels associated pending work.

Provider requests/completions carry owned values and buffers. They never carry VM closures, `Rc`/`RefCell` values or borrowed application memory across a driver boundary. Completion settles on the runtime owner thread and resumes the same interpreter/LLVM async continuation machinery. Async is not a user thread API. The external C-library ABI v1 remains synchronous and does not accept this handle type.

Existing asynchronous queue, payload, microtask, allocation and cancellation bounds still apply. Network providers additionally bound listeners/connections, headers, request bodies and transfer chunks. Their protocol-level behavior is documented in the networking guide; it is not encoded in this binary resource table.

## Validation

- [Resource loader/range/integrity tests](../../runtime/src/resources.rs)
- [Embedded and relocated external interpreter/LLVM parity](../../tests/resources.test.mjs)
- [SSR interpreter/LLVM O0/O2 and reset comparison](../../tests/ssr-aot.test.mjs)
- [SSR Node escaping/backpressure oracle](../../tests/ssr-node.test.mjs)
- [Desktop/ESP32 shared native contracts](../../runtime/src/network.rs)
