// SilicTS local Windows x64 preview. Project license not selected.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

// Never collect host libraries from System32 or PATH. Keep this list specific
// to the preview's Windows 10+ APIs. Treat an unknown import as a dependency.
const system = new Set((
	'advapi32 bcrypt bcryptprimitives cfgmgr32 comctl32 comdlg32 crypt32 dbghelp dnsapi dwmapi dwrite ' +
	'gdi32 hid imm32 iphlpapi kernel32 msimg32 ntdll ole32 oleaut32 opengl32 rpcrt4 setupapi shell32 ' +
	'shlwapi user32 userenv usp10 winmm ws2_32'
).split(' ').map(name => name + '.dll').concat('winspool.drv'));

// Read normal and delay-load PE32+ imports without executing any input or
// requiring a developer shell, dumpbin or a separate dependency scanner.
export function imports(file) {
	const bytes = readFileSync(file);
	const invalid = () => new Error('Expected a Windows x64 PE image: ' + file);
	const pe = bytes.readUInt32LE(0x3c);
	const optional = pe + 24;
	if (bytes.toString('ascii', 0, 2) !== 'MZ' || bytes.readUInt32LE(pe) !== 0x4550 ||
		bytes.readUInt16LE(pe + 4) !== 0x8664 || bytes.readUInt16LE(optional) !== 0x20b) throw invalid();
	const sections = optional + bytes.readUInt16LE(pe + 20);
	const count = bytes.readUInt16LE(pe + 6);
	function offset(rva) {
		for (let i = sections; i < sections + 40 * count; i += 40) {
			const delta = rva - bytes.readUInt32LE(i + 12);
			if (delta >= 0 && delta < bytes.readUInt32LE(i + 16)) return bytes.readUInt32LE(i + 20) + delta;
		}
		throw invalid();
	}
	const names = new Set();
	for (const [index, stride, field] of [[1, 20, 12], [13, 32, 4]]) {
		if (index >= bytes.readUInt32LE(optional + 108)) continue;
		const directory = optional + 112 + index * 8;
		const rva = bytes.readUInt32LE(directory);
		if (!rva) continue;
		const start = offset(rva);
		const end = start + bytes.readUInt32LE(directory + 4);
		for (let i = start; ; i += stride) {
			if (i + stride > end) throw invalid();
			const nameRva = bytes.readUInt32LE(i + field);
			if (!nameRva) break;
			const begin = offset(nameRva), stop = bytes.indexOf(0, begin);
			const name = bytes.toString('latin1', begin, stop).toLowerCase();
			if (stop < begin || !/^[a-z0-9_.+-]+\.(dll|drv)$/.test(name)) throw invalid();
			if (!system.has(name) && !/^(api|ext)-ms-win-/.test(name)) names.add(name);
		}
	}
	return [...names];
}

function locate(program, args, option) {
	try {
		const value = execFileSync(program, args, { encoding: 'utf8', windowsHide: true }).trim();
		if (value) return value;
	} catch { /* Fall through to the explicit override. */ }
	throw new Error('Cannot locate preview dependencies via ' + basename(program) + '. Specify ' + option);
}

function visualCpp() {
	const vswhere = join(process.env['ProgramFiles(x86)'], 'Microsoft Visual Studio/Installer/vswhere.exe');
	const vs = locate(vswhere, ['-products', '*', '-latest', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
		'-property', 'installationPath', '-utf8'], '--crt PATH to the x64 Microsoft.VC*.CRT directory');
	const version = readFileSync(join(vs, 'VC/Auxiliary/Build/Microsoft.VCRedistVersion.default.txt'), 'utf8').trim();
	const arch = join(vs, 'VC/Redist/MSVC', version, 'x64');
	const folder = readdirSync(arch).find(name => /^Microsoft\.VC\d+\.CRT$/i.test(name));
	if (!folder) throw new Error('Missing Visual C++ x64 redistributables. Specify --crt PATH');
	return join(arch, folder);
}

export function windowsHost(options) {
	const gtk = resolve(options.gtk ?? locate('pkg-config.exe', ['--variable=prefix', 'gtk4'], '--gtk PATH to the GTK 4 prefix'));
	const crt = resolve(options.crt ?? visualCpp());
	const pc = readFileSync(join(gtk, 'lib/pkgconfig/gtk4.pc'), 'utf8');
	const version = /^Version:\s*(\d+\.\d+\.\d+)/m.exec(pc)?.[1];
	if (!version?.startsWith('4.') || Number(version.split('.')[1]) < 8)
		throw new Error('Expected GTK 4.8 or newer (MSVC x64) at ' + gtk);
	return { gtk, crt, version };
}

// Resolve each executable from its own directory. In particular the launcher
// cannot rely on a VC runtime beside the simulator, or on one installed globally.
export function dependencies(inputs, { gtk, crt }) {
	const files = new Map();
	for (const file of inputs) {
		for (const name of imports(file)) {
			if (files.has(name)) continue;
			const base = /^(msvcp|vcruntime|concrt)14\d/.test(name) ? crt : join(gtk, 'bin');
			const source = join(base, name);
			files.set(name, source);
			inputs.push(source);
		}
	}
	return files;
}
