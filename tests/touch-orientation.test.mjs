// SilicTS touch calibration frontend regressions. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { configureTouch } from '../sdk/touch/bindings.mjs';
import { BOARD_PROFILES, validateHardwareConfig } from '../hardware/catalog.mjs';
import { resolveGuiDefaults, resolveTouchOrientation } from '../hardware/gui-defaults.mjs';

const hosyond = 'hosyond-esp32s3-2.8cap';
const identity = { swapXY: false, mirrorX: false, mirrorY: false };
function hardware(touch) {
	return validateHardwareConfig({ target: hosyond, display: { rotation: undefined }, touch });
}
function boardWithOrientation(orientation) {
	const board = structuredClone(BOARD_PROFILES[hosyond]);
	board.defaultTouch.orientation = orientation;
	return board;
}
function resolveTouch(board, touch, buses = []) {
	return resolveGuiDefaults(board, buses, { driver: 'ili9341' }, structuredClone(touch)).touch;
}

test('touch SDK preserves individual false overrides until board defaults are resolved', () => {
	const options = { orientation: { mirrorX: false } };
	assert.deepEqual(configureTouch(options, {}), {
		driver: undefined, connection: null, orientation: { mirrorX: false },
	});
	assert.deepEqual(options, { orientation: { mirrorX: false } }, 'configuration does not mutate source data');
	assert.deepEqual(configureTouch({}, {}), { driver: undefined, connection: null });
	const explicit = configureTouch({ driver: 'ft6336g', orientation: { swapXY: true },
		connection: { bus: 'touch-bus', reset: 18, interrupt: 17 } }, {
		resource(handle, kind) {
			assert.equal(handle, 'touch-bus'); assert.equal(kind, 'bus');
			return { kind: 'i2c', index: 2 };
		},
	});
	assert.deepEqual(explicit, { driver: 'ft6336g', orientation: { swapXY: true },
		connection: { kind: 'i2c', bus: 2, address: undefined, reset: 18, interrupt: 17 } });
});

test('touch orientation defaults merge per flag only for implicit onboard wiring', () => {
	const defaults = { swapXY: true, mirrorX: true, mirrorY: true };
	const board = boardWithOrientation(defaults);
	for (const driver of [undefined, 'ft6336g']) {
		assert.deepEqual(resolveTouch(board, { driver }).orientation, defaults);
		assert.deepEqual(resolveTouch(board, { driver, orientation: { mirrorX: false } }).orientation,
			{ swapXY: true, mirrorX: false, mirrorY: true });
	}
	assert.equal(Object.hasOwn(resolveTouch(board, { orientation: identity }), 'orientation'), false);
	assert.deepEqual(board.defaultTouch.orientation, defaults, 'application overrides do not mutate the board');

	// Even an explicitly supplied bus with the same onboard pins is an explicit
	// connection. It does not borrow that sensor's board calibration.
	const buses = [{ kind: 'i2c', port: 0, pins: { sda: 16, scl: 15 }, frequencyHz: 400000 }];
	const connection = { kind: 'i2c', bus: 0, address: 0x38, reset: 18, interrupt: 17 };
	const external = resolveTouch(board, { driver: 'ft6336g', connection }, structuredClone(buses));
	assert.equal(Object.hasOwn(external, 'orientation'), false);
	assert.deepEqual(resolveTouch(board, { driver: 'ft6336g', connection, orientation: { mirrorY: true } },
		structuredClone(buses)).orientation, { swapXY: false, mirrorX: false, mirrorY: true });
});

test('Hosyond touch identity stays independent of LCD mirroring and preserves normalized hardware', () => {
	assert.deepEqual({ ...BOARD_PROFILES[hosyond].defaultTouch.orientation }, identity);
	const baseline = hardware({});
	assert.equal(baseline.display.mirrorX, true);
	assert.equal(Object.hasOwn(baseline.touch, 'orientation'), false);
	for (const orientation of [{}, identity, { mirrorX: false }, { swapXY: false, mirrorY: false }])
		assert.deepEqual(hardware({ orientation }), baseline);
	assert.deepEqual(validateHardwareConfig(baseline), baseline, 'normalized identity remains stable');
	for (const key of Object.keys(identity)) {
		const calibrated = hardware({ orientation: { [key]: true } });
		assert.deepEqual(calibrated.touch.orientation, { ...identity, [key]: true });
		assert.deepEqual(validateHardwareConfig(calibrated), calibrated, 'calibration survives normalized revalidation');
	}
});

test('touch orientation rejects invalid objects, unknown keys and nonboolean flags', () => {
	const invalid = [null, false, 0, 'mirrorX', [], { rotation: 90 }, { colorOrder: 'rgb' },
		{ invertColor: false }, { swapXY: 1 }, { mirrorX: 'false' }, { mirrorY: null }, { mirrorX: undefined }];
	for (const orientation of invalid) {
		assert.throws(() => configureTouch({ driver: 'ft6336g', orientation }, {}), /configuration|orientation|boolean/i);
		assert.throws(() => hardware({ orientation }), /configuration|orientation|boolean/i);
		assert.throws(() => resolveTouchOrientation(undefined, orientation), /configuration|orientation|boolean/i);
	}
	assert.throws(() => configureTouch({ mirrorX: true }, {}), /Unsupported configuration property mirrorX/);
	assert.throws(() => hardware({ mirrorX: true }), /Unsupported touch configuration property mirrorX/);
	assert.deepEqual(resolveTouchOrientation(undefined, undefined), identity);
});

test('virtual and inactive touch reject physical calibration even when all flags are false', () => {
	for (const driver of ['virtual', 'none']) for (const orientation of [{}, identity, { mirrorX: true }]) {
		assert.throws(() => configureTouch({ driver, orientation }, {}), /physical touch controller/);
		assert.throws(() => validateHardwareConfig({ target: 'desktop', display: { rotation: undefined },
			touch: { driver, orientation } }), /physical touch controller/);
	}
	const virtualBoard = structuredClone(BOARD_PROFILES.desktop);
	virtualBoard.defaultTouch.orientation = identity;
	assert.throws(() => resolveGuiDefaults(virtualBoard, [], { driver: 'virtual' }, {}), /physical touch controller/);
	assert.throws(() => validateHardwareConfig({ target: 'uvm-esp32s3-reference', display: { rotation: undefined },
		touch: { orientation: identity } }), /physical touch controller/);
	assert.equal(validateHardwareConfig({ target: 'desktop', display: { rotation: undefined },
		touch: { driver: 'none' } }).touch, null);
});
