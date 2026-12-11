<!-- SilicTS planning document. Project license not selected. -->

# Size study: flash attribution of the voice-assistant image

> Provenance: rendered on 2026-12-11 from the session scratchpad file `size-questions/result-flash.json` (size study of the voice-assistant firmware `out/voice-assistant-device`, 4,155,168 B, before phase 1). Text is unchanged; only the JSON structure became headings and lists. Each report was checked by an independent verifier; its confirmations, corrections and additions follow the findings and override them. `<scratch>/...` names a file in the temporary session folder; such files are evidence not preserved unless [README.md](../README.md) lists a copy.

Used by: design §2.3 and §10 (flash projections), phase 1 (embedded bytecode).

## Summary

The 4,155,168-byte image is measured and fully attributed, with 0 bytes left over. Rows that include split shared strings can be off by 1 B from rounding. By segment it holds 3,399,792 B of flash code, 629,740 B of flash rodata (including the 256 B app descriptor), 104,639 B of IRAM code and 20,844 B of initialised DRAM data copied into RAM at boot, 32 B of RTC data, and 121 B of header, checksum and SHA. The biggest item by far is the AOT-compiled TypeScript in application.o: 1,974,556 B, or 47.5% of the image. That splits into _fast bodies (906,383 B), _strict bodies (949,491 B, which includes 84,800 B of jump tables at exactly 4 B per bytecode instruction) and exported wrappers (118,682 B). 172 of the 277 functions carry both a fast and a strict copy. Next come the Rust crates without the package (687,333 B, 16.5%, with uvm_runtime alone at 431,368 B), Wi-Fi binary blobs (234,295 B, 5.6%), C graphics (237,889 B: LVGL 140,761, ThorVG 60,565, tiny_ttf 22,918, Montserrat 14 font 13,645) and the embedded application.uvm (216,350 B, 5.2%). The package is stored in full via include_bytes!: 191,224 B of it is the 8-byte instruction stream (23,903 instructions), which is where the "~191 KB" figure comes from. The rest is constants, function headers and trailing tables. The 120,344 B string pool that the linker map files under libesp_timer.a (which really owns only 706 B) is the merged C string-literal pool. Matching its strings to the objects that supplied them assigns all of it, plus the 970 B str1.4 pool and the 5,773 B DRAM pool, to 54 archives with nothing unassigned. Rust is the largest contributor at 23,092 B, then lwIP at 11,036 B. The x509 certificate bundle costs 0 B because its 68,987-byte section is discarded by gc-sections, and the two TTF assets (865,852 B) live in the separate uvm_assets partition. By source file, the AOT code is led by sdk/canvas (372,615 B), live.ts (335,793), sdk/websocket/client.ts (280,528), face.ts (203,422), voice.ts (196,101) and sdk/json (190,247). Eight class-definition functions that create every method closure come to 317,671 B; the canvas Context class definition alone is 128,838 B. The app partition is 99.07% full, with 39,136 B free.

## Findings

### 1. (measured, 4,155,168 B)

