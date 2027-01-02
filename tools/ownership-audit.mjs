// D7 is an opt-in host emission policy. Neither a wire package nor a
// firmware manifest supplies a trusted executable path or ownership fact.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const binary = process.platform === 'win32' ? 'uvm-aot.exe' : 'uvm-aot';
const policy = 'checked-receiver-loans-v4';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

// The two page configurations compile different layout switches. Require
// their own witnesses, plus the shared alias case in each isolated run.
export function verifyScalarPageCoverage(runHarness) {
	const shared = 'emplace_run_can_start_from_a_single_aliased_identity';
	const baseline = 'emplace_run_switches_completed_layouts_without_changing_survivors';
	const speed = ['grouped_records_release_per_identity_and_bound_fragmentation',
		'grouped_pages_share_the_exact_size_pool_after_the_last_alias_drops',
		'grouped_hits_preserve_both_interleaved_layout_descriptors',
		'emplace_run_returns_adjacent_bodies_and_retains_old_and_new_aliases',
		'emplace_run_declines_without_partial_publication_or_excess_page_slack',
		'sparse_drops_preserve_grouped_slot_addresses_and_values'];
	const passed = name => 'test typed::heap::tests::' + name + ' ... ok';
	for (const [feature, required, excluded] of [
		['scalar-pages', [baseline, shared], speed],
		['reuse-scalar-block', [...speed, shared], [baseline]],
	]) {
		const lines = new Set(runHarness(feature).split(/\r?\n/));
		for (const name of required) {
			if (!lines.has(passed(name))) throw new Error('Missing ASan heap coverage for ' + feature + ': ' + name);
		}
		if (excluded.some(name => lines.has(passed(name)))) throw new Error('Mixed ASan heap configurations for ' + feature);
	}
}

// Both the ASan host and package-locked trial must select actual receiver
// loans. Repeated log lines or two independent copies cannot prove that
// a single owner survives setup and multiple reads.
export function verifyLoanCoverage(stderr, lifetime) {
	const selected = Array.from(stderr.matchAll(
		/D7 borrow (function=(\d+) pc=\d+ read=(\d+)) owner=(\d+) operand=(\d+)/g), m => m.slice(1));
	for (const name of ['mixed', 'repeat', 'conditional']) {
		const id = lifetime.functions.find(fn => fn.name === name)?.id;
		if (!selected.some(([, fn]) => Number(fn) === id)) throw new Error('No exercised loan for ' + name);
	}
	const grouped = lifetime.functions.find(fn => fn.name === 'grouped');
	const receivers = new Map();
	for (const [site, fn, read, owner] of selected) {
		const pc = Number(/ pc=(\d+) /.exec(site)[1]);
		const plan = lifetime.functions[fn];
		if (plan?.id !== Number(fn) || !plan.borrowCandidates.some(c =>
			c.pc === pc && c.read === Number(read) && c.owner === Number(owner))) {
			throw new Error('No independent liveness evidence for ' + site);
		}
		if (plan === grouped && plan.borrowCandidates.some(c => c.pc === pc &&
			c.read === Number(read) && c.owner === Number(owner) && c.arithmetic === true)) {
			const key = pc + '/' + owner;
			if (!receivers.has(key)) receivers.set(key, { pc, reads: new Set() });
			receivers.get(key).reads.add(Number(read));
		}
	}
	if (![...receivers.values()].some(({ pc, reads }) => reads.size >= 2 && Math.min(...reads) > pc + 1)) {
		throw new Error('Missing a verified receiver with arithmetic setup and multiple distinct field reads');
	}
	return selected;
}

function sources(path) {
	return readdirSync(join(root, path), { withFileTypes: true }).flatMap(entry => {
		const file = path + '/' + entry.name;
		if (entry.isDirectory()) return sources(file);
		if (!entry.isFile()) throw new Error('Expected a regular ownership audit input at ' + file);
		return [file];
	});
}

// Limit the platform root to stable build inputs. Never fingerprint a Cargo
// target, a generated sdkconfig or a temporary IDF project in that tree.
function firmwareSources() {
	const platform = 'platforms/esp-idf';
	return [
		...sources(platform + '/main'), ...sources(platform + '/src'),
		...readdirSync(join(root, platform)).filter(name =>
			/^(?:Cargo\.(?:toml|lock)|build\.rs|sdkconfig(?:\.[\w-]+)*\.defaults|partitions[\w-]*\.csv)$/.test(name))
			.map(name => platform + '/' + name),
		...readdirSync(join(root, 'tools')).filter(name => /^(?:firmware|aot|board-kit)(?:-[\w-]+)?\.mjs$/.test(name))
			.map(name => 'tools/' + name),
		'hardware/boards/ES3C28P.json', 'tools/setup-esp.mjs', 'tools/upload-firmware.mjs', 'tools/board_capture.py',
	];
}

