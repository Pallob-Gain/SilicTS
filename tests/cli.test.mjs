// uVM simulator CLI validation. Project license not yet selected.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, truncateSync, rmSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileSource } from "../compiler/index.mjs";
import { REP } from "../compiler/types.mjs";
import { packageSections, withChecksum } from "./package-sections.mjs";
import { nativeSimulatorStub } from "./native_simulator_stub.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("preview options reject invalid values before accessing a package or launching a helper", () => {
	for (const [options, message] of [
		[["--hardware", "unknown"], /Hardware must/],
		[["--display", "0x480"], /Display must/],
		[["--display", "4097x480"], /Display must/],
		[["--display", "480.5x320"], /Display must/],
		[["--display", "800"], /Display must/],
		[["--display"], /Missing value/],
		[["--asset-cache-mib", "0"], /Asset cache must/],
		[["--asset-cache-mib", "65"], /Asset cache must/],
		[["--asset-cache-mib", "1.5"], /Asset cache must/],
		[["--asset-cache-mib"], /Missing value/],
		[["--audio", "bad"], /Audio mode must/],
		[["--audio-input"], /Missing value/],
		[["--audio-input", "output:0"], /input selector/],
		[["--audio-output", "input:0"], /output selector/],
		[["--audio-input", "input:-1"], /input selector/],
		[["--audio", "system", "--audio", "silent"], /Duplicate option/],
		[["--headless", "--audio", "system"], /require the graphical simulator/],
		[["--audio", "silent", "--audio-input", "default"], /selection requires/],
		[["--list-audio-devices"], /without a package/],
		[["--headless", "--asset-cache-mib", "4"], /requires the graphical simulator/],
		[["--headless", "--display", "800x480"], /require the graphical simulator/],
		[["--headless", "--hardware", "esp32s3"], /require the graphical simulator/],
		[["--serial", "UART3=COM11"], /Serial mapping must/],
		[["--serial", "UART1=COM0"], /Serial mapping must/],
		[["--serial", "UART1=tcp:65536"], /Serial mapping must/],
		[["--serial", "UART1=auto\n"], /Serial mapping must/],
		[["--serial", "UART1=COM11:COM11"], /ports must differ/],
		[["--serial", "UART1=COM11:COM0"], /Serial mapping must/],
		[["--serial", "UART1=COM11", "--serial", "UART1=COM12"], /more than one serial mapping/],
		[["--serial", "UART1=COM11", "--serial", "UART2=COM11"], /COM port can connect to only one UART/],
		[["--serial", "UART1=COM11:COM12", "--serial", "UART2=COM12:COM13"], /COM port can connect to only one UART/],
		[["--serial", "UART1=COM11:COM12", "--serial", "UART2=COM13:COM11"], /COM port can connect to only one UART/],
		[["--headless", "--serial", "UART1=COM11"], /--serial requires the graphical simulator/],
	]) {
		const result = spawnSync(process.execPath, ["tools/silicts.mjs", "run", "missing-package.uvm", ...options], { cwd: root, encoding: "utf8", timeout: 5000 });
		assert.equal(result.status, 1);
		assert.match(result.stderr, message);
		assert.doesNotMatch(result.stderr, /ENOENT/);
	}
});

test("native serial mappings parse without an implicit TCP selection", () => {
	for (const mapping of ["UART1=auto", "uart1=PTY", "UART1=COM11:COM12", "UART1=COM11", "UART1=tcp:0"]) {
		const result = spawnSync(process.execPath, ["tools/silicts.mjs", "run", "missing-package.uvm", "--serial", mapping], { cwd: root, encoding: "utf8", timeout: 5000 });
		assert.equal(result.status, 1);
		assert.match(result.stderr, /ENOENT/);
		assert.doesNotMatch(result.stderr, /Serial mapping must/);
	}
	const help = spawnSync(process.execPath, ["tools/silicts.mjs", "--help"], { cwd: root, encoding: "utf8", timeout: 5000 });
	assert.equal(help.status, 0);
	assert.match(help.stdout, /default to native OS serial/);
	assert.match(help.stdout, /TCP is opt-in/);
	assert.match(help.stdout, /COM12 in your serial monitor/);
});

test("hardware and display options belong to run, not application compilation", () => {
	for (const options of [["--hardware", "desktop"], ["--display", "320x240"], ["--gui"], ["--serial", "UART1=COM11"], ["--simulator", "native-host"], ["--asset-cache-mib", "4"]]) {
		const result = spawnSync(process.execPath, ["tools/silicts.mjs", "build", "missing-source.tsx", ...options], { cwd: root, encoding: "utf8", timeout: 5000 });
		assert.equal(result.status, 1);
		assert.match(result.stderr, /Simulator options cannot be used with build/);
	}
});

