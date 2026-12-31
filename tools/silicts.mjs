#!/usr/bin/env node
// SilicTS tooling for uVM packages. Project license not yet selected; see README.md.
import { mkdir, stat, lstat, open, link, unlink, rename } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { dirname, resolve, basename, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { requireCurrentPackage, TYPED_AOT_ABI_VERSION } from "./aot-lowering.mjs";
import { parseAot, buildAot } from "./aot.mjs";
import { validateSourceMap } from "./aot-debug.mjs";
import { FrameReader } from "./protocol.mjs";
import { rendererEnvironment } from "./development-cargo.mjs";
import { CURRENT_PACKAGE_VERSION } from "../compiler/opcodes.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function help() {
	console.log(`SilicTS embedded application tools

  node tools/silicts.mjs targets
  node tools/silicts.mjs build SOURCE.ts [--target PROFILE] [--assets embedded|external] [--public-dir DIR] [--no-prune] [--package-version ${CURRENT_PACKAGE_VERSION}] [--warning CATEGORY=warn|error|off] [--warnings-as-errors] [-o OUTPUT.uvm]
  node tools/silicts.mjs aot PACKAGE.uvm [-o OUTPUT.exe] [--clang PATH] [--opt 0|1|2|3|s|z] [--emit-ir OUTPUT.ll] [--fixed-shape]
                         [--integer-loops on|off] [--loop-report OUTPUT.json]
  node tools/silicts.mjs firmware PACKAGE.uvm [--target PROFILE] [-o DIRECTORY] [--mode aot|vm] [--console uart|usb|none] [--setup]
                         [--opt 0|1|2|3|s|z] [--profile] [--test-mode] [--integer-loops on|off]
                         [--performance-profile baseline|speed] [--icache 16k|32k] [--panic-sites device|host]
                         [--async-hot-path flash|iram] [--hardware-loops on|off] [--flash-lists on|off]
                         [--core-debug-level none|error|warn|info|debug|verbose]
                         [--h264-decoder esp-h264|openh264]
                         [--cpu-frequency highest|80|160|240] [--usb-dfu-on-boot enable|disable]
  node tools/silicts.mjs add arduino TFT_eSPI
  node tools/silicts.mjs add driver PATH_TO_DRIVER_DIRECTORY
  node tools/silicts.mjs bind HEADER.h --name NAME --source IMPLEMENTATION.cpp [--target host|esp32s3 ...] [--abi 1|2] [--sync-callback NAME ...] [--sdk]
  node tools/silicts.mjs inspect PACKAGE.uvm [--runtime EXECUTABLE]
  node tools/silicts.mjs debug FIRMWARE_DIRECTORY --trace SERIAL_LOG
                         [--function ID_OR_NAME --pc PC] [0xADDRESS ...]
  node tools/silicts.mjs run PACKAGE.uvm [--headless | --gui] [--click WIDGET_ID ...]
                         [--budget INSTRUCTIONS] [--unchecked-types] [--typed-debug] [--runtime EXECUTABLE] [--simulator EXECUTABLE]
                         [--hardware esp32s3|desktop] [--display WIDTHxHEIGHT]
                         [--asset-cache-mib 1..64]
                         [--audio system|silent] [--audio-input DEVICE] [--audio-output DEVICE]
                         [--serial UART1=auto|pty|COM11:COM12|tcp:9001 ...] [--smoke-test]
  node tools/silicts.mjs run --list-audio-devices [--simulator EXECUTABLE]

build compiles a main.ts entry and imported TSX to typed UVM${CURRENT_PACKAGE_VERSION}. The target defaults to desktop.
Unused classes and members are removed when whole-program type flow proves them unreachable.
--package-version can pin the current format. Rebuild older packages from source.
--warning overrides one numeric warning category. Repeat it for other categories.
--warnings-as-errors rejects builds with enabled numeric warnings.
--typed-debug checks retained owner counts after disposal in --headless mode.
--unchecked-types skips interpreter register checks for profiling. Package verification always runs.
--no-prune retains classes, members and module values for diagnosing a suspected pruning fault.
aot compiles verified bytecode through LLVM 20 to a host executable with the same headless protocol.
AOT uses ABI v${TYPED_AOT_ABI_VERSION}.
AOT and firmware builds version proven integer loop nests in fast bodies; --integer-loops off (or UVM_AOT_INTEGER_LOOPS=0)
keeps their binary64 loops for A/B comparison, and --loop-report (with --fixed-shape) writes the per-function coverage report.
Native executables accept --inspect, --typed-debug, --budget N, and --benchmark N [--command "click ID"].
Execution has no instruction cap by default; --budget opts into a finite per-command limit.
firmware links ESP-IDF firmware for the package's board; --target, if supplied, must match it.
Firmware --console defaults to uart (UART0, 115200 baud); usb selects native USB Serial/JTAG.
--console none disables application console I/O. Builds never flash a connected device.
Firmware defaults: core debug level info, highest supported CPU frequency (ESP32-S3: 240 MHz), USB DFU disabled.
Firmware --opt selects application LLVM optimization (default 2); s/z favor smaller code.
Firmware --performance-profile speed selects a 32 KiB instruction cache, heap -O2 and Rust opt-level 2.
The baseline profile keeps 16 KiB and size optimization. --icache overrides either cache choice.
Firmware puts the ready await path into internal RAM when enough stays free. --async-hot-path flash|iram fixes the place (AOT only).
Firmware --hardware-loops on uses Xtensa loop instructions in the application object (AOT only, default off).
Firmware --flash-lists on keeps constant numeric lists that nothing can change in flash (AOT only, default off).
Firmware --profile enables optional function timing; console profile reports timings, memory and stack.
Firmware --panic-sites host emits compact fatal typed trap IDs for debug --trace (AOT only, default device).
Firmware --test-mode adds console snapshot, click, change, input, touch and serial commands for automated
board tests. Production firmware reads no console input; only --test-mode, --profile and
UVM_TOUCH_PROFILE=1 builds accept reset, dispose and reboot.
build writes a package-hashed .uvm.map.json sidecar; firmware retains TS line metadata in its ELF.
USB DFU enables an OTG runtime interface for host-requested ROM DFU reboot; use UART or no console.
add installs a pinned native library and generates its supported TypeScript/C++ bindings.
bind generates exact-width ABI2 C/C++ bindings; targets default to host. Use --abi 1 for legacy Number signatures. Repeat --target for fixed-width portable libraries.
bind --sync-callback NAME opts a free ABI2 export into a same-thread synchronous i32 callback.
Repeat for each export. Use a final function pointer or a callback/context pair. Both are borrowed only during the call.
bind --sdk binds a std module's library in place beside its header under sdk/ (names start with silicts-, which projects cannot use).
--assets embedded is the default; external writes image and font sidecars beside the package in assets/.
--public-dir adds raw web resources at their relative URL paths; --assets also selects their storage.
run opens the native Rust GTK4 simulator; display-free apps without UARTs run without a window.
--gui opens the simulator hardware panel even for an application without a display.
--headless prints JSON snapshots. inspect validates and describes a package without running startup.
run and inspect use the current directory's native libraries (bind/add) plus SDK native libraries.
A package importing any of them makes run compile and link those libraries for this computer with LLVM
Clang 20 into one shared library, cached under .cache/native-host/, which the runtime or simulator loads.
Headless runs keep running while timers or ready Promise jobs remain; Ctrl+C stops the process.
UART applications default to native OS serial: a PTY on Linux, or a setup-required state on Windows.
--serial UART1=COM11:COM12 opens COM11 for the simulator; open COM12 in your serial monitor.
Windows needs an installed virtual COM pair; choose an existing pair in the Serial inspector.
Bare COM11 remains an explicit legacy mapping with an unknown monitor-side port.
TCP is opt-in with --serial UART1=tcp:9001 (tcp:0 selects an available local network port).
build --target accepts a board ID or JSON file path; firmware uses the frozen package configuration.
add driver installs a local native driver package with its source identity; drivers are selected at build time.
bind --target declares native-library availability.
--hardware/--display are graphical preview options.
--asset-cache-mib bounds decoded image pixels retained by the native GUI (default 4 MiB).
Simulator audio defaults to system devices; --audio silent disables host capture/playback.
--audio-input/--audio-output select default, input:N/output:N, or an exact device name.
--list-audio-devices lists current computer endpoints without loading a package.
Audio selection is simulator-only and does not change .uvm packages or MCU firmware.
The simulator also provides hardware, display preset, custom size, and Rotate controls.
--smoke-test runs a hidden native window test and closes automatically; it never selects TCP implicitly.
UVM_SIMULATOR or --simulator selects a prebuilt native GUI; GTK4 is required, Python is not.
UVM_RUNTIME or --runtime selects a prebuilt VM for headless execution and package inspection.
Without a prebuilt executable override, the corresponding Rust host is built with Cargo.
The legacy node tools/uvm.mjs entry point remains supported; packages keep the .uvm extension.
`);
}

