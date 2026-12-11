<!-- SilicTS planning document. Project license not selected. -->

# Size study: internal RAM

> Provenance: rendered on 2026-12-11 from the session scratchpad file `size-questions/result-ram.json` (size study of the voice-assistant firmware `out/voice-assistant-device`, 4,155,168 B, before phase 1). Text is unchanged; only the JSON structure became headings and lists. Each report was checked by an independent verifier; its confirmations, corrections and additions follow the findings and override them. `<scratch>/...` names a file in the temporary session folder; such files are evidence not preserved unless [README.md](../README.md) lists a copy.

Used by: design §2.3 and §10 (the ≈24.6 KB of constant strings and names), S0.4, the RAM gate.

## Summary

Internal SRAM is the scarce memory, and most of it goes to ESP-IDF and buffers created at run time, not to the app's compiled code. The 167,243 static bytes are 104,704 B of IRAM code (88,320 B of which sits in RAM shared with data, so it shrinks the DRAM heap one-for-one) and 62,604 B of DRAM .data/.bss. Measured from the linker map, the biggest static users are the Wi-Fi/PHY blobs (40,462 B), SilicTS's own libmain.a (23,008 B, mostly 16,683 B of fixed tables in uvm_network.c), FreeRTOS (18,752), HAL (16,535), SPI-flash code (12,997) and esp_hw_support (12,633). application.o (the AOT TypeScript) uses 0 B of internal RAM and the Rust runtime only 270 B. Counting the bootloader and ROM areas that become heap after boot, about 316 KB of internal heap is left (computed; the linker-only view says 190,901 B). From that, the firmware takes a 64.5 KiB main-task stack where the VM runs, walls off a 128 KiB pool that plain malloc() cannot use (only explicit internal/DMA requests), and allocates about 51 KB of Wi-Fi static RX/TX DMA buffers, a 20 KiB LCD DMA buffer, 16 KiB of I2S DMA, and about 19 KB of IDF task stacks plus 16-35 KB of SilicTS worker stacks. All of those are computed from sdkconfig and source, not measured. Because CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL=256, every malloc of 256 bytes or less goes to internal RAM first. That covers all small Rust VM objects, strings and closures, LVGL objects and TinyTTF glyph-cache entries, so whatever internal RAM is left fills up at run time. Larger blocks go to PSRAM. The voice-assistant has not been measured on the board. The Music example (same GUI + Wi-Fi + audio mix) measured 109,431 B internal free at idle and a minimum of 363-851 B during playback, so internal RAM can run out at peaks. Big buffers sit in PSRAM: the 512 KiB reply ring, a WebSocket message buffer of up to 512 KiB (768 KiB briefly while it grows), the 150 KiB display stage, the 150 KiB face canvas, TLS records and TCP windows. Typical PSRAM use is about 1.6-2.0 MB of 8 MiB, so PSRAM is not the limit. The best ways to free internal RAM: measure main-stack use and cut the 64 KiB stack (similar apps peak at 23-30 KB), shrink or move the 16.7 KB uvm_network.c tables, cut the Wi-Fi static TX/RX buffers from 16, move FreeRTOS, heap and ringbuf code out of IRAM, and keep VM small objects out of internal RAM (with a speed cost). Note that esp_idf_size's per-archive view puts 38,692 B under '(exe)/Software' because the repo path contains spaces, so I parsed the map file directly.

## Findings

### 1. (measured, 167,243 B)

Static internal RAM total = 167,243 B = .iram0.vectors 1,028 + .iram0.text 103,611 + .dram0.data 20,844 + .dram0.bss 41,760 (.noinit 0, .iram0.data/.iram0.bss 0; .iram0.text_end 65 B is excluded by esp_idf_size). The first 16,384 B of IRAM (0x40374000-0x40378000, a 16 KiB I-cache config) is 100% full; the other 88,320 B of IRAM code (.dram0.dummy) sits in shared D/IRAM and directly displaces DRAM heap.

**Evidence.** xtensa-esp32s3-elf-size -A out/voice-assistant-device/firmware.elf (identical to build/uvm_firmware.elf); esp_idf_size --target esp32s3 build/uvm_firmware.map: 'Used static IRAM 16384 (0 remain)', 'Used stat D/IRAM 150859 (190901 remain)'; map sections at uvm_firmware.map:65686 (.iram0.vectors), :65795 (.iram0.text 0x194bb), :71866 (.dram0.data 0x516c), :72671 (.dram0.bss 0xa320); dram0.dummy 0x3fc88000 size 0x15900; sdkconfig:1160 CONFIG_ESP32S3_INSTRUCTION_CACHE_16KB=y

### 2. (measured, 167,308 B)

