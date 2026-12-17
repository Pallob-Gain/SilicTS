// D7 is an opt-in host emission policy. Neither a wire package nor a
// firmware manifest supplies a trusted executable path or ownership fact.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const binary = process.platform === 'win32' ? 'uvm-aot.exe' : 'uvm-aot';
const policy = 'checked-receiver-loans-v1';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function sources(path) {
	return readdirSync(join(root, path), { withFileTypes: true }).flatMap(entry => {
		const file = path + '/' + entry.name;
		if (entry.isDirectory()) return sources(file);
		if (!entry.isFile()) throw new Error('Expected a regular ownership audit input at ' + file);
		return [file];
	});
}

export async function auditFingerprint() {
	const { findClang } = await import('./aot.mjs');
	const clang = findClang();
	const run = (program, ...args) => execFileSync(program, args, {
		cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30000
	}).trim();
	const inputs = [
		'Cargo.toml', 'Cargo.lock', 'aot/Cargo.toml', 'runtime/Cargo.toml', 'package-lock.json',
		'tools/aot.mjs', 'tools/check-ownership-asan.mjs', 'tools/ownership-audit.mjs',
		'tools/firmware.mjs', 'tools/verify-firmware.mjs', 'tools/protocol.mjs',
		...['compiler', 'aot/src', 'aot/prelude', 'runtime/src'].flatMap(sources),
	].sort().map(name => [name, sha(readFileSync(join(root, name)))]);
	const runtime = join(run(clang, '-print-resource-dir'), 'lib', 'windows');
	for (const name of ['clang_rt.asan_dynamic-x86_64.lib', 'clang_rt.asan_dynamic_runtime_thunk-x86_64.lib',
		'clang_rt.asan_dynamic-x86_64.dll']) inputs.push([name, sha(readFileSync(join(runtime, name)))]);
	const tools = [process.version, run('cargo', '-Vv'), run(process.env.RUSTC || 'rustc', '-vV'),
		run('rustup', 'run', 'nightly', 'rustc', '-vV'), run(clang, '--version'),
		run(clang, '-print-resource-dir'), process.env.RUSTFLAGS ?? '', process.env.CARGO_ENCODED_RUSTFLAGS ?? ''];
	return sha(JSON.stringify({ policy, inputs, tools }));
}

export function auditReceipt(proof, emitter) {
	return { policy, proof, emitterSha256: sha(readFileSync(emitter)) };
}

export function validateAuditReceipt(expected, receipt, recorded) {
	for (const item of [receipt, recorded]) {
		if (item?.policy !== policy || item.proof !== expected.proof || item.emitterSha256 !== expected.emitterSha256)
			throw new Error('D7 ownership evidence is missing or stale. Re-run node tools/check-ownership-asan.mjs --enable');
	}
	return expected;
}

export async function selectEmitter(target, fixed, manifest) {
	// Reverification follows the manifest independent of the caller's
	// opt-in environment. Default builds never inspect or spawn audit tools.
	const requested = manifest === undefined ? process.env.SILICTS_D7 === '1' : manifest.ownershipAudit !== undefined;
	if (!requested) return { emitter: join(target, 'release', binary) };
	if (!fixed) throw new Error('D7 requires fixed-shape typed AOT output');
	const approved = join(target, 'ownership-audit', 'enabled');
	const emitter = join(approved, 'release', binary);
	const record = join(approved, 'checked.json');
	if (!existsSync(record) || !existsSync(emitter))
		throw new Error('D7 is not enabled. Run node tools/check-ownership-asan.mjs --enable after the parity checks');
	const expected = auditReceipt(await auditFingerprint(), emitter);
	return { emitter, ownershipAudit: validateAuditReceipt(expected, JSON.parse(readFileSync(record, 'utf8')),
		manifest === undefined ? expected : manifest.ownershipAudit) };
}
