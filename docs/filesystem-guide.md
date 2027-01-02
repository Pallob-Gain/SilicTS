# Filesystems and board storage

SilicTS provides an asynchronous, Node-inspired filesystem API from `@silicts/fs` or `@silicts/fs/promises`. Public helpers are executable TypeScript modules. Trusted native bindings perform bounded storage operations on a host worker or the ESP32 storage worker; completion resumes the application on its runtime owner. Calling an async function does not create an application thread.

`stat()` and `readdir()` now use typed native metadata replies instead of internal JSON strings. Their public `Stats` and `string[]` results, path checks, entry limits and cancellation behavior are unchanged. Workers return bounded owned fields; only the runtime owner constructs managed values. The version 1 JSON imports were removed with [UVM37](spec/package-v37.md#native-bindings-shipped-with-v37); rebuild older packages. The [native reply contract](native-async-guide.md#typed-metadata-replies) describes validation and quota accounting.

ESP32 starts one filesystem worker lazily, with a 6 KiB stack. It sleeps between jobs and is reused across application resets; each reset still closes the application's file and directory handles and unmounts its volumes. There is no new worker for each asynchronous call.

```ts
import * as fs from '@silicts/fs/promises';

await fs.mount('flash');
try {
	await fs.mkdir('/flash/settings', { recursive: true });
	await fs.writeFile('/flash/settings/name.txt', 'SilicTS');
	console.log(await fs.readFile('/flash/settings/name.txt', 'utf8'));
} finally {
	await fs.unmount('flash');
}
```

For an ES3C28P microSD card, use **FAT32**. A single primary partition on
an MBR disk is a simple setup. The current ESP-IDF FatFs configuration
disables exFAT. Back up the card before formatting it on a computer.
The ES3C28P board calls the slot `sd`.

```ts
import * as fs from '@silicts/fs/promises';

await fs.mount('sd');
try {
    console.log(await fs.readdir('/sd'));
} finally {
    await fs.unmount('sd');
}
```

Volumes must already be formatted. Mounting never formats a device after failure. `format('flash')` is a separate, destructive operation allowed only while the volume is unmounted; on ESP32 it supports flash FAT volumes, not SD cards or eMMC. The simulator can explicitly clear its private drive directories. The [filesystem example](../examples/filesystem/README.md) provides a separate first-time formatter.

## Board drives and optional firmware support

Storage is described alongside the board's other hardware. For example, the Hosyond profile declares:

```ts
drives: {
	flash: {
		type: 'flash', filesystem: 'fatfs',
		partition: { label: 'storage', offset: 0x800000, size: 0x200000 },
	},
	sd: {
		type: 'sdcard', filesystem: 'fatfs',
		connection: {
			kind: 'sdmmc', port: 1, width: 4, frequencyHz: 20000000,
			pins: { clk: 38, cmd: 40, d0: 39, d1: 41, d2: 48, d3: 47 },
		},
	},
}
```

`sdcard` also accepts an SPI connection with `port`, `frequencyHz`, and `pins: { sck, mosi, miso, cs }`. `emmc` uses an SDMMC connection. SDMMC supports 1-, 4-, or 8-bit wiring as permitted by the drive type and target. The desktop profile uses `{ type: 'directory', filesystem: 'host' }`. Drive names are 1–16 lowercase ASCII characters, beginning with a letter; subsequent characters can also be digits, `_`, or `-`.

Definitions are passive until a reachable filesystem native call activates storage support. An unused import adds no filesystem native bindings or storage metadata. Ordinary SDK class initialization can still select the object-support package format; this does not enable storage. Active filesystem packages use UVM21 and carry the selected board's drive declarations. The build validates storage pins/controllers and flash partition bounds/conflicts. Firmware selects FATFS, wear levelling and SD dependencies from those verified declarations. A display-only or networking-only application does not gain filesystem firmware dependencies from the presence of drives in its board profile.

The present implementation includes all declared drives once filesystem support is reachable. It does not yet eliminate individual unused drives based on string-valued `mount()` calls. Only mounting opens the hardware device. Adding flash storage to an existing board requires choosing a non-overlapping partition layout; the build does not move existing data automatically.

ESP-IDF's FATFS component has transitive SD and wear-levelling dependencies even for a flash-only build. Adapter compile guards and linker elimination remove unused paths; dependency selection does not mean every unused FATFS subcomponent is excluded from compilation.

Existing flash content must be a compatible ESP-IDF FATFS volume with wear levelling. SPIFFS, LittleFS and raw FAT flash images are not interchangeable with that layout. This version does not add drivers for those other filesystems. The current firmware/assets layouts occupy the first 8 MiB; new flash volumes use the remaining space on a 16 MiB board, while the 8 MiB reference profile can use external SD/eMMC storage.

## API

All operations return Promises. Paths begin with their drive name, such as `/flash/settings/name.txt` or `/sd/records.csv`.

| Operation | Behavior |
| --- | --- |
| `mount(name)` / `unmount(name)` | Open or close a declared volume. Close file and directory handles before unmounting. |
| `format(name)` | Explicitly erase and prepare an unmounted supported volume. |
| `open(path, flags = 'r')` | Return an owned `FileHandle`. |
| `readFile(path)` | Return a `Buffer`, up to 64 KiB. |
| `readFile(path, 'utf8')` | Return decoded UTF-8 text, up to 64 KiB of file bytes. |
| `writeFile(path, stringOrBuffer)` | Create or truncate, write, sync and close; input up to 64 KiB. |
| `appendFile(path, stringOrBuffer)` | Create or append, sync and close; input up to 64 KiB. |
| `stat(path)` | Return `size`, `mtimeMs`, `isFile()` and `isDirectory()`. |
| `opendir(path)` | Open a live `Dir` cursor for a directory of any size the drive supports. |
| `readdir(path)` | Return up to 64 child names at once. Oversized listings reject. |
| `mkdir(path, { recursive: true })` | Create parent directories; existing directories are accepted. |
| `mkdir(path)` | Create one directory; an existing entry rejects. |
| `unlink(path)` | Remove a file. |
| `rmdir(path)` | Remove an empty directory. |
| `rename(from, to)` | Rename within one volume; an existing destination rejects with `EEXIST`. |

Open flags are `r`, `r+`, `w`, `w+`, `a`, `a+`, `wx`, `wx+`, `ax`, and `ax+`. `w` truncates an existing file, `a` appends, `+` allows reading and writing, and `x` requires a new file. This is a bounded subset of Node's API: it does not provide numeric file descriptors, callbacks, synchronous I/O, Node streams, file watchers, symbolic links, permissions management, or arbitrary encoding/options objects. Rename deliberately does not replace an existing destination, so its behavior is consistent across host filesystems and FAT.

## Reading large directories

After mounting the drive, use `opendir` to walk a directory in filesystem
order. Each `Dirent` has a `name`, `isFile()` and `isDirectory()`. The
worker reads entries as requested. It skips `.` and `..` and keeps no list
of names. The loop closes the cursor at the end, on `break`, or on an error.

```ts
import * as fs from '@silicts/fs/promises';

const dir = await fs.opendir('/sd/music');
for await (const entry of dir) {
	if (entry.isFile() && entry.name.toLowerCase().endsWith('.mp3')) {
		console.log(entry.name);
		break;
	}
}
```

For a list or grid, request up to 16 entries per worker call. Each read
continues at the previous position. Use `finally` to release a manually
operated cursor even if rendering or reading fails.

```ts
const folder = await fs.opendir('/sd/music');
try {
	const page = await folder.readBatch(8);
	for (const item of page) console.log(item.name);
} finally {
	await folder.close();
}
```

`read()` returns one entry or `null`. `readBatch(n)` accepts 1 through 16
and returns an empty array at the end. Await each operation before issuing
another on the same handle. Overlapping operations reject with `EBUSY`.
Repeated `close()` calls are safe. A directory is live, so changes on disk
may affect order or positions. Reopen it to restart from the beginning.
The [Music example](../examples/music/src/directory.ts) shows how to browse
forward and revisit earlier pages with bounded memory.

## Bounded reads and writes

Use `FileHandle` for files larger than the whole-file helper limit:

```ts
const file = await fs.open('/sd/records.csv', 'r');
try {
	while (true) {
		const bytes = await file.read(4096);
		if (bytes.length === 0) break; // EOF
		console.log('Read bytes:', bytes.length);
	}
} finally {
	await file.close();
}
```

`file.read(maximum = 4096, position?)` accepts an integer maximum from 1 to 4096 and returns at most that many bytes. `file.write(stringOrBuffer, position?)` accepts at most 4096 bytes and returns the number written; callers should handle partial writes. `file.sync()` flushes file data, and `file.close()` releases the capability. Repeated SDK `close()` calls are harmless. A file handle permits one outstanding operation; await it before another read, write, sync, or close. Aliases share the SDK handle's busy check; native providers independently validate capabilities and serialize their worker jobs.

Omitting `position` advances the current file offset. Explicit nonnegative integer positions leave that offset unchanged. Positioned writes on append handles reject instead of depending on platform-specific append behavior. Write inputs are copied before submission, so mutating a source `Buffer` afterward cannot change queued bytes. Reads return owned mutable buffers.

Current bounds are:

| Resource | Limit |
| --- | --- |
| Native read/write chunk | 4 KiB |
| Whole-file helper input/output | 64 KiB |
| Read-only file length and position (open flag `r`) | 2,147,483,647 bytes maximum (signed 32-bit offset). Read in chunks of up to 4,096 bytes. |
| Writable file length and position (including `r+`) | 16 MiB maximum. Opening an oversized file for writing fails before truncation. |
| Open files and directories combined | 8 per application filesystem provider |
| Simulator volume quota for writes | 64 MiB |
| `readdir` listing | 64 names, with a 16 KiB reply budget on ESP32 |
| `Dir.readBatch` | 1–16 entries requested per call, no cumulative listing cap |
| UTF-8 path / component | 256 bytes / 128 bytes |

For large media, use `await fs.open(path, 'r')` and read individual chunks. A read at the end returns an empty buffer. In the simulator you can place a larger file directly in the mounted volume's backing folder. Keep that volume for streaming because the simulator's existing write and format checks reject volumes containing files larger than 16 MiB.

Whole-file reads use a bounded 64 KiB scratch buffer and compact the result for small files; they are conveniences, not streaming APIs. FAT timestamp precision and clock availability depend on the device; `mtimeMs` is metadata, not a monotonic timer. Directory ordering is unspecified, and file-name case behavior follows the underlying filesystem.

## Select folders in the desktop simulator

Use the **Storage** tab to map a folder on this computer to a drive in a compiled app. Each declared drive has its own selection. If the tab lists no drives, check that the board defines storage and the app calls a filesystem API.

For an app that reads `/sd/music/song.mp3`, create a dedicated folder such as `D:\SimCard` and place the file at `D:\SimCard\music\song.mp3`.

1. Under `/sd`, click **Choose folder…** and select `D:\SimCard`. Select the parent of `music` so the app sees the expected directory layout.
2. Choose **Read only** for playback or browsing. **Allow changes** lets the app create, overwrite and delete host files, including files in subfolders. Use a dedicated test folder.
3. Click **Reset** in the console bar. The app still needs to call `await fs.mount('sd')`. The selected folder acts as the drive root, so it needs no formatting.

Repeat for flash, eMMC or other declared drives. Keep folders separate from one another and from the simulator's private storage. The running app keeps its old folders until reset. To revert a selection, click **Use default**, then **Reset**. Files stay where they are.

The simulator saves selections in your user profile for this package path, board revision and drive configuration. A rebuild at the same location can reuse them. Smoke tests, screenshot runs and the headless runtime ignore these permissions. If a selected folder is missing, mounting fails and the simulator leaves the private drive untouched. Attempts to write to read-only folders return `EROFS`, and formatting a selected folder is always denied.

## Paths, errors and lifecycle

Only canonical absolute paths are accepted. Root volumes use `/flash`, not `/flash/`. Empty components, `.`, `..`, backslashes, colons, control characters, FAT-reserved characters (`?*<>|"`), trailing spaces/dots, and Windows device names such as `CON` or `COM1.txt` are rejected. Native checks repeat SDK validation. Desktop storage defaults to `<package>.storage/<drive>` or `<executable>.storage/<drive>`. Whether using a default or selected folder, the filesystem confines each drive to its own root and rejects links and unsupported special files.

Expected I/O failures reject with a source `FsError` that exposes `name`, `code`, `message`, and `toString()`. Use the code rather than matching a platform's text:

```ts
try {
	console.log(await fs.readFile('/flash/optional.txt', 'utf8'));
} catch (error) {
	if (error instanceof fs.FsError && error.code === 'ENOENT') {
		console.log('No saved file yet');
	} else {
		throw error;
	}
}
```

`FsError` is an ordinary SilicTS source class, not a built-in `Error` subclass. Common codes include `ENOENT`, `EEXIST`, `ENODEV`, `EBUSY`, `EBADF`, `EINVAL`, `EFBIG`, `ENAMETOOLONG`, `ENOSPC`, `ENOTEMPTY`, `EXDEV`, and `EOVERFLOW`. Fatal VM traps still follow the runtime's separate panic policy.

Reset/disposal cancels outstanding work, invalidates old capabilities, closes file and directory handles, and unmounts volumes. Saved data remains unless explicitly overwritten, deleted, or formatted. Cancellation cannot roll back a write that the storage driver already completed. `writeFile()` is not an atomic transaction; applications needing recoverable settings should write separate versioned files, sync them, and define recovery for their chosen filesystem. Desktop tests verify logic and confinement; SD/eMMC electrical compatibility and power-loss behavior need physical testing.
