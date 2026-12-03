// SilicTS fixed firmware build identity and link regression tests. No license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { firmwarePackageValidation, validateFirmwarePackageValidation, validateFirmwareHardwareValidatorSymbols } from '../tools/firmware-package-policy.mjs';
import { crc32 } from '../compiler/bytecode.mjs';

test('fixed AOT plans cover the complete embedded input and cannot be applied to VM mode', () => {
	const bytes = Buffer.alloc(24, 17);
	const plan = firmwarePackageValidation('aot', bytes);
	assert.equal(plan.packageCrc32, crc32(bytes));
	assert.equal(plan.hardware, 'build-time');
	assert.deepEqual(validateFirmwarePackageValidation(plan, 'aot', bytes), plan);
	assert.throws(() => validateFirmwarePackageValidation(plan, 'vm', bytes), /validation plan/);
	for (const offset of [0, 15, 23]) {
		const changed = Buffer.from(bytes); changed[offset] ^= 1;
		assert.throws(() => validateFirmwarePackageValidation(plan, 'aot', changed), /validation plan/);
	}
	assert.throws(() => validateFirmwarePackageValidation({ ...plan, ignored: true }, 'aot', bytes), /validation plan/);
	assert.equal(firmwarePackageValidation('vm', bytes).hardware, 'load-time');
});

test('fixed AOT links omit arbitrary hardware validators while retaining operation checks', () => {
	const plan = { hardware: 'build-time' };
	const validators = [
		'<uvm_runtime::hardware::Hardware>::validate',
		'<uvm_runtime::board_policy::BoardPolicy>::validate_policy',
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
		'42001000 t uvm_runtime::Package::from_fixed_aot_bytes_with_registries',
		'42001000 T uvm_display_open',
		'         U uvm_runtime::peripherals::validate',
	].join('\n'), plan), []);
});