function parse(argv) {
	const [command, ...rest] = argv;
	if (!command || command === "--help" || command === "-h") return { command: "help" };
	if (command === "aot") return parseAot(rest);
	if (["firmware", "add", "bind", "debug"].includes(command)) return { command, args: rest };
	if (command === "targets") {
		if (rest.length) throw new Error("targets does not accept arguments");
		return { command };
	}
	if (!["build", "run", "inspect"].includes(command)) throw new Error(`Unknown command: ${command}`);
	const options = { command, clicks: [], serial: [] };
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i];
		if (arg === "--warning" || arg === "--warnings-as-errors") {
			if (command !== "build") throw new Error(`${arg} is only supported by build`);
			if (arg === "--warnings-as-errors") {
				if (options.warningsAsErrors) throw new Error("Duplicate option: --warnings-as-errors");
				options.warningsAsErrors = true;
			} else {
				const match = /^([a-z0-9-]+)=(warn|error|off)$/.exec(rest[++i] ?? "");
				if (!match) throw new Error("Expected --warning CATEGORY=warn|error|off");
				options.numericWarnings ??= Object.create(null);
				if (Object.hasOwn(options.numericWarnings, match[1])) throw new Error("Duplicate warning category: " + match[1]);
				options.numericWarnings[match[1]] = match[2];
			}
			continue;
		}
		if (["-o", "--output", "--budget", "--runtime", "--simulator", "--click", "--hardware", "--display", "--target", "--serial", "--asset-cache-mib", "--assets", "--public-dir", "--package-version", "--audio", "--audio-input", "--audio-output"].includes(arg)) {
			const value = rest[++i];
			if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
			if (arg === "--audio" || arg === "--audio-input" || arg === "--audio-output") {
				const key = { '--audio': 'audio', '--audio-input': 'audioInput', '--audio-output': 'audioOutput' }[arg];
				if (options[key] !== undefined) throw new Error(`Duplicate option: ${arg}`);
				if (arg === '--audio' && !['system', 'silent'].includes(value)) throw new Error('Audio mode must be system or silent');
				if (value.length > 512 || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Invalid audio device selector');
				if (arg !== '--audio' && /^(input|output):/.test(value)) {
					const direction = arg === '--audio-input' ? 'input' : 'output';
					if (!new RegExp(`^${direction}:[0-9]+$`).test(value)) throw new Error(`Audio ${direction} selector must use ${direction}:N`);
				}
				options[key] = value;
			} else if (arg === "--click") {
				if (!/^\d+$/.test(value) || Number(value) > 4095) throw new Error("Widget ID must be an integer from 0 to 4095");
				options.clicks.push(Number(value));
			} else if (arg === "--budget") {
				if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) throw new Error("Budget must be a positive safe integer");
				options.budget = Number(value);
			} else if (arg === "--package-version") {
				if (options.packageVersion !== undefined) throw new Error("Duplicate option: --package-version");
				if (value !== String(CURRENT_PACKAGE_VERSION)) throw new Error(`Package version must be ${CURRENT_PACKAGE_VERSION}. Rebuild from source with the current compiler.`);
				options.packageVersion = CURRENT_PACKAGE_VERSION;
			} else if (arg === "--assets") {
				if (!["embedded", "external"].includes(value)) throw new Error("Assets must be embedded or external");
				options.assets = value;
			} else if (arg === "--public-dir") {
				options.publicDir = resolve(value);
			} else if (arg === "--asset-cache-mib") {
				if (!/^[0-9]+$/.test(value) || Number(value) < 1 || Number(value) > 64) throw new Error("Asset cache must be an integer from 1 to 64 MiB");
				options.assetCacheMiB = Number(value);
			} else if (arg === "--hardware") {
				if (!["esp32s3", "desktop"].includes(value)) throw new Error("Hardware must be esp32s3 or desktop");
				options.hardware = value;
			} else if (arg === "--display") {
				const dimensions = /^([0-9]{1,4})x([0-9]{1,4})$/i.exec(value.trim());
				if (!dimensions || dimensions.slice(1).some(dimension => Number(dimension) < 1 || Number(dimension) > 4096)) throw new Error("Display must be WIDTHxHEIGHT with each dimension from 1 to 4096");
				options.display = `${Number(dimensions[1])}x${Number(dimensions[2])}`;
			} else if (arg === "--serial") {
				const mapping = /^UART([0-2])=(auto|pty|COM[1-9][0-9]{0,3}(?::COM[1-9][0-9]{0,3})?|tcp:[0-9]{1,5})$/i.exec(value);
				if (!mapping || mapping[0] !== value || (mapping[2].toLowerCase().startsWith("tcp:") && Number(mapping[2].slice(4)) > 65535))
					throw new Error("Serial mapping must be UART1=auto, UART1=pty, UART1=COM11:COM12, UART1=COM11 or UART1=tcp:9001 (TCP port 0..65535)");
				if (options.serial.some(item => item.startsWith(`UART${mapping[1]}=`))) throw new Error(`UART${mapping[1]} has more than one serial mapping`);
				const endpoint = mapping[2].toLowerCase().startsWith("tcp:") ? `tcp:${Number(mapping[2].slice(4))}`
					: mapping[2].toLowerCase().startsWith("com") ? mapping[2].toUpperCase() : mapping[2].toLowerCase();
				const sides = endpoint.startsWith("COM") ? endpoint.split(":") : [];
				if (new Set(sides).size !== sides.length) throw new Error("Simulator and monitor COM ports must differ");
				if (options.serial.some(item => item.split("=")[1].split(":").some(side => sides.includes(side))))
					throw new Error("A COM port can connect to only one UART, including the monitor side");
				options.serial.push(`UART${mapping[1]}=${endpoint}`);
			} else if (arg === "--target") options.target = value;
			else if (arg === "--runtime") options.runtime = resolve(value);
			else if (arg === "--simulator") options.simulator = resolve(value);
			else options.output = resolve(value);
		} else if (arg === "--headless") options.headless = true;
		else if (arg === "--gui") options.gui = true;
		else if (arg === "--smoke-test") options.smoke = true;
		else if (arg === "--no-prune") options.noPrune = true;
		else if (arg === "--typed-debug") {
			if (command !== "run") throw new Error("--typed-debug is only supported by run");
			if (options.typedDebug) throw new Error("Duplicate option: --typed-debug");
			options.typedDebug = true;
		}
		else if (arg === "--unchecked-types") {
			if (command !== "run") throw new Error("--unchecked-types is only supported by run");
			if (options.uncheckedTypes) throw new Error("Duplicate option: --unchecked-types");
			options.uncheckedTypes = true;
		}
		else if (arg === "--list-audio-devices") {
			if (options.listAudioDevices) throw new Error('Duplicate option: --list-audio-devices');
			options.listAudioDevices = true;
		}
		else if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
		else if (options.input) throw new Error(`Unexpected argument: ${arg}`);
		else options.input = resolve(arg);
	}
	const audioOptions = options.audio !== undefined || options.audioInput !== undefined || options.audioOutput !== undefined;
	if (options.listAudioDevices) {
		if (command !== 'run' || options.input || Object.keys(options).some(key => !['command', 'clicks', 'serial', 'listAudioDevices', 'simulator'].includes(key)) || options.clicks.length || options.serial.length)
			throw new Error('--list-audio-devices accepts only run and optional --simulator, without a package');
		return options;
	}
	if (audioOptions && command !== 'run') throw new Error('Audio options are only supported by the simulator run command');
	if (audioOptions && options.headless) throw new Error('Audio options require the graphical simulator; --headless uses silent audio');
	if (options.audio === 'silent' && (options.audioInput !== undefined || options.audioOutput !== undefined)) throw new Error('Audio device selection requires --audio system');
	if (!options.input) throw new Error(`${command} requires an input path`);
	if (command === "build" && (options.headless || options.gui || options.smoke || options.clicks.length || options.runtime || options.simulator || options.budget || options.hardware || options.display || options.serial.length || options.assetCacheMiB)) throw new Error("Simulator options cannot be used with build");
	if (command !== "build" && options.output) throw new Error("--output is only supported by build");
	if (command !== "build" && options.assets) throw new Error("--assets is only supported by build");
	if (command !== "build" && options.publicDir) throw new Error("--public-dir is only supported by build");
	if (command !== "build" && options.packageVersion !== undefined) throw new Error("--package-version is only supported by build");
	if (command !== "build" && options.noPrune) throw new Error("--no-prune is only supported by build");
	if (command !== "build" && options.target) throw new Error("--target is only supported by build; the package already declares its target");
	if (command === "inspect" && (options.headless || options.gui || options.smoke || options.clicks.length || options.simulator || options.budget || options.hardware || options.display || options.serial.length || options.assetCacheMiB)) throw new Error("inspect accepts only a package and optional --runtime");
	if (options.headless && options.assetCacheMiB) throw new Error("--asset-cache-mib requires the graphical simulator");
	if (options.headless && options.simulator) throw new Error("--simulator requires the graphical simulator; it cannot be combined with --headless");
	if (options.headless && options.serial.length) throw new Error("--serial requires the graphical simulator; it cannot be combined with --headless");
	if (options.gui && options.headless) throw new Error("Use either --gui or --headless");
	if (options.typedDebug && !options.headless) throw new Error("--typed-debug requires --headless");
	if (options.clicks.length && !options.headless) throw new Error("--click requires --headless");
	if (options.headless && options.smoke) throw new Error("Use either --headless or --smoke-test");
	if (options.headless && (options.hardware || options.display)) throw new Error("Hardware and display options require the graphical simulator");
	return options;
}

