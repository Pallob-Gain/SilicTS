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

/**
 * The faces a style can select: each referenced family's normal face (the
 * default family and every widget `fontFamily`), plus its bold face when a
 * static style or style binding can select fontWeight bold (`fontSelection`).
 */
export function firmwareSelectableFontFaces(description) {
	const families = description.fontFamilies ?? [];
	const referenced = new Set([description.defaultFontFamily, ...(description.widgets ?? []).map(widget => widget.fontFamily)]
		.filter(family => family !== undefined && family !== null));
	const faces = new Set();
	for (const id of referenced) {
		const family = families[id];
		if (!family) throw new Error('Font reference names no family');
		faces.add(family.normal);
		if (description.fontSelection.bold) faces.add(family.bold);
	}
	return [...faces].sort((a, b) => a - b);
}

/** Firmware links exactly the faces a style can select. */
export function validateFirmwareFontSelection(description) {
	if (!(description.fonts?.length)) return undefined;
	const selection = description.fontSelection;
	if (selection?.version !== 1 || typeof selection.bold !== 'boolean') throw new Error('Package font selection is missing; rebuild the .uvm package');
	const faces = firmwareSelectableFontFaces(description);
	if (faces.length !== description.fonts.length || faces.some((face, index) => face !== index))
		throw new Error('Package font table carries faces no style can select; rebuild the .uvm package');
	return { version: 1, bold: selection.bold, faces: faces.length };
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