Top internal-RAM contributors by component (IRAM+DRAM data+bss, overlap-corrected map parse, sum 167,308 incl. 65 B text_end): 1 Wi-Fi/PHY blobs (libpp, net80211, phy, esp_wifi, wpa_supplicant, esp_phy, coex, core, espnow) 40,462 (IRAM 24,013 / data 6,114 / bss 10,335); 2 libmain.a (SilicTS uvm_* C + LVGL + ThorVG) 23,008 (bss 22,720); 3 FreeRTOS 18,752 (IRAM 14,889, data 3,106 incl. port_IntStack 3,072 = 2 cores x 1,536 ISR stack); 4 HAL 16,535 (IRAM 10,829, data 5,702 of which 5,324 is the merged DRAM string pool of IDF assert/log literals, attributed to cache_hal); 5 spi_flash + bootloader_support 12,997 (IRAM 11,523); 6 esp_hw_support 12,633 (IRAM 11,707); 7 heap/TLSF 6,272 (IRAM 6,252); 8 lwIP 5,060 (bss: sockets.c 1,928 incl. IPv4/IPv6 multicast tables 1,280, dns_table 1,184, nd6 932); 9 newlib/libc/libgcc/libstdc++ 4,470; 10 esp_ringbuf 4,054 (IRAM); 11 esp_system 4,027; 12 Xtensa vectors/interrupt table 3,949; 13 esp_psram + esp_mm 3,812; 14 esp_driver_spi 3,448 (SPI_MASTER_ISR_IN_IRAM); 15 alignment fill 2,178; 16 other IDF drivers 2,215; 17 esp_timer 1,064; 18 log 719 (LOG_IN_IRAM); 19 esp_rom 707; 20 mbedTLS 676. The Rust runtime libuvm_esp32s3.a is 270 B and application.o is 0 B.

**Evidence.** Parser `<scratch>/size-questions/parse_map2.py` + group.py over build/uvm_firmware.map (results in .../size-questions/map-ram.txt); merged string pool confirmed with objdump -s 0x3fca0a47..0x3fca1f13 (IDF assert/log strings); port_IntStack 0xc00 via xtensa-esp32s3-elf-nm -S; sdkconfig:1295/1297 ESP_WIFI_IRAM_OPT/RX_IRAM_OPT=y, :1382 FREERTOS_ISR_STACKSIZE=1536

### 3. (measured, 16,683 B)

Largest single static DRAM objects: uvm_network.c resources[32] 7,936 (248 B per slot, each embedding esp_tls_cfg_t + esp_tls_cfg_server_t), wifi_events[16][256] 4,096, net80211 g_cnxMgr 3,880, uvm_network jobs[32] 3,328 (104 B each), port_IntStack 3,072, uvm_platform display-sender static stack task_stack 3,072, s_wifi_nvs 1,308, dns_queries[4] 1,184, lwIP dns_table 1,184, display band queue 768. In total uvm_network.c holds 16,683 B of bss and uvm_platform.c 4,511 B.

**Evidence.** nm -S --size-sort over DRAM range 0x3fc9d900-0x3fcacd90; platforms/esp32s3/main/uvm_network.c:68-69 (JOBS/RESOURCES 32), :79-106 (resource_t with tls_client/tls_server), :127-128, :155 (wifi_events[16][256]); uvm_network_dns.h:64; uvm_platform.c:52-53, :421-433 (static queue/stack)

### 4. (estimate, 315,992 B)

Internal heap available after boot is about 315,992 B: DIRAM from heap_start 0x3FCACD90 to APP_USABLE_DRAM_END 0x3FCE9710 = 248,192, plus the ROM startup-stack area reclaimed in main_task (0x3FCE9710-0x3FCF0000) = 26,864, plus the SRAM2 DRAM block 0x3FCF0000+0x8000 (32 KiB D-cache config) = 32,768, plus RTC fast 8,192-24 = 8,168. The builder's 'remaining' figure (190,901 B) stops at the linker's 0x3FCDB700 region end and leaves out the 57,360 B of bootloader area that the heap reclaims. TLSF per-region metadata (a few KB) is not subtracted.

**Evidence.** .cache/esp/esp-idf/components/heap/port/esp32s3/memory_layout.c:82 (APP_USABLE_DRAM_END = SOC_ROM_STACK_START - SOC_ROM_STACK_SIZE = 0x3fceb710-0x2000), :86-104 regions; soc/esp32s3/include/soc/soc.h:220-221; .dram0.heap_start = 0x3fcacd90 from size -A; freertos/app_startup.c:171 heap_caps_enable_nonos_stack_heaps; sdkconfig:1202 ALLOW_RTC_FAST_MEM_AS_HEAP; tools/firmware-size.mjs:25-31 uses esp_idf_size linker regions

### 5. (estimate, 66,048 B)