Full table (category | bytes | % of 4,155,168 | note). Every byte is measured from the map and ELF unless marked. A1 AOT _fast bodies | 906,383 | 21.81% | 225 guarded native fast paths. A2 AOT _strict bodies | 949,491 | 22.85% | 172 strict-budget copies; includes 84,800 B of pc jump tables. A3 AOT wrappers | 118,682 | 2.86% | 277 exported uvm_aot_fn_N entries; 10,788 B of their own pc tables. B embedded application.uvm | 216,350 | 5.21% | include_bytes!, stored whole. C1 Rust uvm_runtime | 431,368 | 10.38% | VM runtime, async, values, native async. C2 Rust uvm_lvgl | 56,163 | 1.35% | Rust renderer. C3 Rust uvm_esp32s3 minus package | 76,125 | 1.83% | firmware main, widget refresh, hardware glue, 5,540 B FIXED_EXECUTION table. C4 Rust core/std/alloc/compiler_builtins/gimli/etc | 123,677 | 2.98% | language runtime. D1 LVGL core | 140,761 | 3.39%. D2 tiny_ttf | 22,918 | 0.55%. D3 Montserrat 14 | 13,645 | 0.33%. D4 ThorVG | 60,565 | 1.46% | Canvas2D rasterizer. E1 uvm_network*.c | 24,482 | 0.59%. E2 audio glue + ES8311 | 12,953 | 0.31%. E3 WebSocket native lib (silicts_websocket.cpp + wrapper.cpp) | 11,115 | 0.27%. E4 other SilicTS C glue (uvm_lvgl.c, platform, touch, panel, owner...) | 22,588 | 0.54%. F1 Wi-Fi/PHY blobs (net80211 135,481, pp 63,077, phy 35,446, core 288, espnow 3) | 234,295 | 5.64% | no BT linked. F2 esp_wifi/esp_phy/esp_coex glue | 11,213 | 0.27%. G wpa_supplicant | 55,180 | 1.33%. H lwIP 100,117 + esp_netif 7,984 | 108,100 | 2.60%. I mbedTLS (crypto 77,592, tls 26,404, x509 7,444) | 111,440 | 2.68% | cert bundle 0 B. J esp-tls 9,568 + esp_http_server 13,580 + https_server 2,774 + http_parser 13,207 | 39,128 | 0.94%. K1 FreeRTOS | 25,380 | 0.61%. K2 esp_system/hw_support/hal/soc/heap/timer/log/rom/xtensa/psram/mm/event/pthread/newlib glue/etc | 144,755 | 3.48%. K3 IDF drivers (SPI 15,468, I2C 13,676, I2S 12,952, UART 9,022, ringbuf 6,697, GPIO 6,376, LCD 4,825, USB-JTAG 4,444) | 73,459 | 1.77%. K4 NVS 17,989 + spi_flash 16,376 + VFS + partition + app_update | 45,015 | 1.08%. L toolchain libs (libc 63,330, libm 18,303, libstdc++ 18,145, libgcc 4,588) | 104,366 | 2.51%. Z1 alignment fill inside sections | 15,451 | 0.37%. Z2 image header, 6 segment headers, checksum pad, SHA-256, 1 B IRAM pad | 121 | 0.003%. SUM = 4,155,168, residual 0 (individual rows ±1 B from equal splits of shared strings).

**Evidence.** Per-input-section consumed bytes come from out/voice-assistant-device/build/uvm_firmware.map, measured as address deltas so merged sections count once (scratch parsemap.mjs → rows.tsv; every output section is 100% covered). Categorised by categorize.mjs, with per-archive detail from detail.mjs. All scripts are in `<scratch>/size-questions/`.

### 2. (measured, 4,155,168 B)

Segment-level composition of firmware.bin. DROM 0x3c340020: 629,740 B (.flash.appdesc 256 + .flash.rodata 629,484). DRAM init 0x3fc9d900: 20,844 B. IRAM: 4,752 + 99,888 B (.iram0.vectors 1,028 + .iram0.text 103,611, plus a 1 B pad). IROM 0x42000020: 3,399,792 B. RTC 0x50000000: 32 B. Header, segment headers and tail: 24 + 48 + 48 B. Flash-mapped (XIP) content is 4,029,532 B. RAM-loaded copies are 125,515 B.

**Evidence.** segs.mjs parse of the firmware.bin header (6 segments, last segment ends at offset 4,155,120, 48 B tail). Sizes match readelf -S on firmware.elf: .flash.text 0x33e070, .flash.rodata 0x99aec, .dram0.data 0x516c, .iram0.text 0x194bb, .iram0.vectors 0x404.

### 3. (measured, 1,974,556 B)

application.o (AOT TypeScript) links 1,974,556 B. _fast: .text 902,859 + .literal 2,932 + .rodata 592 = 906,383. _strict: .text 858,039 + .literal 6,652 + .rodata 84,800 = 949,491. Wrappers: .text 104,990 + .literal 2,904 + .rodata 10,788 = 118,682. Strict .rodata is exactly 4 B × 21,200 instructions for the 172 strict functions (one jump-table entry per pc). Wrapper .rodata is 4 B × 2,697 instructions. 225 functions have a fast body, 172 have both, and 52 have only a wrapper. The application.o file is 4,175,844 B on disk, but only 1,974,556 B is linked.

