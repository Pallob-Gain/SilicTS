// SilicTS host and firmware AOT lowering policy. Project license not selected.
import { open } from 'node:fs/promises';
import { CURRENT_PACKAGE_MAGIC, CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';

export const TYPED_AOT_ABI_VERSION = 10;

// Fail before toolchain setup or output creation. The Rust verifier still
// validates the complete package before it is used.
export function requireCurrentPackage(binary) {
	const expected = `Expected a UVM${CURRENT_PACKAGE_VERSION} package. Rebuild from source with the current compiler.`;
	const magic = binary.toString('latin1', 0, 4);
	if (binary.length >= 4 && !/^UVM[1-9A-Za-z]$/.test(magic))
		throw new Error(`invalid package magic. ${expected}`);
	if (binary.length < 16) throw new Error(`truncated package. ${expected}`);
	if (magic !== CURRENT_PACKAGE_MAGIC || binary.readUInt16LE(4) !== CURRENT_PACKAGE_VERSION ||
		binary.readUInt16LE(6) !== CURRENT_PACKAGE_VERSION)
		throw new Error(`unsupported package version or native ABI. ${expected}`);
	return CURRENT_PACKAGE_VERSION;
}

// Package validation always runs before LLVM emission.
export function aotLoweringArgs({ legacyLowering = false }, mode = 'aot') {
	if (typeof legacyLowering !== 'boolean') throw new Error('legacyLowering must be a boolean');
	if (legacyLowering && mode !== 'aot') throw new Error('--legacy-lowering requires --mode aot');
	return legacyLowering ? ['--legacy-lowering'] : [];
}

// The firmware builder needs the ABI before it selects emission options.
// Confirm that prediction against the emitted module before linking.
export function expectedAotLowering(packageVersion, legacyLowering = false) {
	if (packageVersion !== CURRENT_PACKAGE_VERSION)
		throw new Error(`Expected a UVM${CURRENT_PACKAGE_VERSION} package. Rebuild from source with the current compiler.`);
	if (legacyLowering)
		throw new Error('UVM' + packageVersion + ' machine numbers require typed AOT without --legacy-lowering');
	return { aotAbiVersion: TYPED_AOT_ABI_VERSION, legacyLowering: false };
}

export function aotLoweringMetadata(llvm, packageVersion, legacyLowering = false) {
	const aotAbiVersion = Number(/^; AOT ABI (\d+),/m.exec(llvm)?.[1]);
	const metadata = expectedAotLowering(packageVersion, legacyLowering);
	const expected = metadata.aotAbiVersion;
	if (aotAbiVersion !== expected)
		throw new Error(`Expected AOT ABI ${expected} in generated LLVM IR for UVM${packageVersion}`);
	if (aotAbiVersion === TYPED_AOT_ABI_VERSION && llvm.startsWith('; All bitwise operations lowered natively.\n'))
		metadata.nativeBitwise = true;
	return metadata;
}

// Inspect the emitter's own header without loading a large IR file twice.
export async function readAotLowering(path, binary, options) {
	const handle = await open(path, 'r');
	try {
		const { buffer, bytesRead } = await handle.read(Buffer.alloc(256), 0, 256, 0);
		return aotLoweringMetadata(buffer.toString('utf8', 0, bytesRead), requireCurrentPackage(binary), options.legacyLowering);
	} finally { await handle.close(); }
}