The 64 KiB main-task stack is the largest single run-time internal allocation: the VM owner runs in app_main, so the stack is 65,536 + 512 (TASK_EXTRA_STACK_SIZE because newlib nano-format is off) = 66,048 B, allocated in internal RAM before the DMA pool. Measured peak use in similar apps is 23-30 KB (Music: min free 36,180 B, so 29,868 used; wifi-server: min free 42,620, so 23,428 used). That leaves roughly 24-36 KB never used in those apps. The voice-assistant's own high-water mark has not been measured.

**Evidence.** out/voice-assistant-device/project/sdkconfig:1213 CONFIG_ESP_MAIN_TASK_STACK_SIZE=65536; platforms/esp32s3/sdkconfig.defaults:15; IDF esp_system/include/esp_task.h:33-37,57; freertos/app_startup.c:83-85; freertos/heap_idf.c:43 (INTERNAL|8BIT stacks); platforms/esp32s3/main/uvm_platform.c:644-657 (app_main -> uvm_firmware_main); docs/native-pipeline-optimization.md:123-124 and :147

### 6. (estimate, 131,072 B)

CONFIG_SPIRAM_MALLOC_RESERVE_INTERNAL=131072 carves a 128 KiB internal pool in main_task, before app_main. The pool's caps are DMA|INTERNAL|8BIT|32BIT without MALLOC_CAP_DEFAULT, so plain malloc() can never use it. Only explicit internal/DMA requests can use it (task stacks, Wi-Fi DMA buffers, LCD/I2S DMA), and only after ordinary DIRAM is used up, because it is priority 1 and DIRAM is priority 0. That leaves roughly 316K - 66K - 19K - 128K, about 100 KB, for default-capability internal mallocs before drivers start.

**Evidence.** sdkconfig:1126; platforms/esp32s3/sdkconfig.network.defaults:4-6; IDF freertos/app_startup.c:173-181; esp_psram/system_layer/esp_psram.c:498-523 (caps {0, DMA|INTERNAL, 8BIT|32BIT}); heap/port/esp32s3/memory_layout.c soc_memory_types priorities

### 7. (measured, 109,431 B)

CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL=256 sends every malloc of 256 B or less to internal RAM first, and larger ones to PSRAM first (each falls back to the other type). The firmware has no custom Rust #[global_allocator], so all small VM allocations (Rc objects, cloned Strings, closures, Promise reactions, small Vecs), all LVGL objects (LV_STDLIB_CLIB), TinyTTF glyph-cache entries (up to 8 KiB per font instance) and small ThorVG nodes take internal RAM until it runs out. This is the variable consumer that fills internal RAM. Music measured 109,431 B free at idle and a minimum of 363-851 B during playback; wifi-server measured a minimum of 42,343 B.

**Evidence.** sdkconfig:1124; IDF heap/heap_caps.c:107-125 (heap_caps_malloc_default); grep found no global_allocator/heap_caps in platforms/esp32s3/src or runtime/src; platforms/lvgl/native/lv_conf.h:23; tools/firmware.mjs:171-173 (UVM_TTF_CACHE_BYTES 8192), platforms/lvgl/native/tiny_ttf_cache.inc:18,44; docs/native-pipeline-optimization.md:119-124, :146

### 8. (estimate, 51,200 B)

Wi-Fi static DMA buffers in internal RAM: static RX 16 x 1,600 = 25,600 plus static TX 16 x 1,600 = 25,600, so 51,200 B allocated at esp_wifi_init. With PSRAM, TX buffers are forced to static. Dynamic RX buffers (64 max) and lwIP pbufs/TCP segments are allocated PSRAM-first via wifi_malloc/mem_clib_malloc (CONFIG_SPIRAM_TRY_ALLOCATE_WIFI_LWIP). Wi-Fi task stack and control blocks are allocated inside the closed blob and are not visible (estimate 10-20 KB internal).

**Evidence.** sdkconfig:1274 STATIC_RX=16, :1275 DYNAMIC_RX=64, :1278 STATIC_TX=16, :1279 CACHE_TX=32, :1125 TRY_ALLOCATE_WIFI_LWIP; IDF docs/en/api-guides/wifi.rst:3754-3781 (1600 B each, DMA, static TX forced with PSRAM); esp_wifi/Kconfig:26-35; esp_wifi/esp32s3/esp_adapter.c:71-104; lwip/port/include/lwipopts.h:1693-1695

### 9. (estimate, 190,000 B)

Other run-time internal allocations (computed from source): LCD SPI DMA transfer buffer 320 x 32 x 2 = 20,480 (MALLOC_CAP_DMA|INTERNAL); I2S DMA ring 4 x 1,024 frames = 8,192 TX reserved at boot plus 8,192 RX on first capture, 16,384 in total; network worker stacks 6,144 each, 1 to 4 workers = 6,144-24,576; audio worker 6,144; touch worker 4,096; display sender 3,072 (static, already in bss); IDF task stacks of about 19 KB (IDLE 2 x 1,536, IPC 2 x 1,280(+512), esp_timer 3,584+512, Tmr Svc 2,048, tcpip 3,072+512, sys_evt 2,304+512); USB console ring buffers (4,096 TX goes to PSRAM via malloc). Fixed internal total including the main stack is about 190 KB with one network worker (about 208 KB with four). That leaves about 120 KB for the Wi-Fi blob's internals, TCBs, queues and small mallocs, which matches Music's measured idle free of 109 KB.

