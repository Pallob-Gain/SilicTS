// SilicTS Clang discovery shared by binding, simulation and AOT. Project license not selected.
import { spawnSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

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

// Only a linked source checkout may inherit a compiler from its main checkout.
// Never walk up from the user's project or guess a sibling by name.
export function linkedCheckoutClang(checkout) {
	try {
		if (!statSync(join(checkout, '.git'), { throwIfNoEntry: false })?.isFile()) return;
		const [top, common, local] = runTool('git', [
			'--no-optional-locks', 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir',
		], { cwd: checkout, timeout: 5000 }).trimEnd().split(/\r?\n/);
		if (realpathSync(top) !== realpathSync(checkout) || basename(common) !== '.git'
			|| dirname(realpathSync(local)) !== join(realpathSync(common), 'worktrees')) return;
		return join(dirname(common), '.cache', 'llvm', LLVM_VERSION, 'bin', `clang${executableSuffix}`);
	} catch { return undefined; } // Git is optional for standalone installations.
}

function* clangCandidates() {
	if (process.env.UVM_LLVM_DIR) yield join(process.env.UVM_LLVM_DIR, 'bin', `clang${executableSuffix}`);
	yield join(root, '.cache', 'llvm', LLVM_VERSION, 'bin', `clang${executableSuffix}`);
	yield linkedCheckoutClang(root);
	yield process.env.SILICTS_PATH_CLANG || 'clang';
	if (process.platform === 'win32') yield 'C:/Program Files/LLVM/bin/clang.exe';
}

export function findClang(explicit) {
	const requested = explicit ?? process.env.UVM_CLANG;
	if (requested) { inspectClang(requested); return requested; }
	for (const candidate of clangCandidates()) {
		if (!candidate) continue;
		try { if (inspectClang(candidate).major === LLVM_MAJOR) return candidate; } catch {}
	}
	throw new Error(`LLVM ${LLVM_MAJOR} is required for native compilation (tested with ${LLVM_VERSION}). Install LLVM or set UVM_CLANG to clang's executable path. See docs/aot-guide.md.`);
}
