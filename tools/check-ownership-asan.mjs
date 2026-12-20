// SilicTS isolated D7 audit. Instrument the application and Rust runtime.
// --prepare issues a package-locked board probe. --enable also requires device evidence.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSource } from '../compiler/index.mjs';
import { cargoNativeLinkArgs, findClang } from './aot.mjs';
import { auditFingerprint, auditReceipt, deviceDigest, trialReceipt, verifyLoanCoverage } from './ownership-audit.mjs';
import { decodeOutput } from './protocol.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const target = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target', 'ownership-audit');
const release = join(target, 'release');
const rustc = execFileSync('rustup', ['which', '--toolchain', 'nightly', 'rustc'], { encoding: 'utf8', windowsHide: true }).trim();
const triple = 'x86_64-pc-windows-msvc';
const env = { ...process.env, RUSTC: rustc, CARGO_TARGET_DIR: target, CARGO_PROFILE_RELEASE_LTO: 'off',
	CARGO_PROFILE_RELEASE_OPT_LEVEL: '1', SILICTS_D7_AUDIT: '1' };
const exec = (cmd, args, options = {}) => execFileSync(cmd, args, {
	cwd: root, windowsHide: true, timeout: 600000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env, ...options
});
if (!exec(rustc, ['-vV']).split(/\r?\n/).includes('host: ' + triple))
	throw new Error('This AddressSanitizer host link requires Windows x64 with MSVC');
const enable = process.argv.includes('--enable');
const prepare = process.argv.includes('--prepare');
if (enable && prepare) throw new Error('Prepare the isolated probe before the board session. Enable only after it passes.');
const trial = join(target, 'trial');
const proof = enable || prepare ? await auditFingerprint() : undefined;
const deviceSha256 = enable ? await deviceDigest(trial, proof) : undefined;
const clang = findClang();
const lib = join(exec(clang, ['-print-resource-dir']).trim(), 'lib', 'windows');
for (const [pkg, filter] of [['uvm-runtime', 'borrow_report_requires'], ['uvm-aot', 'ownership::tests']]) {
	const output = exec('cargo', ['test', '--lib', '-p', pkg, '--features', 'ownership-audit', filter]);
	assert.match(output, /test result: ok\. [1-9]\d* passed/, output);
}
exec('cargo', ['build', '--release', '-p', 'uvm-runtime', '-p', 'uvm-aot',
	'--features', 'uvm-aot/ownership-audit', '--message-format=json']);
// Build the final application's Rust runtime with ASan. Dependencies,
// the control interpreter and the compiler are ordinary host executables.
const sanitizer = ['-Zsanitizer=address', '-Zexternal-clangrt'];
// Grouped pages have separate alias counters. Exercise dense allocation and
// sparse drops directly, even if no borrowed receiver needs a page.
const linkRuntime = [join(lib, 'clang_rt.asan_dynamic-x86_64.lib'),
	'/WHOLEARCHIVE:' + join(lib, 'clang_rt.asan_dynamic_runtime_thunk-x86_64.lib')];
const tests = exec('cargo', ['rustc', '--profile', 'test', '--lib', '-p', 'uvm-runtime',
	'--features', 'reuse-scalar-block', '--message-format=json', '--', ...sanitizer,
	...linkRuntime.flatMap(arg => ['-C', 'link-arg=' + arg])]);
const harness = tests.trim().split(/\r?\n/).map(line => JSON.parse(line)).find(msg =>
	msg.reason === 'compiler-artifact' && msg.target.name === 'uvm_runtime' && msg.profile.test && msg.executable);
assert.ok(harness, 'Missing instrumented scalar heap test harness');
const heapChecks = exec(harness.executable, ['typed::heap::tests::', '--test-threads=1'],
	{ env: { ...env, PATH: lib + ';' + env.PATH } });
for (const test of ['grouped_records_release_per_identity_and_bound_fragmentation',
	'grouped_pages_share_the_exact_size_pool_after_the_last_alias_drops',
	'grouped_hits_preserve_both_interleaved_layout_descriptors',
	'emplace_run_returns_adjacent_bodies_and_retains_old_and_new_aliases',
	'emplace_run_declines_without_partial_publication_or_excess_page_slack',
	'sparse_drops_preserve_grouped_slot_addresses_and_values']) {
	assert.ok(heapChecks.includes('::' + test + ' ... ok'), 'Missing ASan heap coverage for ' + test);
}
console.log('Checked scalar page allocation and alias release under AddressSanitizer.');
const messages = exec('cargo', ['rustc', '--lib', '--release', '-p', 'uvm-runtime',
	'--features', 'ownership-audit', '--message-format=json', '--', ...sanitizer, '--emit=llvm-ir']);