function checkedProcess(command, args, options = {}) {
	const result = spawnSync(command, args, { cwd: root, windowsHide: true, ...options });
	if (result.error) throw new Error(`Could not run ${command}: ${result.error.message}`);
	if (result.status !== 0) throw new Error(`${basename(command)} exited with ${result.status ?? result.signal}`);
	return result;
}

async function runHeadless(executable, args, clicks) {
	await new Promise((resolveRun, reject) => {
		const child = spawn(executable, args, { cwd: root, windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
		const interrupt = () => child.kill("SIGINT");
		process.once("SIGINT", interrupt);
		// The runtime replies with binary frames; print each decoded reply as
		// one JSON line for people reading the terminal.
		const replies = new FrameReader({
			onFrame: reply => {
				if (reply.type === "error" || reply.faulted === true) process.exitCode = 1;
				process.stdout.write(`${JSON.stringify(reply)}\n`);
			},
			onText: line => process.stdout.write(`${line}\n`),
		});
		child.stdout.on("data", chunk => {
			try { replies.push(chunk); } catch (error) { child.kill(); reject(error); }
		});
		child.stdout.on("end", () => replies.end());
		child.on("error", reject);
		child.on("close", (code, signal) => {
			process.removeListener("SIGINT", interrupt);
			if (code === 0) resolveRun();
			else reject(new Error(`Runtime exited with ${code ?? signal}`));
		});
		child.stdin.on("error", error => { if (error.code !== "EPIPE") reject(error); });
		// EOF permits the host to drain timers and microtasks; sending quit here
		// would discard a suspended startup before its first timer can fire.
		child.stdin.end(clicks.map(id => `click ${id}\n`).join(""));
	});
}

// Check the version even with a custom simulator or a prebuilt older runtime.
// The runtime inspects the full package, including its checksum and register claims.
async function checkRunPackage(file) {
	const descriptor = await open(file, "r");
	try {
		const header = Buffer.alloc(16);
		let offset = 0;
		while (offset < header.length) {
			const { bytesRead } = await descriptor.read(header, offset, header.length - offset, offset);
			if (!bytesRead) break;
			offset += bytesRead;
		}
		requireCurrentPackage(header.subarray(0, offset));
	} finally { await descriptor.close(); }
}

function runtimeExecutable(options) {
	if (options.runtime || process.env.UVM_RUNTIME) return options.runtime ?? resolve(process.env.UVM_RUNTIME);
	checkedProcess("cargo", ["build", "--quiet", "-p", "uvm-runtime"], { stdio: ["ignore", "inherit", "inherit"] });
	const target = process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, "target");
	return join(target, "debug", process.platform === "win32" ? "uvm-runtime.exe" : "uvm-runtime");
}

function simulatorExecutable(options) {
	if (options.simulator || process.env.UVM_SIMULATOR) return options.simulator ?? resolve(process.env.UVM_SIMULATOR);
	const env = rendererEnvironment();
	checkedProcess("cargo", ["build", "--quiet", "-p", "uvm-simulator"], { env, stdio: ["ignore", "inherit", "inherit"] });
	const target = process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, "target");
	return join(target, "debug", process.platform === "win32" ? "uvm-simulator.exe" : "uvm-simulator");
}