**Evidence.** uvm_platform.c:510-513; uvm_audio_es8311.c:117-124, :151-160, :226-228; uvm_network_memory.h:7-8; uvm_network.c:911-913; uvm_audio.c:313; uvm_touch_ft6336.c:19,255; sdkconfig:1212,1248,1260,1352,1364,1596; esp_task.h:47-57; uvm_console.c:41-45,73,86; esp_ringbuf/ringbuf.c:943-944

### 10. (estimate, 65,536 B)

Network/TLS memory goes to PSRAM. mbedTLS with EXTERNAL_MEM_ALLOC uses heap_caps_calloc(SPIRAM): IN record about 16,384 + about 330 overhead, OUT about 4,096 + about 330, plus contexts and the kept peer certificate, about 25-40 KB per TLS connection (estimate). lwIP: 32 KiB send buffer and 32 KiB window per TCP socket, held as PSRAM pbufs and Wi-Fi dynamic RX buffers (64 buffers of about 1.6 KB, about 102 KB worst case across sockets). Each socket's receive mailbox is a FreeRTOS queue of 25 x 4 B pointers in internal RAM (about 200 B, small). Network payload chunks of 4,096 B use heap_caps_malloc_prefer(SPIRAM first).

**Evidence.** sdkconfig:1681 MBEDTLS_EXTERNAL_MEM_ALLOC=y, :1685 IN 16384, :1686 OUT 4096, :1687 '# CONFIG_MBEDTLS_DYNAMIC_BUFFER is not set', :1567-1568 WND 32768 / RECVMBOX 25, :1566 SND_BUF 32768; IDF mbedtls/port/esp_mem.c:18-19; mbedtls/library/ssl_misc.h:319,392-407; platforms/esp32s3/sdkconfig.network.defaults:18-25; uvm_network.c:72,170-174

### 11. (estimate, 1,150,000 B)

Voice-assistant app buffers (all over 256 B, so PSRAM): reply ring RING_BYTES 524,288; WebSocket message buffer grows by doubling to maxMessageBytes 524,288 (the old 256 KiB and new 512 KiB buffers coexist during the copy, a peak of 786,432); base64 decode scratch 24,576 plus 32 KiB slice strings; four 1-block append frames of about 5,512 B each (22,048); one 4-block silence frame of 21,896 (plus a transient 16,384 PCM); lip-sync envelope 8,192; 4,096-B microphone reads every 128 ms. The runtime's logical quotas bound this: managed/binary payload combined 4 MiB, one buffer 1 MiB, native async pending/queued 512 KiB each, 1,024 containers and 65,536 items.

**Evidence.** examples/voice-assistant/live.ts:33,35,37,57,63,67-69,155-181,247; sdk/websocket/client.ts:162,290-297,334; examples/voice-assistant/voice.ts:42,60,105; sound.ts:10; runtime/src/lib.rs:94 (MAX_STRING_STORAGE_BYTES 4 MiB); runtime/src/buffers.rs:6; runtime/src/native_async.rs:16-19; runtime/src/values.rs:29-30

### 12. (estimate, 327,744 B)

Display and graphics buffers in PSRAM: display stage 320 x 240 x 2 + 64 = 153,664 B; LVGL partial draw buffer 320 x 32 x 2 = 20,480 B (plain malloc, so PSRAM); Canvas2D face bitmap 240 x 160 x 4 = 153,600 B, with a transient full-size clip mask of 153,600 B when clipping and clearing. The image cache budget is 4 MiB but unused: assets.bin (865,852 B) is exactly the two TTF fonts, which are flash-mapped and not copied to RAM.

**Evidence.** uvm_platform.c:514-517; platforms/lvgl/native/uvm_lvgl.c:119-125; uvm_canvas2d.inc:53, :224; examples/voice-assistant/layout.ts:8-10, display.ts; platforms/lvgl/src/lib.rs:154; firmware.json fonts byteLength 756,072 + 109,780 = 865,852; uvm_platform.c:614-627 (esp_partition_mmap)

### 13. (measured, 216,350 B)

The embedded application.uvm (216,350 B) is borrowed from flash via include_bytes! and costs no RAM to hold. Only the tables parsed by Package::from_fixed_aot_execution_with_registries are heap-allocated, and their size is not measured.

**Evidence.** out/voice-assistant-device/application.rs:1197-1198

### 14. (measured, 38,692 B)