const nativeArgs = await cargoNativeLinkArgs(target, { messages });
const deps = join(release, 'deps');
// Check only the codegen units from the rlib actually passed to rustc.
// Cargo can retain older host IR in deps after a toolchain or flag change.
const rlib = join(release, 'libuvm_runtime.rlib');
const entries = readdirSync(deps);
const archive = entries.find(name => {
	if (!/^libuvm_runtime-[\da-f]+\.rlib$/.test(name)) return false;
	const path = join(deps, name);
	return statSync(path).size === statSync(rlib).size && readFileSync(path).equals(readFileSync(rlib));
});
assert.ok(archive, 'No matching build artifact for the instrumented runtime');
const prefix = archive.slice(3, -5);
const sanitized = entries.filter(name => name.startsWith(prefix + '.') && name.endsWith('.ll')).some(name => {
	const ir = readFileSync(join(deps, name), 'utf8');
	return ir.split(/^define /m).some(fn => {
		const head = fn.slice(0, fn.indexOf('\n'));
		return /checked_field_body/.test(head) &&
			/@__asan_(?:report_)?load/.test(fn.slice(0, fn.indexOf('\n}')));
	});
});
assert.ok(sanitized, 'Rust ASan instrumentation of the actual record read path is required');
const out = join(root, 'out');
mkdirSync(out, { recursive: true });
const tmp = mkdtempSync(join(out, 'ownership-asan-'));

