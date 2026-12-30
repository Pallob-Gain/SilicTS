// SilicTS fixed firmware build identity and link regression tests. No license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { firmwareAotHelpers, FIXED_EXECUTION_VERSION, firmwarePackageValidation, isFixedImageOf, validateFirmwarePackageValidation, validateFirmwareHardwareValidatorSymbols, validateFirmwareExecutionValidatorSymbols, validateFirmwareRuntimeExecution, validateFirmwareNativeDispatch, validateFirmwareImageIntegrityConfig, validateFirmwareImageHash, validateFixedImageLink } from '../tools/firmware-package-policy.mjs';
import { crc32 } from '../compiler/bytecode.mjs';

// Header of the stripped image uvm-aot derives; the body here is arbitrary.
function strippedImage(bytes, body = Buffer.from([1, 2, 3, 4])) {
	const header = Buffer.alloc(16);
	header.write('SFXI', 0, 'latin1');
	header.writeUInt16LE(bytes.readUInt16LE(4), 4);
	header.writeUInt16LE(FIXED_EXECUTION_VERSION, 6);
	header.writeUInt32LE(body.length, 8);
	header.writeUInt32LE(crc32(bytes), 12);
	return Buffer.concat([header, body]);
}

test('fixed AOT plans cover the verified package and its stripped image and cannot be applied to VM mode', () => {
	const bytes = Buffer.alloc(24, 17), image = strippedImage(bytes);
	const plan = firmwarePackageValidation('aot', bytes, image);
	assert.equal(plan.packageCrc32, crc32(bytes));
	assert.equal(plan.packageBytes, bytes.length);
	assert.equal(plan.hardware, 'build-time');
	assert.equal(plan.fixedImageBytes, image.length);
	assert.equal(plan.fixedImageSha256, createHash('sha256').update(image).digest('hex'));
	assert.equal(plan.imageIntegrity, 'bootloader-sha256');
	assert.deepEqual(validateFirmwarePackageValidation(plan, 'aot', bytes, image), plan);
	assert.throws(() => validateFirmwarePackageValidation(plan, 'vm', bytes), /validation plan/);
	for (const offset of [0, 15, 23]) {
		const changed = Buffer.from(bytes); changed[offset] ^= 1;
		assert.throws(() => validateFirmwarePackageValidation(plan, 'aot', changed, image), /validation plan|derived from the package/);
	}
	// Any image byte change, a missing image or the package itself is rejected.
	for (const offset of [0, 4, 6, 8, 12, 16, 19]) {
		const changed = Buffer.from(image); changed[offset] ^= 1;
		assert.throws(() => validateFirmwarePackageValidation(plan, 'aot', bytes, changed), /validation plan|derived from the package/);
	}
	for (const other of [undefined, bytes, strippedImage(bytes, Buffer.from([1, 2, 3]))])
		assert.throws(() => validateFirmwarePackageValidation(plan, 'aot', bytes, other), /validation plan|derived from the package/);
	assert.throws(() => firmwarePackageValidation('aot', bytes), /validation inputs/);
	assert.throws(() => firmwarePackageValidation('vm', bytes, image), /validation inputs/);
	assert.throws(() => validateFirmwarePackageValidation({ ...plan, ignored: true }, 'aot', bytes, image), /validation plan/);
	assert.equal(firmwarePackageValidation('vm', bytes).hardware, 'load-time');
	assert.equal(isFixedImageOf(image, bytes), true);
	assert.equal(isFixedImageOf(bytes, bytes), false);
});

// The lines of a uvm-aot --fixed-firmware registration that tie it to its image.
function fixedRegistration(image, path = 'E:\\\\out\\\\application.fixed') {
	return [
		'#[no_mangle]',
		'#[used]',
		`static uvm_fixed_image: uvm_runtime::aot::FixedImage<${image.length}> = uvm_runtime::aot::FixedImage(*include_bytes!("${path}"));`,
		'const FIXED_IMAGE: &[u8] = &uvm_fixed_image.0;',
		'const _: () = {',
		`    let header: [u8; 16] = [${[...image.subarray(0, 16)].join(', ')}];`,
		`    assert!(FIXED_IMAGE.len() == ${image.length}, "linked fixed image does not match this registration");`,
		'};',
		'pub fn compiled_package() -> Result<(Package, CompiledProgram), String> {',
		"    let bytes: &'static [u8] = FIXED_IMAGE;",
		'}',
	].join('\n');
}