test("GUI mode is explicit and cannot be combined with headless execution or inspection", () => {
	for (const [args, message] of [
		[["run", "missing-package.uvm", "--gui", "--headless"], /either --gui or --headless/],
		[["inspect", "missing-package.uvm", "--gui"], /inspect accepts only/],
		[["inspect", "missing-package.uvm", "--serial", "UART1=COM11"], /inspect accepts only/],
		[["inspect", "missing-package.uvm", "--simulator", "native-host"], /inspect accepts only/],
		[["inspect", "missing-package.uvm", "--asset-cache-mib", "4"], /inspect accepts only/],
		[["run", "missing-package.uvm", "--headless", "--simulator", "native-host"], /--simulator requires the graphical simulator/],
	]) {
		const result = spawnSync(process.execPath, ["tools/silicts.mjs", ...args], { cwd: root, encoding: "utf8", timeout: 5000 });
		assert.equal(result.status, 1);
		assert.match(result.stderr, message);
		assert.doesNotMatch(result.stderr, /ENOENT/);
	}
});

test("run checks the package header before starting the headless or graphical runtime", t => {
	const output = join(root, "out"); mkdirSync(output, { recursive: true });
	const dir = mkdtempSync(join(output, "run-version-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "app.uvm");
	const reject = (mode, reason) => {
		const result = spawnSync(process.execPath,
			["tools/silicts.mjs", "run", file, mode, "--runtime", join(dir, "must-not-run")],
			{ cwd: root, encoding: "utf8", timeout: 5000, windowsHide: true });
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stderr, reason);
	};
	const bytes = Buffer.alloc(16);
	bytes.write("UVMc");
	bytes.writeUInt16LE(38, 4);
	bytes.writeUInt16LE(38, 6);
	writeFileSync(file, bytes);
	for (const mode of ["--headless", "--gui"]) reject(mode, /UVM39.*Rebuild/);
	bytes.write("UVMd");
	bytes.writeUInt16LE(39, 4);
	writeFileSync(file, bytes);
	reject("--headless", /unsupported package version or native ABI/);
	writeFileSync(file, bytes.subarray(0, 5));
	reject("--gui", /truncated package/);
	writeFileSync(file, "BAD!");
	reject("--headless", /invalid package magic/);
	truncateSync(file, 8 * 1024 * 1024 + 1);
	reject("--gui", /8 MiB/);
});

test("UVM39 profiling skips repeat checks only after verifying the package", t => {
	const output = join(root, "out"); mkdirSync(output, { recursive: true });
	const dir = mkdtempSync(join(output, "typed-cli-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "app.uvm");
	const source = join(dir, "main.ts");
	const runtime = resolve(root, process.env.CARGO_TARGET_DIR || "target", "debug", process.platform === "win32" ? "uvm-runtime.exe" : "uvm-runtime");
	const cli = (...args) => spawnSync(process.execPath, ["tools/silicts.mjs", ...args], {
		cwd: root, encoding: "utf8", timeout: 30000, windowsHide: true,
	});
	writeFileSync(source, "const n: u8 = 300; console.log(n);");
	const warned = cli("build", source, "-o", file);
	assert.equal(warned.status, 0, warned.stderr);
	assert.match(warned.stderr, /warning 98102/);
	assert.match(warned.stderr, /constant=1/);
	const strict = cli("build", source, "--warnings-as-errors", "-o", file);
	assert.equal(strict.status, 1);
	assert.match(strict.stderr, /does not fit/);
	const silent = cli("build", source, "--warnings-as-errors", "--warning", "constant=off", "-o", file);
	assert.equal(silent.status, 0, silent.stderr);
	assert.doesNotMatch(silent.stderr, /98102/);
	writeFileSync(source, "console.log(40 + 2);");
	for (const [args, reason] of [
		[["build", source, "--warning", "missing=off", "-o", file], /Unknown numeric warning category/],
		[["run", file, "--warning", "default=off"], /only supported by build/],
		[["build", source, "--package-version", "38"], /Package version/],
		[["build", source, "--package-version", "37"], /Package version must be 39/],
		[["build", source, "--package-version", "39", "--package-version", "39"], /Duplicate option/],
		[["run", file, "--package-version", "39"], /only supported by build/],
		[["run", file, "--typed-debug"], /requires --headless/],
		[["build", source, "--typed-debug"], /only supported by run/],
		[["run", file, "--typed-debug", "--typed-debug"], /Duplicate option/],
		[["build", source, "--unchecked-types"], /only supported by run/],
		[["run", file, "--unchecked-types", "--unchecked-types"], /Duplicate option/],
	]) {
		const result = cli(...args);
		assert.equal(result.status, 1);
		assert.match(result.stderr, reason);
	}
	const build = cli("build", source, "-o", file);
	assert.equal(build.status, 0, build.stderr);
	const application = readFileSync(file);
	assert.equal(application.toString("ascii", 0, 4), "UVMd");
	assert.equal(application.readUInt16LE(4), 39);
	const pinned = cli("build", source, "--package-version", "39", "-o", file);
	assert.equal(pinned.status, 0, pinned.stderr);
	assert.deepEqual(readFileSync(file), application);
	const run = (...flags) => cli("run", file, "--headless", "--runtime", runtime, ...flags);
	const checked = run(), profile = run("--unchecked-types");
	assert.equal(checked.status, 0, checked.stderr);
	assert.equal(profile.status, 0, profile.stderr);
	assert.deepEqual(JSON.parse(checked.stdout).logs, ["42"]);
	assert.equal(profile.stdout, checked.stdout);
	const audited = run("--typed-debug");
	assert.equal(audited.status, 0, audited.stderr);
	assert.equal(audited.stdout, checked.stdout);

	// A valid CRC and a valid but false register claim must still fail to load.
	const bytes = readFileSync(file);
	const first = packageSections(bytes).types + 8;
	bytes.writeUInt16LE(bytes.readUInt16LE(first) === REP.BOOL ? REP.STRING : REP.BOOL, first);
	writeFileSync(file, withChecksum(bytes));
	for (const result of [run(), run("--unchecked-types"), run("--typed-debug")]) {
		assert.equal(result.status, 1);
		assert.match(result.stderr, /register representation mismatch/);
	}
});

test("GUI launch uses the native simulator override and forwards options without Python or a runtime helper", () => {
	const output = join(root, "out"); mkdirSync(output, { recursive: true });
	const temporary = mkdtempSync(join(output, "native-cli-test-"));
	try {
		const file = join(temporary, "app.uvm");
		writeFileSync(file, compileSource(`import {View,render} from '@uvm/ui';import {createDisplay} from '@uvm/display';const display=createDisplay({driver:'virtual',width:320,height:240});function Screen(){return <View/>;}render(Screen,{display});`, { fileName: "main.tsx" }));
		const native = nativeSimulatorStub(temporary);
		const runtime = join(process.env.CARGO_TARGET_DIR ? resolve(root, process.env.CARGO_TARGET_DIR) : join(root, "target"), "debug", process.platform === "win32" ? "uvm-runtime.exe" : "uvm-runtime");
		const env = { ...process.env, UVM_PYTHON: join(temporary, "python-does-not-exist"), UVM_SIMULATOR: join(temporary, "wrong-simulator") };
		const explicit = spawnSync(process.execPath, ["tools/silicts.mjs", "run", file, "--runtime", runtime, "--simulator", native,
			"--unchecked-types", "--budget", "321", "--hardware", "desktop", "--display", "800x480", "--asset-cache-mib", "8", "--smoke-test"], { cwd: root, env, encoding: "utf8", timeout: 10000 });
		assert.equal(explicit.status, 0, explicit.stderr);
		assert.deepEqual(explicit.stdout.trim().split(/\r?\n/), ["NATIVE_SIMULATOR", file, "--unchecked-types", "--budget", "321", "--hardware", "desktop", "--display", "800x480", "--asset-cache-mib", "8", "--smoke-test"]);
		const automatic = spawnSync(process.execPath, ["tools/silicts.mjs", "run", file, "--runtime", runtime],
			{ cwd: root, env: { ...env, UVM_SIMULATOR: native }, encoding: "utf8", timeout: 10000 });
		assert.equal(automatic.status, 0, automatic.stderr);
		assert.deepEqual(automatic.stdout.trim().split(/\r?\n/), ["NATIVE_SIMULATOR", file]);
		const audio = spawnSync(process.execPath, ['tools/silicts.mjs', 'run', file, '--runtime', runtime, '--simulator', native,
			'--audio', 'system', '--audio-input', 'input:0', '--audio-output', 'Speakers (USB Audio)'], { cwd: root, env, encoding: 'utf8', timeout: 10000 });
		assert.equal(audio.status, 0, audio.stderr);
		assert.deepEqual(audio.stdout.trim().split(/\r?\n/), ['NATIVE_SIMULATOR', file, '--gui', '--audio', 'system', '--audio-input', 'input:0', '--audio-output', 'Speakers (USB Audio)']);
		const listing = spawnSync(process.execPath, ['tools/silicts.mjs', 'run', '--list-audio-devices', '--simulator', native],
			{ cwd: root, env: { ...env, UVM_RUNTIME: join(temporary, 'must-not-run') }, encoding: 'utf8', timeout: 10000 });
		assert.equal(listing.status, 0, listing.stderr);
		assert.deepEqual(listing.stdout.trim().split(/\r?\n/), ['NATIVE_SIMULATOR', '--list-audio-devices']);
	} finally {
		assert.equal(dirname(resolve(temporary)), output);
		rmSync(temporary, { recursive: true, force: true });
	}
});

test('audio device choices are host launch options, never compiler or firmware options', () => {
	for (const command of ['build', 'inspect']) {
		const result = spawnSync(process.execPath, ['tools/silicts.mjs', command, 'missing.ts', '--audio', 'system'], { cwd: root, encoding: 'utf8', timeout: 5000 });
		assert.equal(result.status, 1);
		assert.match(result.stderr, /only supported by the simulator run command/);
	}
	const result = spawnSync(process.execPath, ['tools/silicts.mjs', 'firmware', 'missing.uvm', '--audio-output', 'default'], { cwd: root, encoding: 'utf8', timeout: 5000 });
	assert.equal(result.status, 1);
	assert.match(result.stderr, /Unknown firmware option/);
});
