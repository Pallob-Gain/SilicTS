# Asset storage and bounded image residency

Status: implemented desktop contract, extending the original [embedded-image decision](0005-embedded-image-assets.md).

Asset storage and RAM residency are independent choices. Embedded images keep a deployment self-contained; external images keep the application file small and allow reuse of generated image content. Neither requires loading every image into RAM before execution.

The compiler accepts `--assets embedded|external`, defaulting to embedded. It still decodes and validates PNGs at build time. External mode publishes content-addressed RGBA8 files under `assets/` beside the package, then publishes the UVM8 manifest. Existing embedded formats are unchanged. The output files contain compiled resources; no runtime source-file or PNG-decoder dependency is introduced.

The portable loader validates bytecode and manifests, streams package checksums, and records embedded pixel offsets. Hosts provide confined external-file readers. One-asset reads verify lengths and checksums; the runtime retains no pixel cache for the file-backed path. In-memory callers and the explicit bulk diagnostic command retain their documented eager behavior.

The renderer owns residency. It loads clipped-visible images on demand, shares images by asset ID, and evicts least-recently-used unused images to stay within a configurable pixel-byte budget. A visible working set that cannot fit is an explicit host error. Inspector counters make cache occupancy visible; the bound excludes display drawing buffers, fonts, and graphics/host overhead.

Reset, panic, disposal, and closure release cached images. Reopening an evicted asset verifies it again, so a missing or changed external file cannot silently substitute different pixels. Existing generated assets are never deleted automatically because other packages may reference them. CRC is corruption detection, not authenticity; signing and MCU filesystem/flash drivers remain future work.

The [UVM8 contract](../spec/package-v8.md) defines record layout, limits, protocol compatibility, and host responsibilities. The [assets guide](../assets-guide.md) describes build, relocation, and memory configuration.