async function temporaryFile(directory, label, data) {
	const file = join(directory, `.${label}-${randomUUID()}.tmp`);
	const descriptor = await open(file, "wx");
	try {
		await descriptor.writeFile(data);
		await descriptor.sync();
	} catch (error) {
		await descriptor.close();
		await unlink(file).catch(() => {});
		throw error;
	}
	await descriptor.close();
	return file;
}

async function existingAsset(file, expected) {
	let metadata;
	try { metadata = await lstat(file); }
	catch (error) { if (error.code === "ENOENT") return false; throw error; }
	if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error(`Asset sidecar must be a regular file, not a link: ${file}`);
	const descriptor = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
	try {
		const current = await descriptor.stat();
		if (!current.isFile() || current.size !== expected.length) throw new Error(`Asset content collision or corruption: ${file}`);
		const actual = Buffer.alloc(expected.length);
		let offset = 0;
		while (offset < actual.length) {
			const { bytesRead } = await descriptor.read(actual, offset, actual.length - offset, offset);
			if (!bytesRead) throw new Error(`Asset sidecar changed while being read: ${file}`);
			offset += bytesRead;
		}
		const { bytesRead } = await descriptor.read(Buffer.alloc(1), 0, 1, offset);
		if (bytesRead || !actual.equals(expected)) throw new Error(`Asset content collision or corruption: ${file}`);
		return true;
	} finally { await descriptor.close(); }
}

