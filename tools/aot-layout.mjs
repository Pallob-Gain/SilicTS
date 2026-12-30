// SilicTS host and firmware AOT layout contract. Project license not selected.
import { TYPED_AOT_ABI_VERSION } from './aot-lowering.mjs';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const source = resolve(import.meta.dirname, '../aot/prelude');
export const layoutHeader = `uvm_abi${TYPED_AOT_ABI_VERSION}_layout.h`;

async function identity(header) {
	const match = /^#define UVM_LAYOUT_FINGERPRINT 0x([a-f0-9]{16})ULL$/m.exec(header);
	const version = /^#define UVM_LAYOUT_VERSION (\d+)u$/m.exec(header);
	if (!match || version?.[1] !== String(TYPED_AOT_ABI_VERSION)) throw new Error('Invalid native layout header');
	const hash = createHash('sha256');
	for (const name of ['uvm_prelude.h', 'uvm_prelude.c']) {
		hash.update(name).update('\0').update(await readFile(join(source, name))).update('\0');
	}
	return { abi: TYPED_AOT_ABI_VERSION, layoutFingerprint: match[1], preludeSha256: hash.digest('hex') };
}

// Link only referenced definitions before the normal LLVM optimization pass.
// Neither the compiler's layout table nor unused prelude routines belong in flash.
export async function buildPrelude(directory, compile) {
	const header = join(directory, layoutHeader);
	const bitcode = join(directory, 'uvm_prelude.bc');
	const nativeLayout = await identity(await readFile(header, 'utf8'));
	compile(['-std=c11', '-O2', '-ffreestanding', '-fno-exceptions', '-emit-llvm', '-c',
		join(source, 'uvm_prelude.c'), '-include', header, '-o', bitcode]);
	return { nativeLayout, link: ['-Xclang', '-mlink-builtin-bitcode', '-Xclang', bitcode] };
}

export async function verifyPrelude(record, header, expected, symbols) {
	if (header !== expected) throw new Error('Native layout differs from the verified target');
	const current = await identity(expected);
	if (record?.abi !== current.abi || record.layoutFingerprint !== current.layoutFingerprint ||
		record.preludeSha256 !== current.preludeSha256) throw new Error('Native layout or prelude fingerprint mismatch');
	if (/\b[A-Z]\s+uvm_(?:prelude_\w+|retain|release|sref_(?:retain|release)|sview_(?:of|eq_bytes)|str_eq(?:_lit)?|str_is(?:_byte)?|str_(?:count|light|ascii|follow|hold|get|set|put)|str_store|str_assign|str_add|str_at|str_code|str_next|str_integer|fnv1a|units|fmt_[iu](?:32|64))\b/.test(symbols))
		throw new Error('A native prelude symbol escaped internalization');
}
