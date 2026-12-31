// SilicTS Clang discovery shared by binding, simulation and AOT. Project license not selected.
import { spawnSync } from 'node:child_process';
import { basename, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
export const LLVM_MAJOR = 20;
export const LLVM_VERSION = '20.1.8';
const executableSuffix = process.platform === 'win32' ? '.exe' : '';

export function runTool(command, args, options = {}) {
	const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', windowsHide: true,
		timeout: 180000, maxBuffer: 8 * 1024 * 1024, ...options });
	if (result.error) throw new Error(`Could not run ${command}: ${result.error.message}`);
	if (result.status !== 0) throw new Error(`${basename(command)} failed (${result.status ?? result.signal}):\n${result.stderr || result.stdout || ''}`);
	if (/ignoring invalid debug info/.test(result.stderr ?? '')) throw new Error(`LLVM rejected source locations:\n${result.stderr}`);
	return result.stdout;
}

export function inspectClang(path) {
	const version = runTool(path, ['--version'], { timeout: 10000 }).trim().split(/\r?\n/)[0];
	const match = /clang version (\d+)\.(\d+)\.(\d+)/i.exec(version);
	if (!match) throw new Error(`Could not identify LLVM Clang: ${version}`);
	return { path, version, major: Number(match[1]), target: runTool(path, ['-dumpmachine'], { timeout: 10000 }).trim() };
}

export function findClang(explicit) {
	const requested = explicit ?? process.env.UVM_CLANG;
	if (requested) { inspectClang(requested); return requested; }
	const candidates = [
		process.env.UVM_LLVM_DIR && join(process.env.UVM_LLVM_DIR, 'bin', `clang${executableSuffix}`),
		join(root, '.cache', 'llvm', LLVM_VERSION, 'bin', `clang${executableSuffix}`),
		process.env.SILICTS_PATH_CLANG || 'clang',
		...(process.platform === 'win32' ? ['C:/Program Files/LLVM/bin/clang.exe'] : []),
	].filter(Boolean);
	for (const candidate of candidates) {
		try { if (inspectClang(candidate).major === LLVM_MAJOR) return candidate; } catch {}
	}
	throw new Error(`LLVM ${LLVM_MAJOR} is required for native compilation (tested with ${LLVM_VERSION}). Install LLVM or set UVM_CLANG to clang's executable path. See docs/aot-guide.md.`);
}