async function publishArtifact(output, artifact) {
	const directory = dirname(output);
	await mkdir(directory, { recursive: true });
	try {
		const previous = await lstat(output);
		if (!previous.isFile() || previous.isSymbolicLink()) throw new Error(`Package output must be a regular file, not a link: ${output}`);
	} catch (error) { if (error.code !== "ENOENT") throw error; }
	if (artifact.assets.length) {
		const assetDirectory = join(directory, "assets");
		try { await mkdir(assetDirectory); } catch (error) { if (error.code !== "EEXIST") throw error; }
		const metadata = await lstat(assetDirectory);
		if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error(`Asset output must be a directory, not a link: ${assetDirectory}`);
		for (const asset of artifact.assets) {
			if (!/^assets\/[0-9a-f]{64}\.(rgba8|rgb565|rgb565a8|bin|ttf)$/.test(asset.path) || !Buffer.isBuffer(asset.data) || asset.data.length > 4 * 1048576)
				throw new Error("Compiler returned an invalid external asset");
			const file = join(directory, asset.path);
			if (await existingAsset(file, asset.data)) continue;
			const temporary = await temporaryFile(assetDirectory, "uvm-asset", asset.data);
			try {
				// A hard link publishes a complete file atomically without replacing
				// an existing content-addressed asset used by another package.
				try { await link(temporary, file); }
				catch (error) {
					if (error.code !== "EEXIST") throw new Error(`Cannot publish asset atomically: ${error.message}`);
					if (!await existingAsset(file, asset.data)) throw new Error(`Asset disappeared during publication: ${file}`);
				}
			} finally { await unlink(temporary); }
		}
	}
	// All referenced files are durable before the package becomes visible.
	// Prior assets are never deleted: other packages may still reference them.
	if (artifact.sourceMap) {
		validateSourceMap(artifact.sourceMap, artifact.binary);
		const mapPath = `${output}.map.json`;
		try { const info = await lstat(mapPath); if (!info.isFile() || info.isSymbolicLink()) throw new Error('Source map output must be a regular file'); }
		catch (error) { if (error.code !== 'ENOENT') throw error; }
		const mapTemporary = await temporaryFile(directory, 'silicts-map', JSON.stringify(artifact.sourceMap) + '\n');
		try { await rename(mapTemporary, mapPath); }
		finally { await unlink(mapTemporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
	}
	const temporary = await temporaryFile(directory, "uvm-package", artifact.binary);
	try { await rename(temporary, output); }
	finally { await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; }); }
}