The per-archive view from esp_idf_size is misleading in this repo: archives whose paths contain spaces (under 'E:/Software projects/...'; Wi-Fi blobs, libuvm_esp32s3.a, toolchain libc, application.o) are lumped into '(exe)'/'Software' with 38,692 B of RAM and 3.19 MB of flash. Totals are correct; only the attribution is wrong.

**Evidence.** esp_idf_size --archives and --files outputs in `<scratch>/size-questions/idfsize-archives.txt` and idfsize-files.txt (first rows '(exe) 5303 9565 23824 ... 38692' and 'Software ...'); manual map parse puts libpp/libnet80211/libphy at 18,304/12,342/7,193

### 15. (estimate, 60,000 B)

Ways to reduce internal RAM, with approximate savings: (a) measure the main-stack high-water mark during a call (test-mode/profile 'profile' command prints main_stack_min_free), then cut the stack from 64 KiB to about 40-48 KiB: 16-24 KiB; (b) shrink uvm_network.c tables: allocate TLS configs per connection instead of embedding them in all 32 resource slots (about 5-6 KB), wifi_events 16x256 to 16x64 (3 KB), fewer JOBS/RESOURCES; (c) Wi-Fi static TX 16 to 8 and RX 16 to 10: 12,800 + 9,600 B (the app streams about 44 KB/s); (d) move code out of IRAM, where each byte above 16 KiB costs a DRAM heap byte: HEAP_PLACE_FUNCTION_INTO_FLASH (about 6.2 KB), RINGBUF_PLACE_FUNCTIONS_INTO_FLASH (4 KB), FREERTOS_PLACE_FUNCTIONS_INTO_FLASH (part of 14.9 KB), LOG_IN_IRAM off (0.4 KB), COMPILER_OPTIMIZATION_ASSERTIONS_SILENT (shrinks the 5.3 KB DRAM string pool), WIFI_IRAM_OPT/RX_IRAM_OPT off (more than 10 KB / more than 17 KB per Kconfig, but lower throughput); (e) LWIP_IPV6 off and fewer LWIP_MAX_SOCKETS (about 2-3 KB bss); (f) a PSRAM-preferring Rust global allocator, or a lower ALWAYSINTERNAL limit, for VM objects. (f) removes the largest variable internal consumer but makes VM allocations and accesses slower, which conflicts with the performance-first priority.

**Evidence.** sdkconfig:611-612 (assertions enabled), :1135, :1389, :1432, :1486, :1504, :1546, :1295/:1297; IDF esp_wifi/Kconfig:274-300; platforms/esp32s3/src/lib.rs:1297-1310 (profile command prints internal_free/largest/minimum/psram_free/main_stack_min_free, only in profiling/touch-profiling/test-mode builds); map figures above

## Open questions

- The voice-assistant's actual run-time internal free, minimum free, largest block and main-stack high-water mark have not been measured. They need a --test-mode or --profile build and the 'profile' console command during a live GPT-Live call (platforms/esp32s3/src/lib.rs:1297-1310). The Music and wifi-server figures in docs/native-pipeline-optimization.md were measured before the 2026-12-10 change to a 32 KiB TCP window and 64 dynamic RX buffers.
- How much internal RAM the closed Wi-Fi blob allocates at esp_wifi_init/start (task stack, control blocks, management buffers) cannot be read from source. A heap_caps_get_free_size(MALLOC_CAP_INTERNAL) delta around Wi-Fi start would measure it; uvm_network.c memory_diagnostics already prints such lines.
- Whether Wi-Fi dynamic RX buffers really land in PSRAM under CONFIG_SPIRAM_TRY_ALLOCATE_WIFI_LWIP is a blob-internal choice of wifi_malloc versus an internal allocator. It should be checked with per-capability free sizes while streaming.
- How much heap Package::from_fixed_aot_execution_with_registries and the renderer allocate for this package, and how much of it is 256 B or less and therefore internal, is unknown. runtime.memory_statistics() only reports logical managed and binary bytes.
- Policy decision for the user: keep small VM allocations in fast internal RAM (current behaviour, which fills internal RAM to near zero at peaks in Music), or move them to PSRAM with a custom allocator or a lower ALWAYSINTERNAL limit, at a speed cost.

## Verification

### Confirmed

