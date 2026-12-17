// SilicTS fixed AOT package validation boundary. Project license not selected.
import { createHash } from 'node:crypto';
import { crc32 } from '../compiler/bytecode.mjs';
import { aotLoweringMetadata, TYPED_AOT_ABI_VERSION } from './aot-lowering.mjs';

/** Magic of the stripped fixed AOT image. No package loader accepts it. */
export const FIXED_IMAGE_MAGIC = 'SFXI';
/** One version covers the stripped image header and the fixed execution descriptor. */
export const FIXED_EXECUTION_VERSION = 6;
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

/** Previously built firmware retains its original, narrower validation policy. */
function legacyPackageValidation(version, mode, bytes) {
	const hardware = mode === 'aot' ? 'build-time' : 'load-time', packageBytes = bytes.length, packageCrc32 = crc32(bytes);
	if (version === 1) return { version, hardware, packageBytes, packageCrc32 };
	return { version, hardware, execution: hardware, executionMetadata: 'precomputed-sparse-v1', packageBytes, packageCrc32 };
}

export function validateFirmwarePackageValidation(plan, mode, bytes, image) {
	if (!['aot', 'vm'].includes(mode) || !Buffer.isBuffer(bytes))
		throw new Error('Invalid firmware package validation inputs');
	const legacy = plan?.version === 1 || (plan?.version === 2 && mode === 'aot');
	if (!legacy && mode === 'aot' && !isFixedImageOf(image, bytes))
		throw new Error('Fixed AOT image is missing or was not derived from the package bytes');
	const expected = legacy ? legacyPackageValidation(plan.version, mode, bytes)
		: firmwarePackageValidation(mode, bytes, mode === 'aot' ? image : undefined);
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
			/^<uvm_runtime::Package>::from_execution_source::<(?:true|false), true(?:, (?:true|false)){0,2}>(?:$|::|\.)/.test(match[1]) ||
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
 * invokes. The fixed typed ABI requires one exported body per registered function.
 * The registration declares `CompiledProgram::fast_only`, so
 * the runtime rejects mounting with an explicit instruction budget.
 */
export function validateFirmwareNativeDispatch(dispatch, mode, {
	llvm, registration, symbols, packageVersion, aotAbiVersion, legacyLowering, directCallsOnly,
} = {}) {
	if (mode !== 'aot' || dispatch !== 'fast-only')
		throw new Error('Firmware native dispatch policy disagrees with its mode');
	if (typeof llvm !== 'string' || typeof registration !== 'string' || typeof symbols !== 'string')
		throw new Error('Invalid firmware native dispatch inputs');
	if (/@uvm_aot_fast_enabled\b/.test(llvm) || /^\s*[0-9a-fA-F]+\s+[TtWw]\s+uvm_aot_fast_enabled\s*$/m.test(symbols))
		throw new Error('Fast-only firmware retained instruction-budget dispatch (uvm_aot_fast_enabled)');
	// Older v8 manifests have neither lowering field. A typed build must identify
	// its ABI consistently in the package policy, emitter output and registration.
	if (aotAbiVersion !== undefined || legacyLowering !== undefined || /^; AOT ABI (?!8,)\d+,/m.test(llvm)) {
		if (!Number.isInteger(packageVersion) || typeof legacyLowering !== 'boolean' ||
			aotLoweringMetadata(llvm, packageVersion, legacyLowering).aotAbiVersion !== aotAbiVersion)
			throw new Error('Inconsistent firmware AOT lowering metadata');
	}
	const typed = aotAbiVersion === TYPED_AOT_ABI_VERSION;
	const compiled = /^ {4}let compiled = unsafe \{ CompiledProgram::new_with_(?:fixed_)?kernels\([^\n()]*\) \}(\.with_typed_features\(([57])\)\?)?\.fast_only\(\);$/m.exec(registration);
	if (registration.includes('CompiledProgram::new_with_fixed_kernels(') &&
		(!/^ {4}let functions: &'static \[NativeFunction\] = &\[$/m.test(registration) ||
		 !/^ {4}let scalar_kernels: &'static \[Option<&'static ScalarKernel>\] = &\[$/m.test(registration)))
		throw new Error('Fixed AOT registration must borrow both immutable native call tables');
	if (typed) {
		for (const name of ['uvm_aot_try_property_call', 'uvm_aot_try_property_scalar']) {
			if (new RegExp('^\\s*[0-9a-fA-F]+\\s+[TtWw]\\s+' + name + '\\s*$', 'm').test(symbols) &&
				!llvm.includes('call i32 @' + name + '('))
				throw new Error('Fixed AOT retained an unused property kernel ' + name);
		}
	}
	const heap = /^; AOT feature HEAP$/m.test(llvm);
	if (typed && heap !== /@uvm_aot_(?:struct_new|field_get|field_set)\b/.test(llvm))
		throw new Error('Typed heap operations disagree with AOT feature metadata');
	// The fixed image always links native strings (4) alongside TYPED (1).
	// HEAP (2) remains optional. Raw IR masks 1/3 are not valid registrations.
	if (!compiled || Boolean(compiled[1]) !== typed || typed !== /^; AOT feature STRINGS$/m.test(llvm) ||
		(typed && Number(compiled[2]) !== (heap ? 7 : 5)))
		throw new Error('Fast-only firmware registration must declare CompiledProgram::fast_only with matching typed features');
	if (typed && (/@uvm_aot_(?:try_get_\w+|enter_strict)\b/.test(llvm) ||
		/^\s*[0-9a-fA-F]+\s+[TtWw]\s+uvm_aot_(?:try_get_\w+|enter_strict|fn_\d+_(?:strict|fast|budgeted))\s*$/m.test(symbols)))
		throw new Error(`Fixed AOT ABI v${TYPED_AOT_ABI_VERSION} retained a speculative frame load or strict transfer`);
	const exported = new Set();
	for (const body of llvm.split(/^(?=define )/m)) {
		const header = /^define (internal )?i32 @uvm_aot_fn_(\d+)(_strict|_fast|_budgeted)?\(/.exec(body);
		if (!header) continue;
		const [, internal, id, suffix] = header;
		if (suffix === '_budgeted') throw new Error('Fast-only firmware must not emit budgeted bodies');
		if (suffix === '_fast') throw new Error('Fast-only firmware must not emit dual-dispatch fast bodies');
		if (suffix === '_strict') {
			if (typed) throw new Error(`Fixed AOT ABI v${TYPED_AOT_ABI_VERSION} retained a strict copy of function ${id}`);
			if (!internal || !llvm.includes(`call i32 @uvm_aot_fn_${id}_strict(ptr %ctx)`))
				throw new Error(`Fast-only firmware emitted an unreachable strict copy of function ${id}`);
			continue;
		}
		if (typed && exported.has(id)) throw new Error(`Duplicate fixed AOT body for function ${id}`);
		exported.add(id);
		if (internal || body.includes('call i32 @uvm_aot_tick('))
			throw new Error(`Fast-only firmware function ${id} retained per-instruction ticks`);
	}
	if (!exported.size) throw new Error('Fast-only firmware has no native functions');
	if (typed) {
		const table = [...registration.matchAll(/^ {8}(?:uvm_aot_fn_(\d+),|uvm_direct_only, \/\/ fn (\d+))$/gm)];
		if (table.length !== exported.size || table.some(([, body, slot], index) => (body ?? slot) !== String(index) || !exported.has(String(index))))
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
	}
	return dispatch;
}
