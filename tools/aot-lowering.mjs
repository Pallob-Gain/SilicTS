// SilicTS host and firmware AOT lowering policy. Project license not selected.
import { open } from 'node:fs/promises';

export const TYPED_AOT_ABI_VERSION = 10;

// Only LLVM emission consumes this option. Package inspection and validation
// always use the same verified bytecode, including for a legacy build.
export function aotLoweringArgs({ legacyLowering = false }, mode = 'aot') {
	if (typeof legacyLowering !== 'boolean') throw new Error('legacyLowering must be a boolean');
	if (legacyLowering && mode !== 'aot') throw new Error('--legacy-lowering requires --mode aot');
	return legacyLowering ? ['--legacy-lowering'] : [];
}

// The firmware builder needs the ABI before it selects emission options.
// Confirm that prediction against the emitted module before linking.
export function expectedAotLowering(packageVersion, legacyLowering = false) {
	return { aotAbiVersion: packageVersion === 38 && !legacyLowering ? TYPED_AOT_ABI_VERSION : 8, legacyLowering };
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
		return aotLoweringMetadata(buffer.toString('utf8', 0, bytesRead), binary.readUInt16LE(4), options.legacyLowering);
	} finally { await handle.close(); }
}