- Static internal RAM 167,243 B = .iram0.vectors 1,028 + .iram0.text 103,611 + .dram0.data 20,844 + .dram0.bss 41,760 (I re-ran xtensa-esp32s3-elf-size -A firmware.elf). .dram0.dummy is 88,320 B. IRAM starts at 0x40374000, so the 16 KiB IRAM-only region is full. Note: the summary's '104,704 + 62,604' adds up to 167,308 because it counts the 65 B .iram0.text_end that the 167,243 figure leaves out.
- The internal heap after boot is about 315,992 B (computed): 0x3FCACD90 to 0x3FCF0000 = 275,056, plus SRAM2 0x3FCF0000+0x8000 = 32,768 (memory_layout.c:96-98, DATA_CACHE_32KB), plus RTC fast 8,168. The ROM-stack region is reclaimed in main_task (memory_layout.c:95; app_startup.c:171). TLSF metadata is not subtracted.
- The 190,901 B 'remain' figure stops at the linker's dram0_0_seg end, 0x3FCDB700 (memory.ld.in:31-35).
- The 128 KiB reserve pool is carved out after the main-task stack and before app_main (app_startup.c:171-181). Its caps are {0, DMA|INTERNAL, 8BIT|32BIT} with no MALLOC_CAP_DEFAULT (esp_psram.c:518), so malloc() never uses it. It sits at priority 1, after DIRAM at priority 0 (heap_caps_base.c allocation loop).
- heap_caps_malloc_default: requests of 256 B or less go to DEFAULT|INTERNAL first and requests over 256 B go to DEFAULT|SPIRAM first, each falling back to plain DEFAULT (heap_caps.c:107-125). The firmware has no Rust #[global_allocator].
- The main task stack is 65,536 + 512 = 66,048 B (esp_task.h, NEWLIB_NANO_FORMAT unset). app_main calls uvm_firmware_main, so the VM owner runs on this stack (uvm_platform.c:644-657, esp32s3/src/lib.rs:1765). Music's 36,180 B minimum free means 29,868 B used.
- Biggest static objects, re-measured with nm -S: resources 7,936; wifi_events 4,096; g_cnxMgr 3,880; jobs 3,328; display task_stack 3,072; port_IntStack 3,072; s_wifi_nvs 1,308; dns_table and dns_queries 1,184 each; queue_items 768. JOBS/RESOURCES are 32 and resource_t embeds esp_tls_cfg_t plus esp_tls_cfg_server_t (uvm_network.c:68-69, 79-106).
- The Wi-Fi/PHY total of 40,462 B and the per-archive numbers match the map parse. application.o has no .data/.bss (size -A shows only text/rodata). libuvm_esp32s3.a uses 270 B.
- Wi-Fi static RX 16 and static TX 16 x ~1,600 B = 51,200 B of internal DMA. Static TX is forced when PSRAM is on (wifi.rst:3754-3781). The blob's _malloc_internal/_calloc_internal use DMA|INTERNAL (esp_adapter.c:417-426, 722-725), so they can use the reserve pool. wifi_malloc prefers PSRAM (esp_adapter.c:71-104).
- Explicit internal allocations: LCD transfer buffer 320x32x2 = 20,480 (DMA|INTERNAL, uvm_platform.c:510-512); display stage 153,664 (SPIRAM, uvm_platform.c:516-517); I2S rings 4 x 1,024 frames x 2 B = 8,192 per direction (uvm_audio_es8311.c:117-124); net worker stacks 6,144 each, up to 4 (uvm_network_memory.h:7-8); audio worker 6,144; touch worker 4,096. FreeRTOS objects use INTERNAL|8BIT (heap_idf.c:43-56).
- mbedTLS EXTERNAL_MEM_ALLOC uses heap_caps_calloc(SPIRAM|8BIT) with no fallback (esp_mem.c:14-20). IN content 16,384 and OUT 4,096. Dynamic buffers are off.
- The USB-JTAG TX ring is 4,096 B via xRingbufferCreate, which calls malloc, so it goes to PSRAM (usb_serial_jtag.c:185; ringbuf.c:943-944).
- LVGL uses LV_STDLIB_CLIB malloc (lv_conf.h:23). The RGB565 draw buffer is 320x32x2 = 20,480 via plain malloc, so PSRAM (uvm_lvgl.c:119-120; esp32s3/src/lib.rs:1174 sets RGB565). The face canvas is 240x160x4 = 153,600 via calloc, so PSRAM, plus a transient mask of the same size (uvm_canvas2d.inc:53, 224).
- Voice-assistant buffers: RING_BYTES 524,288 (live.ts:35); MESSAGE_LIMIT 524,288 (live.ts:33) with doubling growth, so the old and new buffers coexist briefly (client.ts:290-297); scratch 24,576 (SLICE 32,768 x 3/4); ENVELOPE_CHUNKS 8,192 (voice.ts:60).
- application.uvm is borrowed through include_bytes! (application.rs:1197-1198).
- The Music figures are quoted correctly from docs/native-pipeline-optimization.md:119-124: idle free 109,431 B; playback minimum 851 vs 363 B.

### Corrections (these override the findings)