export async function auditFingerprint() {
	const { findClang } = await import('./aot.mjs');
	const clang = findClang();
	const run = (program, ...args) => execFileSync(program, args, {
		cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30000
	}).trim();
	// Select the exact cross tools used by firmware.mjs, including explicit
	// UVM_ESP_* overrides. Only opt-in board audits resolve these tools.
	const { ensureEspTools } = await import('./setup-esp.mjs');
	const esp = await ensureEspTools({ setup: false });
	const cross = ['rustc', 'cargo', 'clang'].map(name => [name, execFileSync(esp[name],
		[name === 'rustc' ? '-vV' : '--version'], {
			cwd: root, env: esp.env, encoding: 'utf8', windowsHide: true, timeout: 30000
		}).trim()]);
	// Espressif ships a chip-specific GCC launcher and a common compiler.
	// Fingerprint both without depending on launcher execution or Git ownership
	// of the cached IDF checkout.
	cross.push(['gcc', sha(readFileSync(esp.gcc))]);
	for (const tool of ['gcc', 'ld']) {
		const file = join(dirname(esp.gcc), 'xtensa-esp-elf-' + tool + (process.platform === 'win32' ? '.exe' : ''));
		if (existsSync(file)) cross.push(['xtensa-' + tool, sha(readFileSync(file))]);
	}
	for (const file of ['tools/cmake/version.cmake', 'tools/idf.py']) cross.push([file, sha(readFileSync(join(esp.idf, file)))]);
	const inputs = [
		'Cargo.toml', 'Cargo.lock', 'aot/Cargo.toml', 'runtime/Cargo.toml', 'package-lock.json',
		'tools/check-ownership-asan.mjs', 'tools/ownership-audit.mjs', 'tools/verify-firmware.mjs', 'tools/protocol.mjs',
		'examples/benchmark/src/ownership.ts', ...firmwareSources(),
		...['compiler', 'aot/src', 'aot/prelude', 'runtime/src'].flatMap(sources),
	].sort().map(name => [name, sha(readFileSync(join(root, name)))]);
	const runtime = join(run(clang, '-print-resource-dir'), 'lib', 'windows');
	for (const name of ['clang_rt.asan_dynamic-x86_64.lib', 'clang_rt.asan_dynamic_runtime_thunk-x86_64.lib',
		'clang_rt.asan_dynamic-x86_64.dll']) inputs.push([name, sha(readFileSync(join(runtime, name)))]);
	const tools = [process.version, run('cargo', '-Vv'), run(process.env.RUSTC || 'rustc', '-vV'),
		run('rustup', 'run', 'nightly', 'rustc', '-vV'), run(clang, '--version'),
		run(clang, '-print-resource-dir'), process.env.RUSTFLAGS ?? '', process.env.CARGO_ENCODED_RUSTFLAGS ?? ''];
	return sha(JSON.stringify({ policy, inputs, tools, cross }));
}

export function auditReceipt(proof, emitter) {
	return { policy, proof, emitterSha256: sha(readFileSync(emitter)) };
}

// A trial receipt describes an isolated, package-locked emitter. Never
// accept it as a production audit, even when both use the same sources.
export function validateAuditReceipt(expected, receipt, recorded) {
	for (const item of [receipt, recorded]) {
		if (item?.policy !== policy || item.proof !== expected.proof || item.emitterSha256 !== expected.emitterSha256 ||
			item.trial !== expected.trial || item.packageSha256 !== expected.packageSha256 ||
			item.deviceSha256 !== expected.deviceSha256)
			throw new Error('D7 ownership evidence is missing or stale. Re-run node tools/check-ownership-asan.mjs --enable');
	}
	return expected;
}

export function trialReceipt(proof, folder) {
	return { ...auditReceipt(proof, join(folder, 'release', binary)), trial: true,
		packageSha256: sha(readFileSync(join(folder, 'probe.uvm'))) };
}

export async function deviceDigest(folder, proof, waves) {
	const expected = trialReceipt(proof, folder);
	const receipt = JSON.parse(readFileSync(join(folder, 'checked.json'), 'utf8'));
	validateAuditReceipt(expected, receipt, receipt);
	const bytes = readFileSync(join(folder, 'parity.json'));
	const evidence = JSON.parse(bytes);
	if (evidence?.restored !== true || evidence.proof !== proof || evidence.emitterSha256 !== expected.emitterSha256 ||
		evidence.packageSha256 !== expected.packageSha256 || typeof evidence.capture !== 'string' ||
		![evidence.binarySha256, evidence.sessionSha256, evidence.captureSha256].every(hash =>
			typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash)))
		throw new Error('D7 requires matching board evidence and a verified restore');
	const { verifyOwnershipParity } = await import('./board-kit.mjs');
	await verifyOwnershipParity(evidence, waves);
	return sha(bytes);
}

export async function selectEmitter(target, fixed, manifest) {
	// Reverification follows the manifest independent of the caller's
	// opt-in environment. Default builds never inspect or spawn audit tools.
	const trial = manifest === undefined ? process.env.SILICTS_D7 === 'trial' : manifest.ownershipAudit?.trial === true;
	const requested = manifest === undefined ? trial || process.env.SILICTS_D7 === '1' : manifest.ownershipAudit !== undefined;
	if (!requested) return { emitter: join(target, 'release', binary) };
	if (!fixed) throw new Error('D7 requires fixed-shape typed AOT output');
	const trialFolder = join(target, 'ownership-audit', 'trial');
	const approved = trial ? trialFolder : join(target, 'ownership-audit', 'enabled');
	const emitter = join(approved, 'release', binary);
	const record = join(approved, 'checked.json');
	if (!existsSync(record) || !existsSync(emitter))
		throw new Error('D7 is not enabled. Run node tools/check-ownership-asan.mjs --enable after the parity checks');
	const proof = await auditFingerprint();
	const expected = trial ? trialReceipt(proof, approved) :
		{ ...auditReceipt(proof, emitter), deviceSha256: await deviceDigest(trialFolder, proof) };
	return { emitter, ownershipAudit: validateAuditReceipt(expected, JSON.parse(readFileSync(record, 'utf8')),
		manifest === undefined ? expected : manifest.ownershipAudit) };
}
