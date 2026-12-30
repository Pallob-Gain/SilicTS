// SilicTS host-only selection of synchronous ABI2 callbacks. Project license not selected.
import { isDeepStrictEqual } from 'node:util';

const supported = new Set(['callback_i32_i32', 'callback_i32_void']);

// Import indices describe this exact package, independent of registry order.
// An index is just a candidate. The host emitter must independently prove
// the callback target at every call, or the wrapper keeps its scoped adapter.
export function directCallbackArgs(indices) {
	if(indices===undefined)return [];
	if(!Array.isArray(indices)||indices.length>256||indices.some((n,i)=>!Number.isSafeInteger(n)||n<0||(i>0&&n<=indices[i-1])))
		throw new Error('Invalid direct native callback indices');
	return indices.flatMap(index=>['--plain-callback',String(index)]);
}

export function directCallbackEntries(llvm, candidates, imports) {
	const available=new Set(candidates);
	const direct=new Map();
	for(const [,index] of llvm.matchAll(/^define i32 @silicts_ffi_leaf_(\d+)\(i32 %input\)/gm)) {
		const id=Number(index),name=imports[id]?.name;
		if(!available.has(id)||!name||direct.has(name))throw new Error('Unexpected direct native callback entry');
		direct.set(name,id);
	}
	return direct;
}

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
	const indices=manifest.directNativeCallbacks;
	const leaves=[...symbols.matchAll(/^\s*[\da-fA-F]+\s+[Tt]\s+silicts_ffi_leaf_(\d+)\r?$/gm)].map(match=>Number(match[1])).sort((a,b)=>a-b);
	if(indices!==undefined) {
		directCallbackArgs(indices);
		if(!indices.length||manifest.mode!=='aot'||manifest.nativeDispatch!=='fast-only'||manifest.consoleInput!==false||
			manifest.profiling||description.ownerTurn?.asyncImports!==0||
			indices.some(index=>!expected?.bindings.some(b=>b.name===description.nativeImports[index]?.name&&b.callback==='callback_i32_i32')))
			throw new Error('Unsafe direct native callback selection');
	}
	// An inline library can ignore its argument. The linker may then
	// discard the address. Re-emission separately checks the full set.
	if(leaves.some(index=>!indices?.includes(index)))throw new Error('Linked direct native callbacks disagree with the firmware manifest');
	const linked = /^\s*[0-9a-fA-F]+\s+[TtWw]\s+uvm_native_callback_i32\r?$/m.test(symbols);
	// Inspect the final filtered registry and the demangled ELF. A library can
	// have other callback exports even when only a scalar export is linked.
	const selected = new Set(expected?.bindings.map(binding => binding.name));
	for (const row of registry.split(/\r?\n/)) {
		const [name, , , parameters] = row.split('\t');
		if (parameters?.split(',').some(type => type.startsWith('callback_')) && !selected.has(name))
			throw new Error('Unused native callback in firmware registry');
	}
	if (!expected && /uvm_runtime::native::valid_callback_signature|uvm_runtime::execution::(?:native_callback::|Machine>::call_with_callback)|uvm_library_\w+_detail::(?:invoke_(?:plain_)?callback<|CallbackState\b|CallbackScope\b|active_callback\b)/.test(symbols))
		throw new Error('Unused native callback adapter was linked');
	if (linked !== Boolean(expected))
		throw new Error(expected ? 'Missing native callback bridge' : 'Unused native callback bridge was linked');
}