async function main() {
	const options = parse(process.argv.slice(2));
	if (options.command === "help") return help();
	if (options.command === "aot") return buildAot(options);
	if (options.command === "debug") {
		const { debugFirmware } = await import('./debug-firmware.mjs');
		console.log(await debugFirmware(options.args));
		return;
	}
	if (options.command === "firmware") {
		const { parseFirmware, buildFirmware } = await import("./firmware.mjs");
		return buildFirmware(parseFirmware(options.args));
	}
	if (["add", "bind"].includes(options.command)) {
		if (options.command === "add" && options.args[0] === "driver") {
			if (options.args.length !== 2) throw new Error('Usage: silicts add driver PATH_TO_DRIVER_DIRECTORY');
			const { installDriverPackage } = await import('../hardware/drivers.mjs');
			const installed = await installDriverPackage(options.args[1], { project: process.cwd() });
			console.log(`Installed native driver: ${installed.id ?? options.args[1]}`);
			return;
		}
		const { libraryCommand } = await import("./libraries.mjs");
		return libraryCommand([options.command, ...options.args], process.cwd());
	}
	if (options.command === "targets") {
		const { BOARD_PROFILES } = await import("../hardware/catalog.mjs");
		for (const board of Object.values(BOARD_PROFILES)) console.log(`${board.id}\t${board.name}`);
		return;
	}
	if (options.command === "build") {
		const { resolveTarget } = await import("../hardware/catalog.mjs");
		if (options.target) resolveTarget(options.target);
		const { compileFileArtifact } = await import("../compiler/index.mjs");
		const { numericCategories } = await import("../compiler/numeric-warnings.mjs");
		const artifact = compileFileArtifact(options.input, {
			target: options.target, assets: options.assets, publicDir: options.publicDir, prune: !options.noPrune,
			numericWarnings: options.numericWarnings, warningsAsErrors: options.warningsAsErrors,
		});
		const output = options.output ?? resolve("out", `${basename(options.input, extname(options.input))}.uvm`);
		if (output.toLowerCase() === options.input.toLowerCase()) throw new Error("Output must differ from source");
		const totals = new Map();
		for (const warning of artifact.warnings) {
			const category = numericCategories[warning.code];
			if (category) totals.set(category, (totals.get(category) ?? 0) + 1);
			console.warn(`${warning.file}:${warning.line}:${warning.column}: warning ${warning.code}: ${warning.message}`);
		}
		if (totals.size) console.warn("Numeric warnings by category  " +
			[...totals].sort().map(([name, count]) => name + "=" + count).join(", "));
		await publishArtifact(output, artifact);
		console.log(`Compiled ${options.input}\n${output} (${artifact.binary.length} bytes)`);
		if (artifact.assets.length) console.log(`${artifact.assets.length} external asset(s), ${artifact.assets.reduce((sum, asset) => sum + asset.data.length, 0)} bytes in ${join(dirname(output), "assets")}`);
		return;
	}
	if (options.listAudioDevices) {
		checkedProcess(simulatorExecutable(options), ['--list-audio-devices'], { stdio: 'inherit' });
		return;
	}
	const packageInfo = await stat(options.input); // Check without allocating an unbounded file buffer.
	if (!packageInfo.isFile() || packageInfo.size > 8 * 1024 * 1024) throw new Error("Package must be a regular file no larger than 8 MiB");
	if (options.command === "run") await checkRunPackage(options.input);
	const executable = runtimeExecutable(options);
	// Native library signatures (SDK and the current project's bind/add) let the
	// host verify a package's imports without loading any native code.
	const { writeNativeMetadata, buildHostNatives } = await import("./native-host.mjs");
	const metadata = writeNativeMetadata(process.cwd());
	const inspected = spawnSync(executable, [options.input, "--inspect", "--native-registry", metadata.registry], { cwd: root, windowsHide: true, encoding: "utf8", timeout: 10000, maxBuffer: 1024 * 1024 });
	if (inspected.error) throw new Error(inspected.error.message);
	if (inspected.status !== 0) {
		const message = inspected.stderr.trim() || "Package validation failed";
		if (metadata.projectError && /unsupported native import/i.test(message)) throw new Error(`${message}\nProject native libraries could not be loaded: ${metadata.projectError.message}`);
		throw new Error(message);
	}
	const description = JSON.parse(inspected.stdout);
	if (description.type !== "package") throw new Error("Runtime returned an invalid package description");
	if (options.command === "inspect") { process.stdout.write(inspected.stdout); return; }
	const uarts = description.application?.uarts ?? [];
	for (const mapping of options.serial) {
		if (!uarts.some(uart => uart.port === Number(mapping[4]))) throw new Error(`${mapping.slice(0, 5)} is not declared by this package`);
	}
	if (!options.headless && (uarts.length || options.serial.length || description.application?.audio || options.audio !== undefined || options.audioInput !== undefined || options.audioOutput !== undefined)) options.gui = true;
	const withoutDisplay = description.application && description.application.display === null;
	if (withoutDisplay && !options.gui && options.assetCacheMiB) throw new Error("--asset-cache-mib requires the graphical simulator; use --gui for a display-free application");
	if (withoutDisplay && options.display) throw new Error("This application has no display; display preview options do not apply");
	if (withoutDisplay && !options.gui && (options.smoke || options.hardware)) throw new Error("This application has no display; use --gui to open its hardware panel");
	if (options.hardware && description.application && options.hardware !== description.application.chip) throw new Error(`Package target is ${description.application.target}; --hardware cannot change its compiled target`);
	// Only a package importing a native library needs the compiled host library.
	const registered = new Set(metadata.bindings), usedImports = (description.nativeImports ?? []).map(binding => binding.name);
	const natives = usedImports.some(name => registered.has(name)) ? await buildHostNatives(process.cwd(), { usedImports }) : null;
	const nativeArgs = natives ? ["--native-registry", natives.registry] : [];
	if (options.headless || (withoutDisplay && !options.gui)) {
		const args = [options.input, ...(options.budget ? ["--budget", String(options.budget)] : []), ...nativeArgs];
		if (options.uncheckedTypes) args.push("--unchecked-types");
		if (options.typedDebug) args.push("--typed-debug");
		await runHeadless(executable, args, options.clicks);
		return;
	}
	const args = [options.input];
	if (options.gui) args.push("--gui");
	if (options.uncheckedTypes) args.push("--unchecked-types");
	for (const mapping of options.serial) args.push("--serial", mapping);
	if (options.budget) args.push("--budget", String(options.budget));
	if (options.hardware) args.push("--hardware", options.hardware);
	if (options.display) args.push("--display", options.display);
	if (options.assetCacheMiB) args.push("--asset-cache-mib", String(options.assetCacheMiB));
	if (options.audio !== undefined) args.push('--audio', options.audio);
	if (options.audioInput !== undefined) args.push('--audio-input', options.audioInput);
	if (options.audioOutput !== undefined) args.push('--audio-output', options.audioOutput);
	if (options.smoke) args.push("--smoke-test");
	args.push(...nativeArgs);
	checkedProcess(simulatorExecutable(options), args, { stdio: "inherit", ...(options.smoke ? { timeout: 30000 } : {}) });
}

main().catch(error => {
	console.error(`SilicTS: ${error.message}`);
	process.exitCode = 1;
});
