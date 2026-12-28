// SilicTS host and firmware AOT lowering policy. Project license not selected.
import { open } from 'node:fs/promises';
import { CURRENT_PACKAGE_MAGIC, CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';

export const TYPED_AOT_ABI_VERSION = 10;

/**
 * The emitted function behind a symbol of the target object. LLVM can
 * specialize an internal function for some of its calls and adds a number to
 * the name of each copy. An original that nothing calls any more disappears.
 */
export const emittedFunction = symbol => symbol.replace(/(?:(?:\.specialized)?\.\d+)+$/, '');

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

// The firmware builder needs the ABI before it selects emission options.
// Confirm that prediction against the emitted module before linking.
export function expectedAotLowering(packageVersion) {
	if (packageVersion !== CURRENT_PACKAGE_VERSION)
		throw new Error(`Expected a UVM${CURRENT_PACKAGE_VERSION} package. Rebuild from source with the current compiler.`);
	return { aotAbiVersion: TYPED_AOT_ABI_VERSION };
}

export function aotLoweringMetadata(llvm, packageVersion) {
	const aotAbiVersion = Number(/^; AOT ABI (\d+),/m.exec(llvm)?.[1]);
	const metadata = expectedAotLowering(packageVersion);
	const expected = metadata.aotAbiVersion;
	if (aotAbiVersion !== expected)
		throw new Error(`Expected AOT ABI ${expected} in generated LLVM IR for UVM${packageVersion}`);
	if (aotAbiVersion === TYPED_AOT_ABI_VERSION && llvm.startsWith('; All bitwise operations lowered natively.\n'))
		metadata.nativeBitwise = true;
	return metadata;
}

// Inspect the emitter's own header without loading a large IR file twice.
export async function readAotLowering(path, binary) {
	const handle = await open(path, 'r');
	try {
		const { buffer, bytesRead } = await handle.read(Buffer.alloc(256), 0, 256, 0);
		return aotLoweringMetadata(buffer.toString('utf8', 0, bytesRead), requireCurrentPackage(binary));
	} finally { await handle.close(); }
}
