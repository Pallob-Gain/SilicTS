// SilicTS fixed AOT package validation boundary. Project license not selected.
import { createHash } from 'node:crypto';
import { crc32 } from '../compiler/bytecode.mjs';
import { aotLoweringMetadata, TYPED_AOT_ABI_VERSION } from './aot-lowering.mjs';

/** Magic of the stripped fixed AOT image. No package loader accepts it. */
export const FIXED_IMAGE_MAGIC = 'SFXI';
/** One version covers the stripped image header and the fixed execution descriptor. */
export const FIXED_EXECUTION_VERSION = 7;
/** ESP-IDF options that would let the bootloader start an image without its SHA-256 check. */
export const SKIPPED_IMAGE_VALIDATION = ['BOOTLOADER_SKIP_VALIDATE_ALWAYS', 'BOOTLOADER_SKIP_VALIDATE_ON_POWER_ON', 'BOOTLOADER_SKIP_VALIDATE_IN_DEEP_SLEEP'];

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** Header of the image `uvm-aot --emit-fixed-image` derives from these package bytes. */
export function isFixedImageOf(image, bytes) {
	return Buffer.isBuffer(image) && Buffer.isBuffer(bytes) && bytes.length >= 18 && image.length >= 16 &&
		// Each string can add 16 header bytes and up to three alignment bytes.
		image.length <= bytes.length + 19 * bytes.readUInt16LE(16) &&
		image.subarray(0, 4).toString('latin1') === FIXED_IMAGE_MAGIC && image.readUInt16LE(4) === bytes.readUInt16LE(4) &&
		image.readUInt16LE(6) === FIXED_EXECUTION_VERSION && image.readUInt32LE(8) === image.length - 16 &&
		image.readUInt32LE(12) === crc32(bytes);
}

/**
 * Build tools fully verify the package before choosing either loader. Fixed
 * AOT firmware links only the stripped image derived from that package and
 * leaves its integrity to the bootloader's appended image SHA-256.
 */
export function firmwarePackageValidation(mode, bytes, image) {
	if (!['aot', 'vm'].includes(mode) || !Buffer.isBuffer(bytes) || bytes.length < 16 || bytes.length > 8 * 1024 * 1024 ||
		(mode === 'aot' ? !isFixedImageOf(image, bytes) : image !== undefined))
		throw new Error('Invalid firmware package validation inputs');
	const packageIdentity = { packageBytes: bytes.length, packageCrc32: crc32(bytes) };
	if (mode === 'vm') return { version: 2, hardware: 'load-time', execution: 'load-time', executionMetadata: 'decoded', ...packageIdentity };
	return { version: 3, hardware: 'build-time', execution: 'build-time', executionMetadata: 'precomputed-sparse-v3', ...packageIdentity,
		fixedImageBytes: image.length, fixedImageSha256: sha256(image), imageIntegrity: 'bootloader-sha256' };
}

export function validateFirmwarePackageValidation(plan, mode, bytes, image) {
	if (!['aot', 'vm'].includes(mode) || !Buffer.isBuffer(bytes))
		throw new Error('Invalid firmware package validation inputs');
	if (mode === 'aot' && !isFixedImageOf(image, bytes))
		throw new Error('Fixed AOT image is missing or was not derived from the package bytes');
	const expected = firmwarePackageValidation(mode, bytes, mode === 'aot' ? image : undefined);
	if (!plan || Object.keys(plan).length !== Object.keys(expected).length ||
		Object.entries(expected).some(([key, value]) => plan[key] !== value))
		throw new Error('Firmware package validation plan disagrees with its mode or package bytes');
	return expected;
}

/**
 * The device parses the linked image without checking it, so the artifacts must
 * show that it is exactly the image derived from the verified package: the
 * builder's re-derivation byte for byte, the image (and not the package) inside
 * the application, and a registration that embeds `application.fixed` behind the
 * compile-time assertion of that image's length and header (which includes the
 * source package CRC32).
 */