test('fixed AOT links must embed exactly the image derived from the verified package', () => {
	const packageBytes = Buffer.alloc(24, 17), fixedImage = strippedImage(packageBytes);
	const application = Buffer.concat([Buffer.from([0xe9, 1, 2]), fixedImage, Buffer.alloc(64, 3)]);
	const link = { application, fixedImage, packageBytes, derived: Buffer.from(fixedImage), registration: fixedRegistration(fixedImage) };
	assert.equal(validateFixedImageLink(link), true);
	assert.equal(validateFixedImageLink({ ...link, registration: fixedRegistration(fixedImage, '/out/application.fixed') }), true);
	// A one-byte change in the linked image, or a re-derivation that differs.
	const changed = Buffer.from(fixedImage); changed[changed.length - 1] ^= 1;
	assert.throws(() => validateFixedImageLink({ ...link, fixedImage: changed, application: Buffer.concat([application, changed]) }), /differs from the image derived/);
	const header = Buffer.from(fixedImage); header[12] ^= 1;
	assert.throws(() => validateFixedImageLink({ ...link, fixedImage: header }), /not derived from the package/);
	assert.throws(() => validateFixedImageLink({ ...link, derived: changed }), /differs from the image derived/);
	// The application must contain the image and not the package.
	assert.throws(() => validateFixedImageLink({ ...link, application: Buffer.alloc(64) }), /stripped fixed image, not the package/);
	assert.throws(() => validateFixedImageLink({ ...link, application: Buffer.concat([application, packageBytes.subarray(0, 16)]) }), /stripped fixed image, not the package/);
	// The registration must embed the image, not the package, behind a matching assertion.
	for (const registration of [
		fixedRegistration(fixedImage, 'E:\\\\out\\\\application.uvm'),
		fixedRegistration(fixedImage, 'E:\\\\out\\\\other.fixed'),
		fixedRegistration(fixedImage).replace('#[used]', ''),
		fixedRegistration(fixedImage).replace('&uvm_fixed_image.0', '&OTHER.0'),
		fixedRegistration(fixedImage).replace('FIXED_IMAGE;', 'include_bytes!("application.uvm");'),
		fixedRegistration(fixedImage).replace("let bytes: &'static [u8] = FIXED_IMAGE;", ''),
	]) assert.throws(() => validateFixedImageLink({ ...link, registration }), /must embed application\.fixed/);
	for (const registration of [
		fixedRegistration(strippedImage(packageBytes, Buffer.from([1, 2, 3]))),
		fixedRegistration(fixedImage).replace(`== ${fixedImage.length},`, `== ${fixedImage.length + 1},`),
		fixedRegistration(fixedImage).replace(/let header: \[u8; 16\] = \[\d+/, 'let header: [u8; 16] = [0'),
		fixedRegistration(fixedImage).replace(/ {4}let header.*\n/, ''),
	]) assert.throws(() => validateFixedImageLink({ ...link, registration }), /does not assert the linked image header/);
	for (const missing of ['application', 'fixedImage', 'packageBytes', 'derived', 'registration'])
		assert.throws(() => validateFixedImageLink({ ...link, [missing]: undefined }), /link inputs/);
});

test('fixed AOT images rely on the bootloader hash, which builds must keep enabled', () => {
	const bytes = Buffer.alloc(24, 17), plan = firmwarePackageValidation('aot', bytes, strippedImage(bytes));
	const config = { BOOTLOADER_SKIP_VALIDATE_ALWAYS: false, BOOTLOADER_SKIP_VALIDATE_ON_POWER_ON: false, BOOTLOADER_SKIP_VALIDATE_IN_DEEP_SLEEP: false };
	assert.equal(validateFirmwareImageIntegrityConfig(config, plan).length, 3);
	assert.equal(validateFirmwareImageIntegrityConfig({}, plan).length, 3);
	for (const key of Object.keys(config))
		assert.throws(() => validateFirmwareImageIntegrityConfig({ ...config, [key]: true }, plan), new RegExp(key));
	// VM firmware checks its package while loading and leaves the option alone.
	const vm = firmwarePackageValidation('vm', bytes);
	assert.deepEqual(validateFirmwareImageIntegrityConfig({ BOOTLOADER_SKIP_VALIDATE_ALWAYS: true }, vm), []);
	const application = Buffer.alloc(256); application[0] = 0xe9; application[23] = 1;
	assert.equal(validateFirmwareImageHash(application, plan), true);
	for (const change of [{ 23: 0 }, { 0: 0 }]) {
		const changed = Buffer.from(application);
		for (const [offset, value] of Object.entries(change)) changed[offset] = value;
		assert.throws(() => validateFirmwareImageHash(changed, plan), /appended SHA-256/);
	}
	assert.throws(() => validateFirmwareImageHash(application.subarray(0, 40), plan), /appended SHA-256/);
	assert.equal(validateFirmwareImageHash(Buffer.alloc(0), vm), false);
});

test('fixed AOT links omit arbitrary hardware validators while retaining operation checks', () => {
	const plan = { hardware: 'build-time' };
	const validators = [
		'<uvm_runtime::hardware::Hardware>::validate',
		'<uvm_runtime::board_policy::BoardPolicy>::validate_policy',
		'<uvm_runtime::board_policy::BoardPolicy>::read',
		'<uvm_runtime::board_policy::BoardPolicy>::validate::{closure#0}',
		'<uvm_runtime::board_policy::DriverPolicy>::validate_geometry',
		'uvm_runtime::peripherals::validate',
		'uvm_runtime::storage_config::validate::<closure>',
	];
	for (const name of validators) {
		const symbols = `42001000 t ${name}\n`;
		assert.throws(() => validateFirmwareHardwareValidatorSymbols(symbols, plan), /retained build-time hardware validators/);
		assert.deepEqual(validateFirmwareHardwareValidatorSymbols(symbols, { hardware: 'load-time' }), [name]);
	}
	assert.deepEqual(validateFirmwareHardwareValidatorSymbols([
		'42001000 t uvm_runtime::peripherals::validate_rmt',
		'42001000 t uvm_runtime::Package::from_fixed_aot_execution_with_registries',
		'42001000 T uvm_display_open',
		'         U uvm_runtime::peripherals::validate',
	].join('\n'), plan), []);
});

test('execution plans reject weakened and older metadata', () => {
	const bytes = Buffer.alloc(32, 29), image = strippedImage(bytes), plan = firmwarePackageValidation('aot', bytes, image);
	assert.equal(plan.version, 3);
	assert.equal(plan.execution, 'build-time');
	assert.equal(plan.executionMetadata, 'precomputed-sparse-v3');
	for (const changed of [{ execution: 'load-time' }, { executionMetadata: 'decoded' }, { executionMetadata: 'precomputed-sparse-v1' }, { executionMetadata: 'precomputed-sparse-v2' }, { version: 4 }, { imageIntegrity: 'none' }])
		assert.throws(() => validateFirmwarePackageValidation({ ...plan, ...changed }, 'aot', bytes, image), /validation plan/);
	// Firmware built before stripped images embedded the whole package.
	const previous = { version: 2, hardware: 'build-time', execution: 'build-time', executionMetadata: 'precomputed-sparse-v1',
		packageBytes: plan.packageBytes, packageCrc32: plan.packageCrc32 };
	assert.throws(() => validateFirmwarePackageValidation(previous, 'aot', bytes, image), /validation plan/);
	assert.throws(() => validateFirmwarePackageValidation(plan, 'aot', bytes), /missing/);
	const legacy = { version: 1, hardware: plan.hardware, packageBytes: plan.packageBytes, packageCrc32: plan.packageCrc32 };
	for (const mode of ['aot', 'vm'])
		assert.throws(() => validateFirmwarePackageValidation(legacy, mode, bytes, image), /validation plan/);
	const vm = firmwarePackageValidation('vm', bytes);
	assert.equal(vm.version, 2);
	assert.equal(vm.execution, 'load-time');
	assert.equal(vm.executionMetadata, 'decoded');
	assert.equal(vm.fixedImageBytes, undefined);
	assert.deepEqual(validateFirmwarePackageValidation(vm, 'vm', bytes), vm);
	assert.throws(() => validateFirmwarePackageValidation({ ...vm, version: 3 }, 'vm', bytes), /validation plan/);
});

test('fixed execution links omit general proof work without rejecting live guards', () => {
	for (const name of ['uvm_runtime::prepare_handlers', 'uvm_runtime::verify_function_full', 'uvm_runtime::verify_binding_calls', 'uvm_runtime::aot::fingerprint',
		'uvm_runtime::typed::read', 'uvm_runtime::typed::verify::verify_registers',
		'<uvm_runtime::typed::reps::Rep>::decode', '<uvm_runtime::Function>::check_register',
		'<uvm_runtime::Package>::from_execution_source::<true, false, false>',
		'<uvm_runtime::typed::decode::Schema>::read_nodes', 'uvm_runtime::typed::decode::Schema::from_wire',
		'uvm_runtime::typed::decode::Reader::node', 'uvm_runtime::typed::decode::projection::install',
		'<uvm_runtime::regexp::Program>::decode', 'uvm_runtime::typed::decode::validate_union',
		'uvm_runtime::package_version', '<uvm_runtime::Package>::from_execution_source::<true, true, true>']) {
		const symbols = `42001000 t ${name}\n`;
		assert.throws(() => validateFirmwareExecutionValidatorSymbols(symbols, { execution: 'build-time' }), /retained build-time execution validators/);
		assert.deepEqual(validateFirmwareExecutionValidatorSymbols(symbols, { execution: 'load-time' }), [name]);
	}
	// A stripped image is parsed without payload checksums; earlier fixed builds
	// and VM firmware still checksum embedded payloads while loading.
	const checksum = '42001000 T <uvm_runtime::Reader>::pixel_checksum\n';
	assert.throws(() => validateFirmwareExecutionValidatorSymbols(checksum, { execution: 'build-time', imageIntegrity: 'bootloader-sha256' }), /pixel_checksum/);
	assert.deepEqual(validateFirmwareExecutionValidatorSymbols(checksum, { execution: 'build-time' }), []);
	assert.deepEqual(validateFirmwareExecutionValidatorSymbols(checksum, { execution: 'load-time' }), []);
	assert.deepEqual(validateFirmwareExecutionValidatorSymbols([
		'42001000 T <uvm_runtime::Package>::from_execution_source::<false, false, false>',
		'42001000 T <uvm_runtime::Package>::from_execution_source::<false, true, false>',
		'42001000 T <uvm_runtime::Package>::from_execution_source::<false, true, true>',
		'42001000 t <uvm_runtime::typed::decode::Schema>::decode',
		'42001000 t uvm_runtime::typed::decode::projection::projected_object',
		'42001000 t uvm_runtime::regexp::Program::find',
		'42001000 t <core::option::Option<usize>>::map::<<uvm_runtime::Package>::from_execution_source<false, true>::{closure#3}>',
		'42001000 t uvm_runtime::crc32_update',
		'42001000 t <uvm_runtime::Reader>::skip',
		'42001000 t uvm_runtime::Package::from_fixed_aot_execution_with_registries',
		'42001000 t uvm_runtime::aot::CompiledProgram::validate',
		'42001000 t uvm_runtime::prepare_handlers_live_check',
		'         U uvm_runtime::verify_function_full',
	].join('\n'), { execution: 'build-time', imageIntegrity: 'bootloader-sha256' }), []);
});

test('the rule for the checked package parser follows its type parameters', () => {
	const runtime = readFileSync(new URL('../runtime/src/lib.rs', import.meta.url), 'utf8');
	assert.match(runtime, /fn from_execution_source<const CHECK_CODE: bool, const \w+: bool, const \w+: bool>\(/);
});

test('native-only firmware omits interpreter dispatch while VM firmware retains it', () => {
	const interpreter = '42000000 t uvm_runtime::execution::Machine::interpret\n';
	assert.throws(() => validateFirmwareRuntimeExecution('native-only', 'aot', interpreter), /interpreter dispatch/);
	assert.equal(validateFirmwareRuntimeExecution('interpreter', 'vm', interpreter), 'interpreter');
	assert.equal(validateFirmwareRuntimeExecution('native-only', 'aot', '42000000 T uvm_aot_fn_0'), 'native-only');
	assert.throws(() => validateFirmwareRuntimeExecution('native-only', 'vm', ''), /execution policy/);
});

test('firmware verification separates generated helper calls from linked functions', () => {
	const llvm = [
		'declare void @uvm_aot_unused()',
		'define i32 @uvm_aot_fn_3(ptr %ctx) {',
		'  ; call void @uvm_aot_comment()',
		'  %value_1 = call i32 @uvm_aot_value_op(ptr %ctx)',
		'  %value_2 = call i32 @uvm_aot_value_op(ptr %ctx)',
		'  %sample = call float @uvm_machine_sin_f32(float %x)',
		'  %fast = call fastcc double @uvm_aot_scalar_kernel_42()',
		'  %callee = call i32 @uvm_aot_fn_2(ptr %ctx)',
		'  tail call void @uvm_aot_account(ptr %ctx)',
		'}',
	].join('\r\n');
	const symbols = [
		'42010000 T uvm_aot_value_op', '42010004 T uvm_aot_fn_2',
		'42010008 t uvm_aot_scalar_adapter_42', '42010010 W uvm_aot_invoke',
		'42010014 D uvm_aot_data', '42010018 T uvm_machine_sin_f32',
	].join('\r\n');
	assert.deepEqual(firmwareAotHelpers(llvm, symbols), {
		uvm_aot_account: { irCallSites: 1, linked: false },
		uvm_aot_invoke: { irCallSites: 0, linked: true },
		uvm_aot_value_op: { irCallSites: 2, linked: true },
		uvm_machine_sin_f32: { irCallSites: 1, linked: true },
	});
});

test('fixed AOT ABI v10 matches registration and excludes speculative or duplicate bodies', () => {
	const registration = `        uvm_aot_fn_0,
    let compiled = unsafe { CompiledProgram::new_with_kernels(42u64, functions, scalar_kernels, property_kernels) }.with_typed_features(5)?.fast_only();
`;
	const llvm = `; AOT ABI 10, program fingerprint 000000000000002a.
; AOT feature STRINGS
define i32 @uvm_aot_fn_0(ptr %ctx) strictfp {
entry:
  ret i32 0
}
`;
	const validate = changes => validateFirmwareNativeDispatch('fast-only', 'aot', {
		registration, llvm, symbols: '', packageVersion: 40, aotAbiVersion: 10, ...changes,
	});
	assert.equal(validate({}), 'fast-only');
	const borrowed = registration.replace('new_with_kernels(', 'new_with_fixed_kernels(');
	assert.throws(() => validate({ registration: borrowed }), /immutable native call tables/);
	const tables = "    let functions: &'static [NativeFunction] = &[\n    let scalar_kernels: &'static [Option<&'static ScalarKernel>] = &[\n";
	assert.equal(validate({ registration: tables + borrowed }), 'fast-only');
	const selected = tables + borrowed.replace('uvm_aot_fn_0,', 'uvm_direct_only, // fn 0') +
		'unsafe extern "C" fn uvm_direct_only(_: *mut Context) -> i32 { uvm_runtime::aot::TRAP }\n';
	const direct = { registration: selected, directCallsOnly: [0] };
	assert.equal(validate(direct), 'fast-only');
	assert.throws(() => validate({ registration: selected }), /entry points/);
	assert.throws(() => validate({ ...direct, directCallsOnly: [1] }), /entry points/);
	assert.throws(() => validate({ ...direct, symbols: '40009120 T uvm_aot_fn_0\n' }), /Unreferenced/);
	assert.equal(validate({ ...direct, symbols: '40009120 T uvm_aot_fn_0\n',
		llvm: llvm.replace('ret i32 0', '%r = call i32 @uvm_aot_fn_0(ptr %ctx)\n  ret i32 %r') }), 'fast-only');
	for (const name of ['uvm_aot_try_property_call', 'uvm_aot_try_property_scalar']) {
		const symbols = '42000100 t ' + name + '\n';
		assert.throws(() => validate({ symbols }), /unused property kernel/);
		assert.equal(validate({ symbols, llvm: llvm.replace('ret i32 0', '%k = call i32 @' + name + '(ptr %ctx)\n  ret i32 0') }), 'fast-only');
	}
	const withHeap = llvm + '; AOT feature HEAP\ndeclare i32 @uvm_aot_field_get(ptr, i32, i32, i32)\n';
	const heapRegistration = registration.replace('typed_features(5)', 'typed_features(7)');
	assert.equal(validate({ llvm: withHeap, registration: heapRegistration }), 'fast-only');
	assert.throws(() => validate({ llvm: withHeap }), /typed features/);
	assert.throws(() => validate({ registration: heapRegistration }), /typed features/);
	assert.throws(() => validate({ llvm: withHeap.replace('; AOT feature HEAP', '') }), /heap operations/);
	assert.throws(() => validate({ llvm: llvm + 'declare i32 @uvm_aot_enter_strict(ptr, i32)\n' }), /speculative/);
	assert.throws(() => validate({ llvm: llvm + 'define internal i32 @uvm_aot_fn_0_budgeted(ptr %ctx) {\n}\n' }), /budgeted/);
	assert.throws(() => validate({ symbols: '42000100 t uvm_aot_fn_0_strict\n' }), /strict transfer/);
	for (const name of ['try_get_number', 'try_get_bool', 'try_get_primitive', 'enter_strict'])
		assert.throws(() => validate({ llvm: llvm.replace('ret i32 0', `%v = call i32 @uvm_aot_${name}(ptr %ctx)\n  ret i32 %v`) }), /speculative/);
	assert.throws(() => validate({ llvm: llvm + 'define internal i32 @uvm_aot_fn_0_strict(ptr %ctx) {\n}\n' }), /strict body/);
	assert.throws(() => validate({ llvm: llvm + llvm }), /Duplicate fixed/);
	assert.throws(() => validate({ registration: registration.replace('uvm_aot_fn_0', 'uvm_aot_fn_1') }), /one native body/);
	assert.throws(() => validate({ registration: registration.replace('.with_typed_features(5)?', '') }), /typed features/);
	assert.throws(() => validate({ packageVersion: 37 }), /Expected a UVM40 package/);
	assert.throws(() => validate({ aotAbiVersion: 8 }), /metadata/);
	assert.throws(() => validate({ llvm: llvm.replace('ABI 10', 'ABI 9'), aotAbiVersion: 9 }), /Expected AOT ABI 10/);
	for (const mask of [1, 3])
		assert.throws(() => validate({ registration: registration.replace('typed_features(5)', 'typed_features(' + mask + ')') }), /typed features/);
	assert.throws(() => validate({ aotAbiVersion: undefined }), /metadata/);
	assert.throws(() => validate({ llvm: llvm.replace('; AOT feature STRINGS', '') }), /typed features/);
	// Fixed code never dispatches on, counts or accepts an instruction budget.
	assert.throws(() => validate({ llvm: 'declare i32 @uvm_aot_fast_enabled(ptr)\n' + llvm }), /uvm_aot_fast_enabled/);
	assert.throws(() => validate({ symbols: '42000020 T uvm_aot_fast_enabled\n' }), /uvm_aot_fast_enabled/);
	assert.throws(() => validate({ llvm: llvm.replace('ret i32 0', '%tick_0 = call i32 @uvm_aot_tick(ptr %ctx, i32 0, i32 0)\n  ret i32 0') }), /per-instruction ticks/);
	assert.throws(() => validate({ llvm: llvm + 'define internal i32 @uvm_aot_fn_0_fast(ptr %ctx) {\n}\n' }), /fast body/);
	assert.throws(() => validate({ llvm: '; AOT ABI 10,\n; AOT feature STRINGS\n' }), /no native functions/);
	assert.throws(() => validate({ registration: registration.replace('.fast_only()', '') }), /fast_only/);
	assert.throws(() => validateFirmwareNativeDispatch('fast-only', 'vm', { llvm, registration, symbols: '' }), /dispatch policy/);
	assert.throws(() => validateFirmwareNativeDispatch('dual', 'aot', { llvm, registration, symbols: '' }), /dispatch policy/);
});

test('the entries of function values agree with their bodies and the registration', () => {
	const body = id => `define internal i32 @uvm_aot_fn_${id}_body(ptr %ctx, ptr %position, i32 %input_0) {
entry:
  ret i32 0
}
define i32 @uvm_aot_fn_${id}(ptr %ctx) {
entry:
  %status = call i32 @uvm_aot_fn_${id}_body(ptr %ctx, ptr %position, i32 0)
  ret i32 %status
}
`;
	const entry = id => `define internal i32 @uvm_aot_fn_${id}_closure(ptr %ctx, ptr %position, ptr %returned) {
entry:
  %status = call i32 @uvm_aot_fn_${id}_body(ptr %ctx, ptr %position, i32 0)
  ret i32 %status
}
`;
	const row = (id, kind) => `%uvm_closure { ptr @uvm_aot_fn_${id}_${kind}, ptr @uvm_owned_${id}, i8 3, i8 0, i8 1, i8 0, i8 11, i8 0 }`;
	const table = rows => `
%uvm_closure = type { ptr, ptr, i8, i8, i8, i8, i8, i8 }
@uvm_closure_entries = private unnamed_addr constant [${rows.length} x %uvm_closure] [${rows.join(', ')}]
@uvm_closure_index = private unnamed_addr constant [2 x i16] [i16 0, i16 1]
@uvm_aot_closures = constant { ptr, ptr, i32, i32 } { ptr @uvm_closure_entries, ptr @uvm_closure_index, i32 ${rows.length}, i32 2 }
`;
	const start = '; AOT ABI 10, program fingerprint 000000000000002a.\n; AOT feature STRINGS\n';
	const registration = `        uvm_aot_fn_0,
        uvm_aot_fn_1,
    let compiled = unsafe { CompiledProgram::new_with_kernels(42u64, functions, scalar_kernels, property_kernels) }.with_typed_features(5)?.fast_only();
`;
	const attached = registration + '    let compiled = unsafe { compiled.with_closures(&uvm_aot_closures) };\n';
	const validate = (llvm, registered = attached) => validateFirmwareNativeDispatch('fast-only', 'aot',
		{ registration: registered, llvm: start + llvm, symbols: '', packageVersion: 40, aotAbiVersion: 10 });
	const bodies = body(0) + body(1);
	assert.equal(validate(bodies + entry(1) + table([row(0, 'body'), row(1, 'closure')])), 'fast-only');
	assert.equal(validate(bodies + '\n@uvm_aot_closures = constant { ptr, ptr, i32, i32 } { ptr null, ptr null, i32 0, i32 0 }\n'), 'fast-only');
	assert.equal(validate(bodies, registration), 'fast-only');
	const wrong = /closure entries disagree/;
	assert.throws(() => validate(bodies), wrong, 'a registration without a table');
	assert.throws(() => validate(bodies + table([row(0, 'body')]), registration), wrong, 'a table that nothing attaches');
	assert.throws(() => validate(bodies + entry(1) + table([row(0, 'body')])), wrong, 'an entry that nothing names');
	assert.throws(() => validate(bodies + entry(1) + table([row(1, 'body')])), wrong, 'a body that needs its entry');
	assert.throws(() => validate(bodies + table([row(1, 'closure')])), wrong, 'an entry that does not exist');
	assert.throws(() => validate(bodies + table([row(0, 'body'), row(0, 'body')])), wrong, 'two rows of one function');
	assert.throws(() => validate(bodies + table([row(0, 'body').replace('owned_0', 'owned_1')])), wrong, 'the registers of another function');
	const invalid = /Invalid native closure entry/;
	assert.throws(() => validate(bodies + entry(1).replace('fn_1_body', 'fn_0_body') + table([row(1, 'closure')])), invalid);
	assert.throws(() => validate(bodies + entry(1).replace('internal ', '') + table([row(1, 'closure')])), invalid);
	assert.throws(() => validate(bodies + entry(1) + entry(1) + table([row(1, 'closure')])), invalid);
	assert.throws(() => validate(bodies + entry(1).replace('  ret', '  call void @uvm_aot_account(ptr %ctx, i32 1)\n  ret') + table([row(1, 'closure')])), invalid);
});

test('a form without a frame calls only its own kind, scalar kernels and the cold helpers', () => {
	const registration = `    let functions: &'static [NativeFunction] = &[
        uvm_aot_fn_0,
        uvm_direct_only, // fn 1
    let scalar_kernels: &'static [Option<&'static ScalarKernel>] = &[
unsafe extern "C" fn uvm_direct_only(_: *mut Context) -> i32 { uvm_runtime::aot::TRAP }
    let compiled = unsafe { CompiledProgram::new_with_fixed_kernels(42u64, functions, scalar_kernels, property_kernels) }.with_typed_features(5)?.fast_only();
`;
	const llvm = `; AOT ABI 10, program fingerprint 000000000000002a.
; AOT feature STRINGS
define internal { i32, i32 } @uvm_aot_fn_1_bare(ptr %ctx, ptr %control, i32 %depth, i32 %input_0) {
entry:
  %state = call i32 @uvm_aot_attend(ptr %ctx, i32 1, i32 0, i32 0)
  %sum = call i32 @uvm_aot_scalar_kernel_2(i32 %input_0, ptr %pending)
  %next = call { i32, i32 } @uvm_aot_fn_1_bare(ptr %ctx, ptr %control, i32 %depth, i32 %sum)
  call void @uvm_aot_account(ptr %ctx, i32 4)
  ret { i32, i32 } %next
}
define i32 @uvm_aot_fn_0(ptr %ctx) {
entry:
  %result = call { i32, i32 } @uvm_aot_fn_1_bare(ptr %ctx, ptr %control, i32 1, i32 3)
  ret i32 0
}
`;
	const validate = (code = llvm, directCallsOnly = [1]) => validateFirmwareNativeDispatch('fast-only', 'aot',
		{ registration, llvm: code, symbols: '', packageVersion: 40, aotAbiVersion: 10, directCallsOnly });
	assert.equal(validate(), 'fast-only');
	const invalid = /Invalid native form without a frame for function 1/;
	const form = llvm.slice(llvm.indexOf('define internal'), llvm.indexOf('define i32'));
	for (const name of ['uvm_aot_tick', 'uvm_aot_move', 'uvm_aot_fn_0', 'uvm_aot_fn_1_body'])
		assert.throws(() => validate(llvm.replace('uvm_aot_account', name)), invalid, name);
	assert.throws(() => validate(llvm + form), invalid, 'two forms of one function');
	assert.throws(() => validate(llvm.replace('define internal', 'define')), invalid, 'an exported form');
	assert.throws(() => validate(llvm.replace('fn_1_bare(ptr %ctx, ptr %control, i32 %depth, i32 %input_0)', 'fn_1_body(ptr %ctx)')), /Invalid native form for function 1/);
	assert.throws(() => validate(llvm, []), /Direct-only slots disagree/);
	assert.throws(() => validate(llvm.replace(form, '')), /one native body per registered function/);
});