**Evidence.** Map entries .text/.literal/.rodata.uvm_aot_fn_N{_fast,_strict,} (for example map line 99770 .text.uvm_aot_fn_88_strict, line 141179 .rodata.uvm_aot_fn_88_strict). Cross-checked with xtensa-esp32s3-elf-nm -S on firmware.elf: strict 172 symbols 858,039 B, fast 225 symbols 902,859 B, wrapper 277 symbols 104,990 B, an exact match. Instruction counts come from FixedFunction{instructions} in application.rs:284+ (total 23,903).

### 4. (estimate, 1,974,556 B)

AOT per-source-file split: file | fns | fast | strict | wrapper | total | % of app.o. sdk/canvas/index.ts | 65 | 156,590 | 175,043 | 40,982 | 372,615 | 18.9%. examples/voice-assistant/live.ts | 55 | 155,950 | 161,762 | 18,081 | 335,793 | 17.0%. sdk/websocket/client.ts | 29 | 148,687 | 128,588 | 3,254 | 280,528 | 14.2%. face.ts | 22 | 78,018 | 114,851 | 10,554 | 203,422 | 10.3%. voice.ts | 23 | 96,155 | 86,586 | 13,361 | 196,101 | 9.9%. sdk/json | 21 | 83,884 | 90,581 | 15,782 | 190,247 | 9.6%. sdk/audio | 16 | 118,969 | 6.0%. sdk/tls | 12 | 88,374 | 4.5%. sdk/udp | 8 | 62,591 | 3.2%. sdk/sntp | 5 | 44,213 | 2.2%. sdk/wifi | 2 | 15,439. config.ts | 13,116 (module-init share of startup only). sound.ts | 3 | 12,684. sdk/websocket/common.ts | 4 | 11,330. sdk/net | 1 | 10,644. openai-ca.ts | 7,980 (startup share only). main.tsx | 3 | 2,711. Compiler helpers (__spread_object 3,603, __construct_map 2,791, __get/__set_property 1,137, three position-less callbacks 268) | 7,799. Sum: 1,974,556.

**Evidence.** Per-function bytes are measured from the map (perfn.json). Files come from application.uvm.map.json positions. Only fn 0 'startup' (28,984 B) spans several files, so it is split by source-map pc share (estimate): config.ts 45.3%, openai-ca.ts 27.5%, client.ts 10.4%, main.tsx 7.0%, json 6.6%, face 1.9%, voice 1.3%. The 15 position-less functions were placed by the constructor closure each creates in application.ll (defs.mjs): Object_definition_88 creates Context_constructor (canvas), _4 Parser (json), _5/_6 tls Socket/Server, _7 udp Socket, _89/_90 canvas Element/Ref, _96 audio Device. Scripts: aotfiles.mjs, aotfiles2.mjs, defs.mjs.

### 5. (measured, 317,671 B)

Eight class-definition functions (Object_definition_4/5/6/7/88/89/90/96) cost 317,671 B, which is 16.1% of the AOT code and 7.6% of the image. Each one materialises every method closure of its class at definition time. Object_definition_88, the canvas Context class with 45 closures, is 128,838 B on its own (fast 55,957, strict 72,841). The earlier audit measured roughly 930–1,385 B of strict text per method registration inside it.

**Evidence.** perfn.json totals: 58,766 + 21,344 + 18,170 + 21,344 + 128,838 + 16,016 + 17,332 + 35,861. Closure counts come from @uvm_aot_closure calls in the _strict bodies of out/voice-assistant-device/application.ll (defs.mjs). Per-method strict extents are from the earlier `<scratch>/defshare.json`.

### 6. (measured, 216,350 B)