// Reusing one mutable receiver produces checked scalar snapshots. The
// mixed record keeps a traced root beside the two native scalar fields.
const source = `
function inspect(x:i32, y:i32):i32 {
	let p={x,y};
	const a=p.x;
	const b=p.y;
	return a+b;
}
// Observe identity after the field reads. Otherwise the optimizer can
// replace the entire receiver with scalars and leave no loan to audit.
function mixed(x:i32, y:i32, name:string):i32 {
	let p={x,y,name};
	const alias=p;
	const a=p.x;
	const b=p.y;
	const sum=a-b+p.x-alias.x;
	return alias===p ? sum : 0;
}
function repeat(x:i32, y:i32):i32 {
	let p={x,y};
	const alias=p;
	const sum=p.x+p.y+alias.x+alias.y;
	return alias===p ? sum : 0;
}
function conditional(x:i32,y:i32):i32 {
	if (x<0) return y;
	let p={x,y};
	const sum=p.x+p.y+p.x+p.y;
	// Replace the owner after its last read. The early exit never borrows.
	p={x:y,y:x};
	return sum+p.x-y;
}
// An inlined two-field record argument snapshots its receiver, then
// evaluates a scalar argument before issuing both checked field reads.
interface Pair { x:i32; y:i32; }
function sumPair(p:Pair, extra:i32):i32 { return p.x+p.y+extra; }
function grouped(x:i32,y:i32):i32 {
	let p={x,y};
	const alias=p;
	// Exercise verified arithmetic during setup while preserving the control sum.
	const result=sumPair(p, -x + x + 4);
	// Reuse the dead receiver temporary before the identity check can move
	// p away. The two checked reads must complete while p is still live.
	const check=p.x;
	return alias===p ? result+check-x : 0;
}
console.log(inspect(17,25), mixed(17,25,'clock'), repeat(17,25), conditional(17,25), conditional(-1,25), grouped(17,25));
`;
// Insert one extra checked, read-only probe for each actual loan. The
// scalar helper itself is in Rust. Instrumenting the caller's stack slot
// alone cannot catch a dangling record pointer inside that helper.
function probeLoans(ir, selections) {
	let body = '';
	for (const [index, [site, id, pc, owner, operand]] of selections.entries()) {
		const probe = 'd7_probe_' + index;
		const kind = (Number(operand) >>> 16) & 255;
		const width = [0,8,8,16,16,32,32,64,64,32,64,64,8][kind];
		assert.ok(width, site);
		let hits = 0;
		ir = ir.replace(/^define [^\n]*@uvm_aot_fn_(\d+)(?:_\w+)?\(ptr %ctx\)[^\n]*\{\n[\s\S]*?^\}/gm,
			(fn, current) => current !== id ? fn : fn.replace(
				/^[ \t]*%[\w.]+_(\d+) = call i32 @uvm_aot_field_get(?:_scalar)?\(ptr %ctx, i32 \d+, i32 (\d+), i32 (\d+)[^\n]*$/gm,
				(line, at, receiver, desc) => {
					if (at !== pc || receiver !== owner || (Number(desc) & 0xffffff) !== Number(operand)) return line;
					hits++;
					return '  call void @' + probe + '(ptr %ctx)\n' + line;
				}));
		assert.ok(hits, 'No generated checked field read at ' + site + ' for reader PC ' + pc);
		body += '\ndefine internal void @' + probe + '(ptr %ctx) noinline {\n' +
			'entry:\n  %addr = call ptr @uvm_aot_try_scalar_field(ptr %ctx, i32 ' + owner + ', i32 ' + operand + ')\n' +
			'  %missing = icmp eq ptr %addr, null\n  br i1 %missing, label %bad, label %load\n' +
			'bad:\n  call void @llvm.trap()\n  unreachable\n' +
			'load:\n  %word = load volatile i' + width + ', ptr %addr, align 1\n  ret void\n}\n';
	}
	if (!ir.includes('@llvm.trap()')) body += 'declare void @llvm.trap()\n';
	return ir + body;
}

function frames(run) {
	const result = decodeOutput(run.stdout);
	assert.equal(result.length, 11);
	for (const frame of result) {
		assert.equal(frame.faulted, false, JSON.stringify(frame.failure));
		assert.deepEqual(frame.logs, ['42 -8 84 84 25 46']);
	}
}
try {
	const run = (cmd, args, options = {}) => exec(cmd, args, { cwd: tmp, ...options });
	const capture = (cmd, args, input) => {
		const result = spawnSync(cmd, args, { cwd: tmp, input, windowsHide: true, timeout: 60000,
			encoding: 'latin1', env: { ...env, PATH: lib + ';' + env.PATH } });
		assert.ifError(result.error);
		assert.equal(result.status, 0, result.stderr);
		return result;
	};
	const input = 'reset\n'.repeat(10) + 'quit\n';
	writeFileSync(join(tmp, 'check.uvm'), compileSource(source, { fileName: 'check.ts' }));
	const emitArgs = ['check.uvm', '--emit-llvm', 'check.ll', '--emit-host',
		'check.rs', '--target-triple', triple, '--fixed-shape'];
	const build = capture(join(release, 'uvm-aot.exe'), emitArgs);
	const lifetime = JSON.parse(capture(join(release, 'uvm-aot.exe'), ['check.uvm', '--describe-lifetimes']).stdout);
	const selected = verifyLoanCoverage(build.stderr, lifetime);
	const loans = selected.map(m => m[0]);
	const interpreted = capture(join(release, 'uvm-runtime.exe'), ['check.uvm'], input);
	frames(interpreted);
	const expectedCounts = new Map();
	for (const site of loans) {
		const records = interpreted.stderr.split(/\r?\n/).filter(line => line.startsWith('D7 shadow ' + site + ' '));
		assert.equal(records.length, 11, site);
		const countsAtSite = [];
		expectedCounts.set(site, countsAtSite);
		for (const record of records) {
			const counts = /present=(\d+) loaned=(\d+)/.exec(record);
			assert.ok(counts && Number(counts[2]) > 0 && Number(counts[1]) === Number(counts[2]) + 1, record);
			countsAtSite.push(Number(counts[2]));
		}
	}
	// First link and run the unmodified generated code and its sanitized
	// runtime. Then instrument the exact same PCs with additional probes.
	const original = readFileSync(join(tmp, 'check.ll'), 'utf8');
	for (const probe of [false, true]) {
		const ir = probe ? probeLoans(original, selected) : original;
		writeFileSync(join(tmp, 'check.ll'), ir.replace(/^(define [^\n]+?\))([^\n]*\{)$/gm, '$1 sanitize_address$2'));
		run(clang, ['-x', 'ir', '-O1', '-fsanitize=address', '-S', '-emit-llvm', 'check.ll', '-o', 'checked.ll']);
		const checked = readFileSync(join(tmp, 'checked.ll'), 'utf8');
		if (probe) for (const [index, site] of loans.entries()) {
			const body = checked.split(/^define /m).find(body => body.split('\n')[0].includes('@d7_probe_' + index + '('));
			assert.ok(body, 'Missing compiled loan probe ' + site);
			assert.match(body, /call void @__asan_report_load/, site);
			assert.match(body, /load volatile i(?:8|16|32|64)/, site);
		}
		run(clang, ['-x', 'ir', '-O0', '-c', 'checked.ll', '-o', 'check.obj']);
		const link = ['check.obj', join(lib, 'clang_rt.asan_dynamic-x86_64.lib'),
			'/WHOLEARCHIVE:' + join(lib, 'clang_rt.asan_dynamic_runtime_thunk-x86_64.lib')];
		run(rustc, [...sanitizer, '--edition=2021', '--crate-name', 'uvm_aot_application', 'check.rs', '--extern',
			'uvm_runtime=' + rlib, '-L', 'dependency=' + join(release, 'deps'),
			...nativeArgs, '-C', 'lto=off', '-C', 'opt-level=2', ...link.flatMap(arg => ['-C', 'link-arg=' + arg]), '-o', 'check.exe']);
		const native = capture(join(tmp, 'check.exe'), [], input);
		frames(native);
		const observations = native.stderr.split(/\r?\n/);
		for (const [site, id, pc, owner, operand] of selected) {
			const prefix = 'D7 native function=' + id + ' read=' + pc + ' owner=' + owner +
				' operand=' + operand + ' count=';
			const counts = observations.filter(line => line.startsWith(prefix)).map(line => Number(line.slice(prefix.length)));
			assert.deepEqual(counts, expectedCounts.get(site), 'Actual native reference counts disagree at ' + site +
				'\n' + observations.filter(line => line.startsWith('D7 native')).slice(0, 12).join('\n'));
		}
	}
	console.log('Checked', loans.length, 'verified loans, shadow counts and instrumented Rust and LLVM reads across 11 starts per executable.');
	if (prepare) {
		// Compile the same source and board as the frozen control. Pin all
		// bytes in this audit emitter, including the target and driver IDs.
		mkdirSync(trial, { recursive: true });
		const file = join(trial, 'probe.uvm');
		exec(process.execPath, ['tools/silicts.mjs', 'build', 'examples/benchmark/ownership.ts',
			'--target', 'ES3C28P', '-o', file]);
		const bytes = readFileSync(file).toString('hex');
		assert.ok(bytes.length > 0 && bytes.length < 32700, 'D7 board probe exceeds the build environment limit');
		exec('cargo', ['build', '--release', '-p', 'uvm-aot', '--features', 'ownership-audit'],
			{ env: { ...process.env, CARGO_TARGET_DIR: trial, SILICTS_D7_TRIAL: proof, SILICTS_D7_TRIAL_PACKAGE: bytes } });
		const emitter = join(trial, 'release', 'uvm-aot.exe');
		const args = ['--ownership-proof', proof, '--emit-llvm', 'probe.ll', '--fixed-firmware',
			'--emit-registration', 'probe.rs', '--emit-fixed-image', 'probe.fixed', '--target-triple', 'xtensa-esp-elf'];
		const board = capture(emitter, [file, ...args]);
		const plan = JSON.parse(capture(emitter, [file, '--describe-lifetimes']).stdout);
		verifyLoanCoverage(board.stderr, plan);
		// Even with the right proof an unrelated program must be rejected.
		assert.throws(() => run(emitter, ['check.uvm', ...args], { env: process.env, stdio: 'pipe' }),
			/only accepts the audited device probe/);
		assert.equal(await auditFingerprint(), proof, 'Sources changed during board probe preparation');
		const previous = join(trial, 'parity.json');
		if (existsSync(previous)) renameSync(previous, join(trial, 'parity-' + Date.now() + '.json'));
		writeFileSync(join(trial, 'checked.json'), JSON.stringify(trialReceipt(proof, trial)) + '\n');
		console.log('D7 device probe ready. Include ownership in the board session controls.');
	}
	if (enable) {
		// A separate target keeps ordinary builds unmodified. Refuse to
		// promote a tool if its inputs changed during either build.
		const approved = join(target, 'enabled');
		const emitter = join(approved, 'release', 'uvm-aot.exe');
		assert.equal(await auditFingerprint(), proof, 'Sources or toolchain changed during the audit');
		exec('cargo', ['build', '--release', '-p', 'uvm-aot', '--features', 'ownership-elision'],
			{ env: { ...process.env, CARGO_TARGET_DIR: approved, SILICTS_D7_AUDITED: proof } });
		const receipt = { ...auditReceipt(proof, emitter), deviceSha256 };
		run(emitter, [...emitArgs, '--ownership-proof', proof], { env: process.env });
		assert.ok(original === readFileSync(join(tmp, 'check.ll'), 'utf8'),
			'Production and audited D7 code generation differ');
		assert.equal(await auditFingerprint(), proof, 'Sources or toolchain changed during production build');
		assert.deepEqual({ ...auditReceipt(proof, emitter), deviceSha256: await deviceDigest(trial, proof) }, receipt, 'Production emitter changed during verification');
		writeFileSync(join(approved, 'checked.json'), JSON.stringify(receipt) + '\n');
		console.log('Audited emitter ready. Use SILICTS_D7=1 for fixed-shape AOT or native firmware builds.');
	}
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
