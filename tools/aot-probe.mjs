#!/usr/bin/env node
// uVM LLVM toolchain probes. Project license has not yet been selected.
import { mkdir, mkdtemp, writeFile, stat, readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { findClang, inspectClang, LLVM_MAJOR } from "./aot.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function executablePath(value) {
	return /[\\/]/.test(value) ? resolve(value) : value;
}

function run(executable, args, cwd, timeout = 60000) {
	const result = spawnSync(executable, args, {
		cwd, windowsHide: true, encoding: "utf8", timeout, maxBuffer: 1024 * 1024,
	});
	if (result.error) throw new Error(`Could not run ${executable}: ${result.error.message}`);
	if (result.status !== 0) throw new Error(`${executable} exited with ${result.status ?? result.signal}: ${(result.stderr || result.stdout).trim()}`);
	return result.stdout.trim();
}

function probeIR() {
	return `; uVM compiler probe, not application firmware.\n` +
		`define i32 @uvm_aot_probe(i32 %input) {\n` +
		`entry:\n  %result = add i32 %input, 22\n  ret i32 %result\n}\n`;
}

async function verifyXtensaObject(path) {
	const data = await readFile(path);
	if (data.length < 52 || !data.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) ||
		data[4] !== 1 || data[5] !== 1 || data.readUInt16LE(16) !== 1 || data.readUInt16LE(18) !== 94)
		throw new Error("ESP32-S3 compiler/linker did not produce a little-endian ELF32 Xtensa relocatable object");
	return data.length;
}

/** Compile and execute a host ABI probe; optionally check Xtensa object/link support. */
export async function probeToolchains(options = {}) {
	if (options.espLinker && !options.espClang) throw new Error("--esp-linker requires --esp-clang");
	const base = resolve(options.output ?? join(root, ".cache", "aot-probes"));
	await mkdir(base, { recursive: true });
	// Every run gets a fresh directory; user-supplied paths never name files to replace.
	const directory = await mkdtemp(join(base, "probe-"));
	const report = { directory, host: null, esp32s3: { status: "not-configured", firmware: false } };
	const clang = executablePath(findClang(options.clang));
	const tool = inspectClang(clang);
	if (tool.major !== LLVM_MAJOR) throw new Error(`Host AOT requires LLVM ${LLVM_MAJOR}; found ${tool.version}`);
	const rustc = executablePath(options.rustc ?? process.env.RUSTC ?? "rustc");
	const rustVersion = run(rustc, ["-vV"], directory);
	const target = /^host:\s*(\S+)/m.exec(rustVersion)?.[1];
	if (!target) throw new Error("rustc did not report its host target");
	const llvm = join(directory, "host.ll");
	const object = join(directory, process.platform === "win32" ? "host.obj" : "host.o");
	const caller = join(directory, "host.rs");
	const executable = join(directory, process.platform === "win32" ? "host.exe" : "host");
	await writeFile(llvm, probeIR());
	await writeFile(caller, `// uVM native ABI probe. Project license has not yet been selected.\n` +
		`unsafe extern "C" { fn uvm_aot_probe(value: u32) -> u32; }\n` +
		`fn main() { assert_eq!(unsafe { uvm_aot_probe(20) }, 42); println!("uVM LLVM native probe: 42"); }\n`);
	run(clang, ["--target=" + target, "-Wno-override-module", "-x", "ir", "-O0", "-c", llvm, "-o", object], directory);
	run(rustc, ["--edition=2021", "--crate-name", "uvm_llvm_probe", caller, "-C", `link-arg=${object}`, "-o", executable], directory);
	const output = run(executable, [], directory, 10000);
	if (output !== "uVM LLVM native probe: 42") throw new Error("Native LLVM/Rust ABI probe returned unexpected output");
	report.host = { status: "passed", tool, target, objectBytes: (await stat(object)).size, executableBytes: (await stat(executable)).size, output };

	if (options.espClang) {
		const espClang = executablePath(options.espClang);
		let version;
		const source = join(directory, "esp32s3.ll");
		const object = join(directory, "esp32s3.o");
		await writeFile(source, probeIR());
		try {
			version = run(espClang, ["--version"], directory).split(/\r?\n/)[0];
			run(espClang, ["--target=xtensa-esp-elf", "-mcpu=esp32s3", "-Wno-override-module", "-x", "ir", "-O0", "-c", source, "-o", object], directory);
			report.esp32s3 = { status: "object-passed", compiler: espClang, version, target: "xtensa-esp-elf", cpu: "esp32s3", objectBytes: await verifyXtensaObject(object), firmware: false };
			if (options.espLinker) {
				const linker = executablePath(options.espLinker);
				const linked = join(directory, "esp32s3-linked.o");
				run(linker, ["-r", object, "-o", linked], directory);
				report.esp32s3.status = "object-and-relocatable-link-passed";
				report.esp32s3.linker = linker;
				report.esp32s3.linkedBytes = await verifyXtensaObject(linked);
			}
		} catch (error) {
			report.esp32s3 = { status: "failed", compiler: espClang, version, error: error.message, firmware: false };
		}
	}
	await writeFile(join(directory, "report.json"), JSON.stringify(report, null, "\t") + "\n");
	return report;
}

function parse(args) {
	const options = {};
	const names = { "--clang": "clang", "--esp-clang": "espClang", "--esp-linker": "espLinker", "--rustc": "rustc", "--output": "output" };
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--help" || args[i] === "-h") return { help: true };
		const key = names[args[i]];
		if (!key || options[key] !== undefined) throw new Error(`Unknown or repeated option: ${args[i]}`);
		const value = args[++i];
		if (!value || value.startsWith("--")) throw new Error(`Missing value for ${args[i - 1]}`);
		options[key] = value;
	}
	return options;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const options = parse(process.argv.slice(2));
		if (options.help) {
			console.log(`uVM LLVM toolchain probe\n\nnode tools/aot-probe.mjs [--clang PATH] [--rustc PATH] [--output DIRECTORY]\n                         [--esp-clang PATH --esp-linker GNU_LD_PATH]\n\nThe host probe compiles LLVM IR, links it to a Rust caller, and executes it.\nThe optional ESP32-S3 probe generates an Xtensa object and checks relocatable linking.\nIt does not build firmware, run ESP-IDF, test the uVM embedded runtime, or flash hardware.\nArtifacts and report.json are retained in a new directory under .cache/aot-probes.\n`);
		} else {
			const report = await probeToolchains(options);
			console.log(JSON.stringify(report, null, "\t"));
			if (report.esp32s3.status === "failed") process.exitCode = 1;
		}
	} catch (error) {
		console.error(`uvm-aot-probe: ${error.message}`);
		process.exitCode = 1;
	}
}
