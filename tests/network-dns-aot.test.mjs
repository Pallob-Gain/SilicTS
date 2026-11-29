// SilicTS LLVM hostname lookup and transport parity. No license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';
import { buildAot, findClang } from '../tools/aot.mjs';
import { startHost } from './network-fixtures.mjs';
import { dnsPeers, dnsSource, dnsConversation } from './network-dns-fixtures.mjs';
const root = resolve(import.meta.dirname, '..');
let clang, missing;
try { clang = findClang(); } catch (error) { missing = error.message; }
test('LLVM O0/O2 preserve DNS lookup, validated hostname connects, TLS identity and reset', {
	skip: missing && process.env.UVM_REQUIRE_LLVM !== '1' ? missing : false, timeout: 600000,
}, async () => {
	assert.ok(clang, missing);
	const peers = await dnsPeers(root);
	try {
		await mkdir(join(root, 'out'), { recursive: true });
		const directory = await mkdtemp(join(root, 'out', 'network-dns-aot-'));
		const input = join(directory, 'app.uvm');
		await writeFile(input, compileSource(dnsSource(peers), { fileName: join(directory, 'main.ts'), target: 'desktop' }));
		for (const opt of ['0', '2']) {
			const result = await buildAot({ input, clang, opt, output: join(directory, `dns-${opt}${process.platform === 'win32' ? '.exe' : '.native'}`) }, { build: opt === '0', quiet: true });
			const app = startHost(result.output, [], root);
			try { await dnsConversation(app); } finally { await app.stop(); }
		}
	} finally { await peers.close(); }
});
