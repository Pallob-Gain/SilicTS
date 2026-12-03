// SilicTS fixed-font validation policy. Project license not selected.

export function validateFirmwareFontValidation(manifest, description) {
	const hasFonts = (description.fonts?.length ?? 0) > 0;
	if (manifest.fontValidation === undefined && !hasFonts) return undefined;
	if (!['aot', 'vm'].includes(manifest.mode)) throw new Error('Invalid firmware mode for font validation');
	const expected = manifest.mode === 'aot' ? 'build-time' : 'load-time';
	if (manifest.fontValidation !== expected)
		throw new Error('Firmware font validation policy disagrees with execution mode');
	if (expected === 'build-time' && manifest.packageValidation?.hardware !== 'build-time')
		throw new Error('Build-time font validation requires a trusted fixed AOT package');
	if (hasFonts && JSON.stringify(manifest.fonts) !== JSON.stringify(description.fonts))
		throw new Error('Firmware font manifest disagrees with the verified package');
	return expected;
}

export function validateFirmwareFontCacheBytes(value, features) {
	if (value === undefined) return undefined;
	if (!Number.isInteger(value) || value < 0 || value > 65536)
		throw new Error('Firmware font cache bytes per instance must be an integer from 0 to 65536');
	if (typeof features?.gui !== 'boolean')
		throw new Error('Firmware font cache requires a verified GUI feature selection');
	if (!features.gui && value !== 0)
		throw new Error('Headless firmware must not reserve a font cache');
	return value;
}

/** Native tinyTTF parsing/rasterization remains linked; only the general scan is omitted. */
export function validateFirmwareFontValidatorSymbols(symbols, policy) {
	if (typeof symbols !== 'string' || !['build-time', 'load-time'].includes(policy))
		throw new Error('Invalid firmware font validation symbol inputs');
	const validators = [];
	for (const line of symbols.split(/\r?\n/)) {
		const match = /^\s*[0-9a-fA-F]+\s+[TtWw]\s+(.+?)\s*$/.exec(line);
		// Check the function's owning module, including inherent/trait methods.
		// LLVM identical-code folding leaves alloc::Vec/RawVec aliases whose
		// generic type arguments mention font_validation, even after every scan
		// body is removed. Those aliases are shared allocation glue, not scans.
		if (match && /^<?uvm_runtime::font_validation::/.test(match[1])) validators.push(match[1]);
	}
	if (policy === 'build-time' && validators.length)
		throw new Error(`Fixed AOT firmware retained build-time font validators: ${validators.join(', ')}`);
	return validators;
}