The embedded package is application.uvm, all 216,350 B stored byte-for-byte as the Rust anonymous constant .rodata..Lanon.6ca826c2d0f4e1fe2101ba74185d2e25.291 in the uvm_esp32s3 crate object. It sits at DROM 0x3c363098 (file offset 143,512). Its make-up: 191,224 B instruction stream (23,903 × 8 B), 18,397 B constant pool (1,001 constants, 833 of them strings), 2,216 B function headers, 4,487 B trailing tables (widgets, resources, policy) and 26 B header and count fields. The 191,224 B instruction stream is the '~191 KB' figure.

**Evidence.** application.rs:1197 include_bytes!(…application.uvm). application.rs:1198 passes it to Package::from_fixed_aot_execution_with_registries(bytes, 216350usize, …). Map lines 134622–134623 show a size of 0x34d1e. findpkg.mjs found a full byte match. The internal split was decoded with the earlier scratch decoder `<scratch>/rtsize/pkg.mjs`; it parses cleanly up to offset 211,863, but I did not check its field layout against docs/spec/package-v37.md, so that split is derived.

### 7. (measured, 687,333 B)

Rust (libuvm_esp32s3.a) without the package: 687,333 B (16.54%). uvm_runtime: 431,368 (.text 375,553, rodata 49,435, strings 6,352). uvm_lvgl: 56,163. uvm_esp32s3: 76,125 (.text 57,916, for example uvm_firmware_main 13,833 + 1,524 literals and refresh_widgets 11,797; rodata 17,129, of which Lanon.290 is 5,540 B = 277 × 20 B, the size of the FIXED_EXECUTION FixedFunction table; strings 1,080). core: 65,951 (26,745 non-string rodata). std: 37,066. compiler_builtins: 9,515. alloc: 9,474. gimli + rustc_demangle + object + hashbrown + panic_abort: 1,671 (std backtrace support).

**Evidence.** bymember.mjs and detail.mjs over rows.tsv, with string-pool shares from strpool.json. Lanon.290 is at map line 134617. Identifying it as FIXED_EXECUTION is inferred from the size match with application.rs:284.

### 8. (measured, 127,087 B)

The 'libesp_timer.a' 120,344 B rodata entry is really the linker's merged .str1.1 string-literal pool for the whole program. Matching strings to objects shows esp_timer owns only 706 B of it. Largest real contributors: Rust 23,092 (std 8,244, uvm_runtime 6,352, core 4,420, alloc 1,449, uvm_esp32s3 1,080, gimli 806, uvm_lvgl 605, hashbrown 135), lwIP 11,036, libmain 7,965 (uvm_network.c 4,181, silicts_websocket.cpp 1,609, uvm_audio.c 977, wrapper.cpp 302), mbedcrypto 6,720, esp_hw_support 6,495, esp_common 5,631, esp_driver_spi 4,955, freertos 4,127, esp_system 3,972, i2s 3,942, esp_http_server 3,826, i2c 3,387, esp-tls 3,225. The same method also assigns the 970 B .str1.4 pool (lv_tiny_ttf 644, freertos 326) and the 5,773 B DRAM string pool shown under libhal (libphy 1,984, hal 828, esp_mm 728, psram 713, …). In total 127,087 B were moved to their real owners, with 0 unassigned.

**Evidence.** Map line 133354–133355: .rodata.esp_timer_impl_init_system_time.str1.1 at 0x3c340120 with size 0x1d618, whose own pre-merge size is 0x46. Map line 133847 is the str1.4 pool and map line 72450 is the DRAM pool. strpool.mjs reads each linked object's .str1.x sections straight from its .a archive, splits the pool bytes from firmware.elf into 3,355 strings, and gives each pool string to the objects that contain it (or a tail-merged suffix), split equally when shared. Output: strpool.json.

### 9. (measured)

The x509 certificate bundle costs 0 B. Its 68,987-byte .rodata.embedded is pulled into the link by esp_eap_client but then discarded by --gc-sections. TLS trust comes from the app's own CA (openai-ca.ts, about 8 KB of AOT module-init share). External assets (two TTF fonts, 756,072 + 109,780 = 865,852 B) live in the separate uvm_assets partition at 0x410000, not in the 4 MiB app image.