1. **Claim:** Music's measured idle 'internal free' of 109,431 B 'matches' the computed ~120 KB left over, and 363-851 B minimum means internal RAM runs out at peaks.
   **Correction:** The measured figures cannot be compared with 'what malloc() has left'. uvm_memory_profile and the network diagnostics query MALLOC_CAP_INTERNAL|MALLOC_CAP_8BIT. heap_caps_match ORs a heap's caps across all priorities, so the 128 KiB reserve pool (DMA|INTERNAL + 8BIT|32BIT) is included. The 109,431 B can therefore contain up to 128 KiB of pool space that VM, LVGL and other ≤256-B mallocs can never use. heap_caps_get_minimum_free_size adds up each heap's own historical minimum, which can occur at different times. It shows that each internal heap, including the pool, dropped near zero at some point. It does not show one moment of exhaustion. The default DIRAM heap filling up is expected under ALWAYSINTERNAL=256: ≤256-B mallocs then spill silently to PSRAM, which is slower but does not fail. The allocations that can actually fail are explicit INTERNAL/DMA ones: task stacks, Wi-Fi internals, I2S/LCD DMA, FreeRTOS queues. To measure malloc-usable internal RAM, query MALLOC_CAP_DEFAULT|MALLOC_CAP_INTERNAL, which excludes the pool. Query the pool separately. The playback free of 5,667/4,859 B (same doc) shows that during Music playback the pool itself was almost used up by explicit internal allocations.
   **Evidence:** platforms/esp32s3/main/uvm_platform.c:110-112 and uvm_network.c:158-163 (INTERNAL|8BIT queries); .cache/esp/esp-idf/components/heap/heap_caps.c:73-76 (heap_caps_match uses get_all_caps), :277-299 (free and minimum are per-heap sums); heap_private.h:49-65 (get_ored_caps); esp_psram/system_layer/esp_psram.c:518 (pool caps); heap_caps.c:118-122 (fallback to PSRAM); docs/native-pipeline-optimization.md:120-122 (playback free 5,667/4,859)

2. **Claim:** Turning WIFI_IRAM_OPT/RX_IRAM_OPT off saves 'more than 10 KB / more than 17 KB per Kconfig'.
   **Correction:** Measured in this build's map, these options keep only 17,420 B in IRAM in total. ESP_WIFI_IRAM_OPT controls .wifi0iram = 7,111 B. ESP_WIFI_RX_IRAM_OPT controls .wifirxiram 3,364 B plus .wifislprxiram 6,945 B (SLP_IRAM_OPT is off) = 10,309 B. The Kconfig numbers are generic, and the two together are not 27+ KB here.
   **Evidence:** Scratch parser `<scratch>/size-questions/review/wifiiram.py` over build/uvm_firmware.map gives {'wifi0iram': 7111, 'wifirxiram': 3364, 'wifislprxiram': 6945}; esp_wifi/linker.lf [mapping:pp]/[mapping:net80211] conditions; sdkconfig:1303 '# CONFIG_ESP_WIFI_SLP_IRAM_OPT is not set'

3. **Claim:** Cut Wi-Fi static RX buffers from 16 to 10 to save 9,600 B.
   **Correction:** This goes against IDF guidance for this configuration. With PSRAM-first Wi-Fi allocation, IDF says the RX BA window 'default and minimum value should be 16', and recommends static RX ≥ RX_BA_WIN (16 here). Going to 10 means also lowering the BA window, at a throughput and AP-compatibility cost, and should be benchmarked. Reducing static TX (16 to 8, 12,800 B) has no such stated minimum. It is still a throughput trade-off and needs a measurement on the streaming upload.
   **Evidence:** .cache/esp/esp-idf/components/esp_wifi/Kconfig:36-39 (static RX ≥ RX_BA_WIN), :200-213 (BA window min 16 with SPIRAM_TRY_ALLOCATE_WIFI_LWIP); sdkconfig:1288 CONFIG_ESP_WIFI_RX_BA_WIN=16

4. **Claim:** Measure the main-stack high-water mark, then cut the stack from 64 KiB to about 40-48 KiB (saving 16-24 KiB).
   **Correction:** One measured high-water mark does not justify the cut. The project's own rule says 'measurements alone do not prove the worst case or automatically shrink an allocation'. Thread stacks are already sized from LLVM .stack_sizes with managed depth 32 plus reserves (tools/firmware-thread-stacks.mjs). The main/owner stack needs the same analysis, plus C stack usage for LVGL/ThorVG/TinyTTF. The value is also pinned by tests and docs: changing it means updating tests/firmware-validation.test.mjs:50 and :69 and three doc statements.
   **Evidence:** docs/thread-guide.md:286-294, :329-331; tools/firmware-thread-stacks.mjs:30-58, :156; tests/firmware-validation.test.mjs:50, :69; docs/firmware-guide.md:556; platforms/esp32s3/README.md:123; sdkconfig.network.defaults:3