export function validateFixedImageLink({ application, fixedImage, packageBytes, registration, derived }) {
	if (![application, fixedImage, packageBytes, derived].every(Buffer.isBuffer) || typeof registration !== 'string')
		throw new Error('Invalid fixed image link inputs');
	if (!isFixedImageOf(fixedImage, packageBytes))
		throw new Error('Fixed AOT image is missing or was not derived from the package bytes');
	if (!derived.equals(fixedImage))
		throw new Error('Fixed AOT image differs from the image derived from the verified package');
	if (!application.includes(fixedImage) || application.includes(packageBytes.subarray(0, 16)))
		throw new Error('Firmware must link the stripped fixed image, not the package');
	// Rust's Debug form of the path escapes each backslash as two characters.
	const aligned = /^#\[no_mangle\]\r?\n#\[used\]\r?\nstatic uvm_fixed_image: uvm_runtime::aot::FixedImage<(\d+)> = uvm_runtime::aot::FixedImage\(\*include_bytes!\("(?:(?:[^"\\]|\\.)*(?:\\\\|\/))?application\.fixed"\)\);\r?\nconst FIXED_IMAGE: &\[u8\] = &uvm_fixed_image\.0;$/m.exec(registration);
	if (!aligned ||
		!/^ {4}let bytes: &'static \[u8\] = FIXED_IMAGE;$/m.test(registration) || registration.includes('application.uvm'))
		throw new Error('Fixed AOT registration must embed application.fixed');
	const length = /^ {4}assert!\(FIXED_IMAGE\.len\(\) == (\d+),/m.exec(registration);
	const header = /^ {4}let header: \[u8; 16\] = \[(\d+(?:, \d+){15})\];$/m.exec(registration);
	if (Number(aligned[1]) !== fixedImage.length || !length || Number(length[1]) !== fixedImage.length || !header ||
		!Buffer.from(header[1].split(', ').map(Number)).equals(fixedImage.subarray(0, 16)))
		throw new Error('Fixed AOT registration does not assert the linked image header');
	return true;
}

/** The bootloader must check the appended image SHA-256 on every boot path. */
export function validateFirmwareImageIntegrityConfig(config, plan) {
	if (!config || typeof config !== 'object') throw new Error('Invalid firmware image integrity inputs');
	if (plan?.imageIntegrity !== 'bootloader-sha256') return [];
	const skipped = SKIPPED_IMAGE_VALIDATION.filter(key => config[key] !== undefined && config[key] !== false);
	if (skipped.length) throw new Error(`Fixed AOT firmware requires bootloader image validation; disable ${skipped.join(', ')}`);
	return SKIPPED_IMAGE_VALIDATION;
}

/** ESP application image header byte 23 (hash_appended) marks a trailing SHA-256. */
export function validateFirmwareImageHash(image, plan) {
	if (plan?.imageIntegrity !== 'bootloader-sha256') return false;
	if (!Buffer.isBuffer(image) || image.length < 24 + 32 || image[0] !== 0xe9 || image[23] !== 1)
		throw new Error('Fixed AOT firmware image lacks its appended SHA-256');
	return true;
}

/** Dynamic-operation checks (for example validate_rmt) must stay linked. */
export function validateFirmwareHardwareValidatorSymbols(symbols, plan) {
	if (typeof symbols !== 'string' || !['build-time', 'load-time'].includes(plan?.hardware))
		throw new Error('Invalid firmware validation symbol inputs');
	const validators = [];
	for (const line of symbols.split(/\r?\n/)) {
		const match = /^\s*[0-9a-fA-F]+\s+[TtWw]\s+(.+?)\s*$/.exec(line);
		if (!match) continue;
		const name = match[1];
		if (/uvm_runtime::(?:hardware::Hardware|board_policy::(?:BoardPolicy|DriverPolicy))>?::validate(?:_policy|_geometry)?(?:$|::|\.)/.test(name) ||
			/uvm_runtime::board_policy::BoardPolicy>?::read(?:$|::|\.)/.test(name) ||
			/uvm_runtime::(?:peripherals|storage_config)::validate(?:$|::|\.)/.test(name)) validators.push(name);
	}
	if (plan.hardware === 'build-time' && validators.length)
		throw new Error(`Fixed AOT firmware retained build-time hardware validators: ${validators.join(', ')}`);
	return validators;
}

/**
 * Fixed execution tables replace general bytecode proof and exception
 * preparation. The checked package parser (`CHECK_CODE = true`), which decodes
 * instructions and runs package checksums, must not be linked either, and a
 * stripped image's parser links no embedded-payload checksum.
 */
export function validateFirmwareExecutionValidatorSymbols(symbols, plan) {
	if (typeof symbols !== 'string' || !['build-time', 'load-time'].includes(plan?.execution))
		throw new Error('Invalid firmware execution validation symbol inputs');
	const validators = [];
	for (const line of symbols.split(/\r?\n/)) {
		const match = /^\s*[0-9a-fA-F]+\s+[TtWw]\s+(.+?)\s*$/.exec(line);
		if (match && (/^<?uvm_runtime::(?:prepare_handlers|verify_function(?:_full|_with_hardware)?|verify_binding(?:_calls|_for)?|aot::fingerprint|package_version)(?:$|::|\.)/.test(match[1]) ||
			/^<?uvm_runtime::typed::(?:read|verify|(?:reps::)?Rep>?::decode)(?:$|::|\.)/.test(match[1]) ||
			/^<?uvm_runtime::Function>?::check_register(?:$|::|\.)/.test(match[1]) ||
			/^<uvm_runtime::Package>::from_execution_source::<true(?:, (?:true|false)){2}>(?:$|::|\.)/.test(match[1]) ||
			/^<?uvm_runtime::typed::decode::(?:Schema>?::(?:from_wire|parse|read_nodes)|Reader>?::node|validate_union|projection::(?:install|nested))(?:$|::|\.)/.test(match[1]) ||
			/^<?uvm_runtime::regexp::Program>?::decode(?:$|::|\.)/.test(match[1]) ||
			(plan.imageIntegrity === 'bootloader-sha256' && /^<?uvm_runtime::Reader>?::pixel_checksum(?:$|::)/.test(match[1]))))
			validators.push(match[1]);
	}
	if (plan.execution === 'build-time' && validators.length)
		throw new Error(`Fixed AOT firmware retained build-time execution validators: ${validators.join(', ')}`);
	return validators;
}

export function validateFirmwareRuntimeExecution(policy, mode, symbols) {
	if (policy !== (mode === 'aot' ? 'native-only' : mode === 'vm' ? 'interpreter' : null))
		throw new Error('Firmware runtime execution policy disagrees with its mode');
	if (policy === 'native-only' && /^\s*[0-9a-fA-F]+\s+[TtWw]\s+<?uvm_runtime::execution::Machine>?::interpret(?:$|::|\.)/m.test(symbols))
		throw new Error('Native firmware retained the interpreter dispatch loop');
	return policy;
}

// Inventory the generated call sites and linked entry points independently.
// LLVM can remove calls or inline functions. Neither set measures frequency.
// Restrict this to the direct call syntax produced by the SilicTS emitter.
export function firmwareAotHelpers(llvm, symbols) {
	const helper = name => !/^uvm_aot_(?:fn_\d+(?:_\w+)?|scalar_(?:adapter|kernel)_\d+)$/.test(name);
	const counts = new Map();
	for (const [, name] of llvm.matchAll(/^[ \t]*(?:%[\w.]+[ \t]*=[ \t]*)?(?:(?:tail|musttail|notail)[ \t]+)?call[ \t]+[^@;\r\n]*@(uvm_(?:aot|machine)_\w+)\(/gm)) {
		if (helper(name)) counts.set(name, (counts.get(name) ?? 0) + 1);
	}
	const linked = new Set();
	for (const [, name] of symbols.matchAll(/^[ \t]*[0-9a-fA-F]+[ \t]+[TtWw][ \t]+(uvm_(?:aot|machine)_\w+)[ \t]*\r?$/gm)) {
		if (helper(name)) linked.add(name);
	}
	const names = [...new Set([...counts.keys(), ...linked])].sort();
	return Object.fromEntries(names.map(name => [name, { irCallSites: counts.get(name) ?? 0, linked: linked.has(name) }]));
}

/**
 * Fixed AOT firmware links fast-only native code (`uvm-aot --fixed-firmware`):
 * each exported `uvm_aot_fn_N` is its unlimited-budget body, with no
 * `uvm_aot_fast_enabled` budget dispatch and no per-instruction `uvm_aot_tick`.
 * Legacy ABI v8 allows an internal strict copy that the fast body actually
 * invokes. The fixed typed ABI requires one body per registered function. A
 * function that direct calls enter has a private body `uvm_aot_fn_N_body`. Its
 * exported entry only opens that body, and a direct-only function has no entry.
 * `uvm_aot_closures` names the bodies that a call of a function value enters.
 * Where such a body takes native arguments, `uvm_aot_fn_N_closure` reads them
 * from the frame and does nothing else.
 * `uvm_aot_fn_N_bare` is the form of a small function on scalars that a direct
 * call enters without a frame. It can call others of its kind, scalar kernels
 * and the runtime for the depth limit or a stop request. A function that is
 * entered only in this way has no other form.
 * The registration declares `CompiledProgram::fast_only`, so
 * the runtime rejects mounting with an explicit instruction budget.
 */
export function validateFirmwareNativeDispatch(dispatch, mode, {
	llvm, registration, symbols, packageVersion, aotAbiVersion, directCallsOnly,
} = {}) {
	if (mode !== 'aot' || dispatch !== 'fast-only')
		throw new Error('Firmware native dispatch policy disagrees with its mode');
	if (typeof llvm !== 'string' || typeof registration !== 'string' || typeof symbols !== 'string')
		throw new Error('Invalid firmware native dispatch inputs');
	if (/@uvm_aot_fast_enabled\b/.test(llvm) || /^\s*[0-9a-fA-F]+\s+[TtWw]\s+uvm_aot_fast_enabled\s*$/m.test(symbols))
		throw new Error('Fast-only firmware retained instruction-budget dispatch (uvm_aot_fast_enabled)');
	// The package policy, emitter output and registration must name one ABI.
	if (!Number.isInteger(packageVersion) || aotLoweringMetadata(llvm, packageVersion).aotAbiVersion !== aotAbiVersion)
		throw new Error('Inconsistent firmware AOT lowering metadata');
	const compiled = /^ {4}let compiled = unsafe \{ CompiledProgram::new_with_(?:fixed_)?kernels\([^\n()]*\) \}\.with_typed_features\(([57])\)\?\.fast_only\(\);$/m.exec(registration);
	if (registration.includes('CompiledProgram::new_with_fixed_kernels(') &&
		(!/^ {4}let functions: &'static \[NativeFunction\] = &\[$/m.test(registration) ||
		 !/^ {4}let scalar_kernels: &'static \[Option<&'static ScalarKernel>\] = &\[$/m.test(registration)))
		throw new Error('Fixed AOT registration must borrow both immutable native call tables');
	for (const name of ['uvm_aot_try_property_call', 'uvm_aot_try_property_scalar']) {
		if (new RegExp('^\\s*[0-9a-fA-F]+\\s+[TtWw]\\s+' + name + '\\s*$', 'm').test(symbols) &&
			!llvm.includes('call i32 @' + name + '('))
			throw new Error('Fixed AOT retained an unused property kernel ' + name);
	}
	const heap = /^; AOT feature HEAP$/m.test(llvm);
	if (heap !== /@uvm_aot_(?:struct_new|field_get|field_set)\b/.test(llvm))
		throw new Error('Typed heap operations disagree with AOT feature metadata');
	// The fixed image always links native strings (4) alongside TYPED (1).
	// HEAP (2) remains optional. Raw IR masks 1/3 are not valid registrations.
	if (!/^; AOT feature STRINGS$/m.test(llvm) || Number(compiled?.[1]) !== (heap ? 7 : 5))
		throw new Error('Fast-only firmware registration must declare CompiledProgram::fast_only with matching typed features');
	if (/@uvm_aot_(?:try_get_\w+|enter_strict)\b/.test(llvm) ||
		/^\s*[0-9a-fA-F]+\s+[TtWw]\s+uvm_aot_(?:try_get_\w+|enter_strict|fn_\d+_(?:strict|fast|budgeted))\s*$/m.test(symbols))
		throw new Error(`Fixed AOT ABI v${TYPED_AOT_ABI_VERSION} retained a speculative frame load or strict transfer`);
	const exported = new Map(), bodies = new Set(), closures = new Set(), bare = new Set();
	for (const body of llvm.split(/^(?=define )/m)) {
		const header = /^define (internal )?(i32|\{ i32, \w+ \}) @uvm_aot_fn_(\d+)(_strict|_fast|_budgeted|_body|_closure|_bare)?\(/.exec(body);
		if (!header) continue;
		const [, internal, type, id, suffix] = header, own = suffix === '_body';
		if (suffix === '_bare') {
			const called = [...body.slice(0, body.search(/^\}/m)).matchAll(/@(uvm_\w+)/g)].map(match => match[1]);
			if (!internal || bare.has(id) || called.some(name => !/^uvm_aot_(?:fn_\d+_bare|scalar_kernel_\d+|attend|account|scale_slow_\w+)$/.test(name)))
				throw new Error(`Invalid native form without a frame for function ${id}`);
			bare.add(id);
			continue;
		}
		if (type !== 'i32') throw new Error(`Invalid native form for function ${id}`);
		if (suffix === '_closure') {
			const called = [...body.slice(0, body.search(/^\}/m)).matchAll(/@(uvm_\w+)/g)].map(match => match[1]).filter(name => name !== `uvm_aot_fn_${id}_closure`);
			if (!internal || closures.has(id) || called.join() !== `uvm_aot_fn_${id}_body`)
				throw new Error(`Invalid native closure entry for function ${id}`);
			closures.add(id);
			continue;
		}
		if (suffix && !own) throw new Error(`Fast-only firmware must not emit a ${suffix.slice(1)} body for function ${id}`);
		if (own ? bodies.has(id) : exported.has(id)) throw new Error(`Duplicate fixed AOT body for function ${id}`);
		if (own) bodies.add(id); else exported.set(id, body);
		if (own !== Boolean(internal) || body.includes('call i32 @uvm_aot_tick('))
			throw new Error(`Fast-only firmware function ${id} retained per-instruction ticks`);
	}
	if (!exported.size) throw new Error('Fast-only firmware has no native functions');
	// The entry of a function with a private body does nothing but open it.
	for (const id of bodies) {
		const entry = exported.get(id);
		if (entry !== undefined && (!entry.includes(` = call i32 @uvm_aot_fn_${id}_body(ptr %ctx, ptr %position`) || /^pc_\d+:/m.test(entry)))
			throw new Error(`Duplicate fixed AOT body for function ${id}`);
	}
	// A closure entry needs its body, and a table needs its registration.
	const named = /^@uvm_closure_entries = private unnamed_addr constant .*$/m.exec(llvm)?.[0] ?? '';
	const entries = [...named.matchAll(/\{ ptr @uvm_aot_fn_(\d+)_(body|closure), ptr @uvm_owned_(\d+),/g)];
	if (entries.some(([, id, kind, owned]) => id !== owned || !bodies.has(id) || closures.has(id) !== (kind === 'closure')) ||
		new Set(entries.map(([, id]) => id)).size !== entries.length ||
		[...closures].some(id => !entries.some(([, entry]) => entry === id)) ||
		(entries.length !== 0 || /^@uvm_aot_closures = /m.test(llvm)) !== /^ {4}let compiled = unsafe \{ compiled\.with_closures\(&uvm_aot_closures\) \};$/m.test(registration))
		throw new Error('Native closure entries disagree with their bodies or registration');
	const table = [...registration.matchAll(/^ {8}(?:uvm_aot_fn_(\d+),|uvm_direct_only, \/\/ fn (\d+))$/gm)];
	if (table.length !== new Set([...exported.keys(), ...bodies, ...bare]).size || table.some(([, body, slot], index) =>
		(body ?? slot) !== String(index) || !exported.has(String(index)) && (body !== undefined || !bodies.has(slot) && !bare.has(slot))))
		throw new Error(`Fixed AOT ABI v${TYPED_AOT_ABI_VERSION} requires one native body per registered function`);
	// A placeholder is legal only when the checked package proves
	// every use is a direct call. Keep the full table in checked hosts.
	if (table.some(([, , slot]) => slot !== undefined)) {
		const proof = new Set(directCallsOnly);
		const direct = new Set([...llvm.matchAll(/\bcall i32 @uvm_aot_fn_(\d+)\(/g)].map(m => m[1]));
		const linked = new Set([...symbols.matchAll(/^[ \t]*[\da-fA-F]+[ \t]+[TtWw][ \t]+uvm_aot_fn_(\d+)[ \t]*\r?$/gm)].map(m => m[1]));
		if (!registration.includes('CompiledProgram::new_with_fixed_kernels(') ||
			!registration.includes('unsafe extern "C" fn uvm_direct_only(_: *mut Context) -> i32 { uvm_runtime::aot::TRAP }') ||
			table.some(([, , slot], id) => (slot !== undefined) !== proof.has(id)))
			throw new Error('Direct-only slots disagree with verified package entry points');
		for (const [, , slot] of table) {
			if (slot !== undefined && !direct.has(slot) && linked.has(slot))
				throw new Error('Unreferenced direct-only body was linked for function ' + slot);
		}
	}
	return dispatch;
}