**Evidence.** Map 'Discarded input sections' line 55583–55584: .rodata.embedded 0x10d7b from libmbedtls.a(x509_crt_bundle.S.obj). rows.tsv has no linked esp_crt_bundle bytes. project/partitions.csv shows factory 0x400000 and uvm_assets 0x410000 size 0x3f0000. assets.rs and firmware.json sizeReport.assets.usedBytes = 865,852.

### 10. (measured, 39,136 B)

The app partition is 99.07% full: 4,155,168 of 4,194,304 B, leaving 39,136 B. Of the image, 125,515 B (IRAM code 104,639, DRAM data 20,844, RTC 32) is copied into internal RAM at boot. Wi-Fi blobs account for 23,315 B of that IRAM (pp 14,430, phy 5,069, net80211 3,816), FreeRTOS for 14,889 and spi_flash for 10,617.

**Evidence.** firmware.json sizeReport.flash.application: usedBytes 4155168, capacityBytes 4194304, percent 99.07. IRAM/DRAM split per category from categorize.mjs output.

### 11. (measured, 16,697 B)

C++ exception tables (.eh_frame / .gcc_except_table) take 16,697 B of flash rodata, already counted inside the rows above: libstdc++ 10,392, nvs_flash 4,068 + 58, libmain (WebSocket C++) 716 + 273, libgcc 528, libcxx 140, Rust 120.

**Evidence.** awk over rows.tsv for input sections matching eh_frame|gcc_except.

### 12. (estimate, 30,764 B)

