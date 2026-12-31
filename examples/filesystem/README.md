# Persistent filesystem example

`src/main.ts` mounts the selected board's `flash` drive, updates a persistent run counter, writes and reads four binary bytes, and lists the example directory. It uses `@silicts/fs/promises`, with the same exports available from `@silicts/fs`.

The Hosyond board defines a FAT filesystem in its flash `storage` partition. The desktop profile defines a private host directory. This example needs no display or networking.

## ESP32-S3

Prepare the firmware toolchain as described in the [main README](../../readme.md). Build the example for the connected Hosyond board:

```powershell
node tools/silicts.mjs build examples/filesystem/src/main.ts --target hosyond-esp32s3-2.8cap -o out/filesystem.uvm
node tools/silicts.mjs firmware out/filesystem.uvm -o out/filesystem-device --console usb
npm run upload:binary -- --directory out/filesystem-device --port COM46
```

For a **new, blank storage partition**, first build and upload `examples/filesystem/src/format.ts` using the same commands and output paths. Running that program erases the entire `flash` filesystem. Then rebuild and upload `src/main.ts`. Do not keep the formatter installed: it formats again on each boot. `src/main.ts` never formats automatically, including after mount failure.

Subsequent uploads of the normal example preserve the storage partition when its layout stays unchanged. Uploads contain the firmware images, without an automatically generated filesystem image. Erasing the whole chip or changing the partition layout can lose stored files.

Expected first-run output includes:

```text
Persistent runs: 1
Binary bytes: 004180ff
File size: 4 bytes; regular file: true
Filesystem example complete
```

After reset, the counter increases. The example owns only `/flash/silicts-example`; normal runs leave other files alone. The separate formatter erases all files on `flash`.

## Desktop simulation

Prepare the private simulator volume once by building the explicit formatter to the **same package path** that the normal example will use:

```powershell
node tools/silicts.mjs build examples/filesystem/src/format.ts --target desktop -o out/filesystem-desktop.uvm
node tools/silicts.mjs run out/filesystem-desktop.uvm --headless
```

Exit the formatter after its completion message, then:

```powershell
npm run sim:filesystem
```

Storage persists in `out/filesystem-desktop.uvm.storage/flash`. A native desktop AOT executable uses its own `<executable>.storage` directory. Keeping the same package/executable path keeps the same simulator volume. Simulated SD/eMMC drives are also private directories; simulation does not access physical disks or removable drives.

See the [filesystem guide](../../docs/filesystem-guide.md) for board drives, bounded file streaming, error handling, and current limits.