5. **Claim:** The parsed package costs an unmeasured amount of heap (application.uvm 'costs no RAM to hold').
   **Correction:** Most of it can be estimated, and part of it sits in internal RAM. The fixed loader makes owned Strings. Each of the 832 non-empty string constants (12,695 B payload) becomes its own malloc via Reader::string, and each of the 277 function names is cloned again (3,289 B payload). All are ≤256 B, so they go to internal DIRAM. With TLSF's 4 B header and 12 B minimum block, that is about 19,356 + 5,244 = 24,600 B of internal RAM held for the whole run (estimate). The 1,001-entry Vec&lt;Value> (about 16 KiB, built by push-doubling) goes to PSRAM. Value::String is an owned String, so every load or copy of a string constant at run time allocates again: ≤256 B in internal RAM, more in PSRAM.
   **Evidence:** runtime/src/lib.rs:623-629 (Reader::string returns String), :1113-1188 (constants.push), :1205-1250 (function name = constant_string clone), :141 (Value::String(String)); scratch `<scratch>/size-questions/review/strblocks.mjs` -> {strings 833, payload 12695, internalBlockBytes 19356}; review/fnnames.mjs -> {namePayload 3289, nameBlockBytes 5244}

6. **Claim:** IDF task stacks include IPC 2 x 1,280(+512).
   **Correction:** IPC_STACK_SIZE is CONFIG_ESP_IPC_TASK_STACK_SIZE with no TASK_EXTRA, plus 0x100 only when optimization is NONE, so 2 x 1,280 = 2,560 B. IDF system stacks total about 18.2 KB, not 19 KB. This is a minor correction.
   **Evidence:** .cache/esp/esp-idf/components/esp_system/esp_ipc.c:26-30, :114

### Missed by the report

- The source code itself documents internal-RAM pressure. uvm_audio_es8311.c:151-155 says that after Wi-Fi initialization 'a new 8 KiB TX ring fails with ESP_ERR_NO_MEM', which is why the TX ring is reserved at boot. The voice-assistant's 8,192 B I2S RX ring is still allocated on first capture (uvm_audio_es8311.c:226-228), and that happens after Wi-Fi is up. It is one of the run-time explicit internal DMA allocations at risk, along with extra 6 KiB net-worker stacks (uvm_network.c:930-951 logs 'worker expansion failure') and transient hardware-AES DMA descriptors (mbedtls/port/aes/dma/esp_aes_dma_core.c:1042, 1220; MBEDTLS_HARDWARE_AES=y).
- Every network build, production included, already prints internal free/largest/minimum, DMA free, PSRAM free and worker stack headroom before and after esp_wifi_init (uvm_network.c:492-500). The Wi-Fi init cost can be measured from an ordinary production console log. Only the main-stack high-water mark needs a --profile/--test-mode 'profile' build. These lines also use INTERNAL|8BIT, so they include the reserve pool.
- There is a project precedent for moving small objects to PSRAM: sdkconfig.threading.defaults sets CONFIG_SPIRAM_MALLOC_ALWAYSINTERNAL=0, so all ordinary allocations prefer PSRAM, 'keeping managed metadata and buffers from consuming the internal heap needed for contiguous stacks' (docs/thread-guide.md:299-307; tests/firmware-validation.test.mjs:62-69). Option (f) would extend an existing, tested policy rather than invent one. The speed cost still applies, as does the PSRAM-atomics lock for Arc (thread-guide.md:313-318).
- CONFIG_FREERTOS_TASK_CREATE_ALLOW_EXT_MEM=y is already enabled (sdkconfig:1396). xTaskCreateWithCaps could put SilicTS worker stacks (net 6-24 KiB, audio 6 KiB, touch 4 KiB) in PSRAM, as long as those tasks never run flash or cache-disabling operations. Their stacks would be slower, and the project currently chooses not to move stacks (thread-guide.md:306-307).
- Data-cache size is another lever. With 32 KiB D-cache, SRAM2 contributes 32 KiB of DRAM heap. A 16 KiB D-cache adds another 16 KiB region (memory_layout.c:96-101), at the cost of a higher PSRAM miss rate for a design that keeps every buffer over 256 B in PSRAM.
- The Canvas2D command store goes to PSRAM and is missing from the PSRAM list. main.tsx:18 sets capacity={1024}, and Command is 44 B, so 1,024 x 44 = 45,056 B is reserved at acquire, capped at 128 KiB (runtime/src/canvas.rs:12-13, 27-32, 375-387). The LVGL side also builds a per-frame Vec copy of up to that size (platforms/lvgl/src/canvas.rs:69).
- The base (non-network) defaults are different: ALWAYSINTERNAL=16384 and RESERVE_INTERNAL=65536 (sdkconfig.defaults:13-14). Conclusions here apply only to network/thread builds. Other examples' RAM behaviour differs.
- docs/native-pipeline-optimization.md:130-132 also reports that Music's internal free fell from about 109 KB at idle to about 82.9 KB after reset. The report left this out. It points to about 26 KB of internal allocations that persist across application reset, for example the Wi-Fi stack and network/audio worker state kept for the next mount, which matters for long runs with repeated GPT-Live calls.