The HTTP server stack (esp_http_server 13,580 + esp_https_server 2,774 + http_parser 13,207, about 29.6 KB, plus uvm_network_http.c 1,203) is linked even though no AOT source file comes from an HTTP SDK module. uvm_network.c compiles listen_http()/httpd_start without a feature gate (only TLS and WebSocket are #ifdef-gated), so it likely survives gc-sections through the network operation dispatch.

**Evidence.** platforms/esp32s3/main/uvm_network.c:566-582 (listen_http calls httpd_start; UVM_WITH_TLS/UVM_WITH_WEBSOCKET gates nearby but none for HTTP). firmware.json platformComponents lists esp_http_server, http_parser and esp_https_server. The AOT per-file list (application.uvm.map.json files) has no sdk/http module. I did not trace call reachability, so this is likely rather than proven.

## Open questions

- Does the fixed-AOT runtime path (Package::from_fixed_aot_execution_with_registries) actually read the 191,224-byte instruction stream at run time (for example for pc-based metadata or exception segments), or only the constants, widget and resource tables? The answer decides how much of the 216,350 B package could be removed. I did not trace this.
- I split the package into instruction stream, constants, headers and tail with an earlier scratch decoder (`<scratch>/rtsize/pkg.mjs`). It parses cleanly up to offset 211,863, but its field layout has not been checked against docs/spec/package-v37.md.
- Can the HTTP server path (about 30 KB: esp_http_server, esp_https_server, http_parser, uvm_network_http.c) be compiled out when no @silicts/http server import is reachable? It appears ungated in uvm_network.c, but I did not prove whether it can be reached from this app.
- Lanon.290 (5,540 B) is identified as the FIXED_EXECUTION FixedFunction table only because its size matches 277 × 20 B; I did not inspect its symbol contents.
- Was the 'startup' function's 28,984 B split across 7 files by source-map pc share, an estimate, which is why config.ts (13,116 B) and openai-ca.ts (7,980 B) show module-init bytes only? Per the instructions, config.ts was not read.

## Verification

### Confirmed

- Image segments match firmware.bin exactly (my parse, review/segs2.mjs): DROM 629,740, DRAM 20,844, IRAM 4,752 + 99,888, IROM 3,399,792, RTC 32. Segment data ends at 4,155,120 and is followed by a 48 B tail; header and segment headers are 24 + 48 B. Section sizes match readelf/size -A. XIP content is 4,029,532 B; RAM-loaded content is 125,515 B.
- application.o links 1,974,556 B (map, review/appo.mjs). By symbol suffix: _fast .text 902,859 (225 symbols), _strict 858,039 (172 symbols), plain uvm_aot_fn_N 104,990 (277 symbols). Literal and rodata figures are exact. Strict .rodata of 84,800 B is exactly 4 x 21,200 instructions.
- Embedded package: the bytes at 0x3c363098 (Lanon.291, 0x34d1e = 216,350 B, map lines 134622-134623) are byte-identical to application.uvm. application.rs:1197 uses include_bytes! and application.rs:1198 calls from_fixed_aot_execution_with_registries(bytes, 216350, ...). The instruction stream is 23,903 x 8 = 191,224 B.
- The string pools are correct: the 120,344 B pool is .rodata.esp_timer_impl_init_system_time.str1.1 (0x1d618, size before relaxing 0x46), str1.4 is 970 B (0x3ca) and the DRAM pool is 5,773 B (0x168d). The pool really contains C strings from other objects, for example uvm_network.c's 'ESP HTTP listen requires...'. Rust archives do emit .str1.1 sections (33,919 B before gc), so a Rust share is plausible.
- The x509 bundle (.rodata.embedded, 0x10d7b = 68,987 B) is discarded, as the map's discarded list shows (line ~55583). It was pulled in by esp_eap_client via esp_crt_bundle_attach (map lines 1433-1436). The assets partition holds 865,852 B (756,072 + 109,780, assets.rs:3-4).
- Per-IRAM attribution matches my independent sum exactly: FreeRTOS 14,889, pp 14,430, spi_flash 10,617, phy 5,069, net80211 3,816, IRAM total 104,639 (review/iram.mjs).
- My independent per-file AOT attribution (review/files.mjs) reproduces canvas = 210,429 + Object_definition_88/89/90 (128,838 + 16,016 + 17,332) = 372,615, plus live.ts 335,793, and client.ts 277,501 + its startup share = 280,528. Only fn 0 'startup' (28,984 B) spans files; config.ts has 143 of its 316 positions = 45.3%.
- Object_definition_88 creates 45 closures in both its _fast and _strict bodies (counted in application.ll). Its strict jump table is 0x1668 = 5,736 = 4 x 1,434 instructions (map line 141179).
- Partition fill per firmware.json sizeReport: 4,155,168 of 4,194,304 (99.07%), 39,136 B free.
- Archive-level magnitudes agree within about 0.1% with my independent map parse: uvm_runtime is about 425 KB of non-pool sections plus 6.4 KB of strings; LVGL objects total 140.6 KB; ThorVG 60.5 KB; uvm_esp32s3 minus the package is about 75 KB plus strings.
- No Bluetooth library is linked (0 map hits for libbt/libbtdm/libble).

### Corrections (these override the findings)

1. **Claim:** A3 'AOT wrappers | 118,682 | 277 exported uvm_aot_fn_N entries; 10,788 B of their own pc tables', and A2 '_strict bodies 949,491' as the total strict cost.
   **Correction:** Only 6,884 B of A3 is thin fast/strict dispatch wrappers (172 functions, 5,504 text + 1,380 literal). For 53 functions that have a _fast symbol but no _strict symbol, LLVM inlined the internal strict/resume body into the exported wrapper. That accounts for 80,935 B (72,063 text + 1,004 literal + 7,868 rodata = 4 x 1,967 instructions). The other 30,863 B (27,423 text + 520 literal + 2,920 rodata) are the only bodies of the 52 functions with no fast variant. Corrected AOT split: strict/resume bodies 1,030,426 B (24.8% of the image), fast bodies 906,383 B (21.8%), sole bodies 30,863 B (0.74%), dispatch wrappers 6,884 B (0.17%). These sum to 1,974,556. Of the 23,903 bytecode instructions, 23,167 (96.9%) are compiled twice.
   **Evidence:** aot/src/lib.rs:280-285 makes the strict body 'internal' only when a fast variant exists, so LLVM may inline it. nm on firmware.elf gives 172 functions with both bodies, 53 with fast only and 52 with neither. For each fast-only function, the wrapper .rodata equals exactly 4 x its instruction count from application.rs (for example fn 3: 472 = 4 x 118). Script: `<scratch>/size-questions/review/roles.mjs` (measured).

2. **Claim:** A2 note: '172 strict-budget copies'.
   **Correction:** The strict bodies are not only for explicit instruction budgets. They are also the target for guard failures and resumes: a fast body calls uvm_aot_enter_strict(ctx, pc) and then uvm_aot_fn_N_strict, which resumes at that pc through its per-pc switch. That switch is why every strict body carries a 4 B/instruction jump table. They stay reachable even though production firmware runs with budget 0.
   **Evidence:** aot/src/scalar.rs:1377-1387 (guard fallback calls _strict), 1504-1513 (depth fallback), 1624 (guard_fallback: call _strict). aot/src/lib.rs:281 (wrapper picks fast only when uvm_aot_fast_enabled == 1) and 288-296 (switch on uvm_aot_resume_pc over every block). runtime/src/execution.rs:56-57 (fast_enabled is budget == 0).

3. **Claim:** The HTTP server stack (about 30.8 KB) is linked 'likely rather than proven' because listen_http is ungated.
   **Correction:** This is proven, not just likely. The runtime dispatch line uvm_network.c:795 `else if(UVM_NET_IS_HTTP(op))http_operation(j,op);` sits outside any #ifdef, while UDP, TLS and WebSocket at lines 796-804 are gated. The op comes from runtime data, so --gc-sections cannot drop http_operation, listen_http or httpd_start. The map shows uvm_network.c.obj itself pulled in http_parser (http_method_str) and esp_http_server (httpd_queue_work, httpd_sess_set_send_override, httpd_uri_match_wildcard). esp_https_server (httpd_ssl_start) comes in through the UVM_WITH_TLS-gated tls_http_start at uvm_network.c:577-581, so it is linked because the app uses a TLS client, not an HTTPS server.
   **Evidence:** Map lines 593-594 and 923-936 (archive member pulled in, followed by the referencing object and symbol). firmware.elf symbols: httpd_start 0x329, http_parser_execute 0x202a, listen_http 0x1a3, tls_http_start 0x76, httpd_ssl_start 0x264.

4. **Claim:** Lanon.290 (5,540 B) is the FIXED_EXECUTION table 'only because its size matches 277 x 20 B; I did not inspect its symbol contents'.
   **Correction:** This is measured, not inferred. The FIXED_EXECUTION symbol at 0x3c363080 (24 B, map line ~134620) holds the slice pointer 0x3c361ad8 (Lanon.290) with length 277. Decoding its 20-byte entries ([handlers ptr, len, catches ptr, len, instructions]) gives 381, 7, 36, ..., summing to 23,903, which matches application.rs.
   **Evidence:** `<scratch>/size-questions/review/chk.mjs` and chk2.mjs, which read firmware.elf at file offset = vaddr - 0x3c340120 + 0x1120.

5. **Claim:** The package's internal split (191,224 code / 18,397 constants / 2,216 headers / 4,487 tail / 26 header) is 'derived' and not checked against the format.
   **Correction:** This is structurally verified. Walking 277 records of [name u16, registers u16, count u32, count x 8 B] with the application.rs counts locates the function section exactly at package offsets 18,423 to 211,863 (193,440 B = 191,224 + 2,216). The prefix is 18,423 B (the 16-byte header plus constants and states) and the suffix is 4,487 B. The constants-versus-count-field split inside the prefix is still the earlier decoder's.
   **Evidence:** Record layout at runtime/src/lib.rs:1207-1213 and 16-byte header at lib.rs:588. Script: `<scratch>/size-questions/review/pkg2.mjs`.

6. **Claim:** Table 'SUM = 4,155,168, residual 0'.
   **Correction:** The report's own row values sum to 4,155,169, which is 1 B over. Three sub-totals are each 1 B below the sum of their listed parts: H 100,117 + 7,984 = 108,101 (stated 108,100), J = 39,129 (stated 39,128) and K3 = 73,460 (stated 73,459). This is consistent with the stated ±1 B rounding and immaterial, but the residual is ±1 B, not 0.
   **Evidence:** Arithmetic over the reported rows.

### Missed by the report

- Open question 1 can be answered from the code. In fixed AOT firmware the 191,224 B instruction stream is never decoded or executed. It is read only by (a) the whole-file crc32 at boot (runtime/src/lib.rs:976-981), (b) the running section checksum in Reader::fixed_bytes (lib.rs:580-597), which borrows the bytes instead of decoding them (lib.rs:1232-1240), and (c) one opcode per scalar kernel's return_pc in AotProgram::validate (aot.rs:336, via Function::instruction at lib.rs:406-417). The other caller, aot_ir (aot.rs:438-448), is a host export and is not linked: firmware.elf has no aot_ir symbol. The fingerprint is not recomputed (Identity::Fixed, lib.rs:2006). The stream is kept only because the fixed loader reuses the package file format (instruction blocks are interleaved with function headers) and the identity CRC covers the whole file. The constant pool and trailing tables (about 25 KB) are still needed: application.o has no literal data of its own (all its rodata is pc jump tables), so constants come from the package at boot. Removable without behaviour change: about 191 KB (4.6% of the image). That needs a format/loader change and an AGENTS.md update (estimate).
- The 4 MiB limit comes from the chosen partition layout, not from the hardware. firmware.json reports memory.flash.sizeMiB 16 and sdkconfig has CONFIG_ESPTOOLPY_FLASHSIZE_16MB=y. The 'network-4m' layout (tools/firmware-layout.mjs:7) places factory 0x400000 and uvm_assets 0x3f0000 inside the first 8 MiB, so 8 MiB of flash is unused. The assets partition is 20.97% used (3,262,916 B free). A 'media-6m' layout with a 6 MiB app partition already exists (firmware-layout.mjs:6) and would fit these 865,852 B of assets.
- Main cost driver: native expansion and dual compilation. 1,974,556 B of native code comes from 23,903 bytecode instructions (191,224 B), about 82.6 B per instruction or 10.3x the bytecode. Each copy costs about 39-45 B per instruction (fast 39.1, strict 44.8, sole 41.9). The second copy of the 23,167 dual-compiled instructions costs about 0.9-1.0 MB, the single largest reducible item (measured sizes; reduction potential is an estimate).
- Montserrat 14 (13,645 B) is linked even though the app uses TTF assets. uvm_lvgl.c.obj references lv_font_montserrat_14 (map lines 373-374) as the LV_FONT_DEFAULT fallback for TTF fonts (platforms/lvgl/native/uvm_lvgl.c:106-107).
- sdkconfig-driven IDF code the breakdown does not call out (raw section bytes from my approximate map parse, excluding string-pool shares; whether each is removable is unverified). SoftAP authenticator code (wpa_auth, wpa_auth_ie, ieee802_11, esp_hostap, pmksa_cache_auth, sta_info, ap_config) is about 13.0 KB, from CONFIG_ESP_WIFI_SOFTAP_SUPPORT=y. WPA3 SAE/SAE-PK/OWE (sae 9,098, sae_pk 2,781, esp_wpa3 2,214, dragonfly 766, comeback_token 430, esp_owe 97) is about 15.4 KB. lwIP IPv6 (nd6, ip6, mld6, ip6_addr, icmp6, ip6_frag, ethip6) is about 14.5 KB, from CONFIG_LWIP_IPV6=y. CONFIG_COMPILER_OPTIMIZATION_ASSERTIONS_ENABLE=y at level 2 adds assert strings to the pool.
- The fixed package loader itself, Package::from_execution_source::&lt;false,false>, is 20,916 B of uvm_runtime text in firmware.elf (nm). This is part of the cost of keeping the package format on the device.
- TLS trust material is tiny. The package holds exactly one PEM certificate string, 824 B, at package offset 1,449 in the constant pool. The roughly 8 KB 'openai-ca.ts' figure is an estimated share of startup code by pc count, not the size of the certificate.
