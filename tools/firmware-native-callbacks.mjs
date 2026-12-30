// SilicTS host-only selection of synchronous ABI2 callbacks. Project license not selected.
import { isDeepStrictEqual } from 'node:util';

const supported = new Set(['callback_i32_i32', 'callback_i32_void']);

// Match the trusted TSV consumed by uvm-aot against verified imports. An
// installed library can export callbacks the application never imports.
export function firmwareNativeCallbacks(nativeImports, registry) {
	const imports = new Map(nativeImports.map(({ name, version }) => [name, version]));
	const bindings = [];
	for (const line of registry.split(/\r?\n/)) {
		if (!line) continue;
		const [name, version, library, parameters, result, abi] = line.split('\t');
		if (!imports.has(name)) continue;
		const args = parameters.split(',');
		const callback = args.findIndex(type => type.startsWith('callback_'));
		if (callback < 0 && !result.startsWith('callback_')) continue;
		if (callback !== args.length - 1 || !supported.has(args[callback]) || result.startsWith('callback_') ||
			abi !== '2' || imports.get(name) !== Number(version))
			throw new Error('Invalid native callback signature for ' + name);
		bindings.push({ name, version: Number(version), library, callback: args[callback] });
	}
	if (bindings.length) return { version: 1, bindings };
}

export function validateFirmwareNativeCallbacks(manifest, description, registry, symbols) {
	const expected = firmwareNativeCallbacks(description.nativeImports ?? [], registry);
	if (!isDeepStrictEqual(expected, manifest.nativeCallbacks))
		throw new Error('Native callback selection disagrees with the verified bindings');
	const linked = /^\s*[0-9a-fA-F]+\s+[TtWw]\s+uvm_native_callback_i32\r?$/m.test(symbols);
	// Inspect the final filtered registry and the demangled ELF. A library can
	// have other callback exports even when only a scalar export is linked.
	const selected = new Set(expected?.bindings.map(binding => binding.name));
	for (const row of registry.split(/\r?\n/)) {
		const [name, , , parameters] = row.split('\t');
		if (parameters?.split(',').some(type => type.startsWith('callback_')) && !selected.has(name))
			throw new Error('Unused native callback in firmware registry');
	}
	if (!expected && /uvm_runtime::native::valid_callback_signature|uvm_runtime::execution::(?:native_callback::|Machine>::call_with_callback)|uvm_library_\w+_detail::(?:invoke_callback<|CallbackState\b)/.test(symbols))
		throw new Error('Unused native callback adapter was linked');
	if (linked !== Boolean(expected))
		throw new Error(expected ? 'Missing native callback bridge' : 'Unused native callback bridge was linked');
}
