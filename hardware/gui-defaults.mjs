// SilicTS board-derived GUI defaults. Project license not yet selected.
// Normalize declarations only; capability and ownership checks follow in catalog.
function defaultBus(buses, defaults, label) {
	let index = buses.findIndex(bus => bus.kind === defaults.kind && bus.port === defaults.port);
	if (index < 0) { index = buses.length; buses.push(structuredClone(defaults)); }
	else {
		const keys = defaults.kind === 'spi' ? ['sck', 'mosi', 'miso'] : ['sda', 'scl'];
		if (keys.some(key => (buses[index].pins?.[key] ?? null) !== (defaults.pins[key] ?? null)))
			throw new Error(`Default ${label} wiring conflicts with the configured ${defaults.kind.toUpperCase()} bus`);
	}
	return index;
}

export function resolveGuiDefaults(board, buses, display, touch) {
	if (display) {
		display.driver ??= board.defaultDisplay?.driver;
		if (!display.driver) throw new Error(`Target ${board.id} has no default display driver; specify driver and connection`);
		if (!display.connection && board.chip !== 'desktop') {
			const defaults = board.defaultDisplay;
			if (!defaults?.bus || defaults.driver !== display.driver)
				throw new Error(`Display ${display.driver} requires an explicit connection for ${board.id}`);
			display.connection = { ...defaults.connection, bus: defaultBus(buses, defaults.bus, 'display') };
		}
	}
	if (touch != null) {
		if (!display) throw new Error('A touch controller requires a rendered display');
		if (typeof touch !== 'object' || Array.isArray(touch)) throw new Error('Expected a touch configuration object');
		for (const key of Object.keys(touch))
			if (!['driver', 'connection', 'orientation'].includes(key)) throw new Error(`Unsupported touch configuration property ${key}`);
		const defaults = board.defaultTouch;
		const driver = touch.driver ?? defaults?.driver ?? 'none';
		const onboard = defaults?.driver === driver && !touch.connection;
		if (driver === 'virtual' || driver === 'none') {
			if (Object.hasOwn(touch, 'orientation') || (onboard && Object.hasOwn(defaults, 'orientation')))
				throw new Error('Touch orientation requires a physical touch controller');
		} else {
			const orientation = resolveTouchOrientation(touch.orientation, onboard ? defaults.orientation : undefined);
			// Keep identity calibration out of older normalized package records.
			if (Object.values(orientation).some(Boolean)) touch.orientation = orientation;
			else delete touch.orientation;
		}
		if (driver === 'none') {
			if (touch.connection) throw new Error('A target without a touch driver cannot use touch wiring; specify a driver');
			touch = null;
		} else {
			touch.driver = driver;
			if (driver === 'ft6336g' && !touch.connection) {
				if (defaults?.driver !== driver) throw new Error(`Touch ${driver} requires an explicit connection for ${board.id}`);
				const bus = defaultBus(buses, { kind: 'i2c', port: defaults.port,
					pins: { sda: defaults.sda, scl: defaults.scl }, frequencyHz: 400000 }, 'touch');
				touch.connection = { kind: 'i2c', bus, address: defaults.address,
					reset: defaults.reset ?? null, interrupt: defaults.interrupt ?? null };
			}
		}
	}
	return { display, touch };
}

/** Touch calibration uses sensor/native axes and never inherits LCD flags. */
export function resolveTouchOrientation(options, defaults) {
	const keys = ['swapXY', 'mirrorX', 'mirrorY'];
	for (const value of [options, defaults]) {
		if (value === undefined) continue;
		if (!value || typeof value !== 'object' || Array.isArray(value))
			throw new Error('Touch orientation must be a configuration object');
		for (const key of Object.keys(value)) {
			if (!keys.includes(key)) throw new Error(`Unsupported touch orientation property ${key}`);
			if (typeof value[key] !== 'boolean') throw new Error(`Touch orientation.${key} must be boolean`);
		}
	}
	return Object.fromEntries(keys.map(key => [key, options?.[key] ?? defaults?.[key] ?? false]));
}

/** Fill omitted options only for the selected board's own display. */
export function resolveDisplayDefaults(display, defaults, target) {
	for (const key of ['width', 'height']) {
		if (display[key] === undefined) display[key] = defaults?.[key];
		if (display[key] === undefined)
			throw new Error(`Display ${key} has no applicable board default for ${target}; specify ${key} in createDisplay`);
	}
	// Do not introduce orientation into older package descriptions (UVM1–16).
	if (Object.hasOwn(display, 'rotation') && display.rotation === undefined)
		display.rotation = defaults?.rotation;
}

/** Calibration is in native portrait axes; application dimensions are logical. */
export function resolveDisplayOrientation(display, calibration = {}) {
	// Older package descriptions have no rotation field and retain their ABI.
	if (!Object.hasOwn(display, 'rotation')) return {};
	const fallback = ['ili9341', 'st7789'].includes(display.driver) && display.width > display.height ? 90 : 0;
	const rotation = display.rotation !== undefined ? display.rotation :
		calibration.rotation !== undefined ? calibration.rotation : fallback;
	if (![0, 90, 180, 270].includes(rotation)) throw new Error('Display rotation must be 0, 90, 180, or 270 degrees');
	const rotated = rotation === 90 || rotation === 270;
	const nativeWidth = rotated ? display.height : display.width;
	const nativeHeight = rotated ? display.width : display.height;
	if (display.driver === 'ili9341' && (nativeWidth !== 240 || nativeHeight !== 320))
		throw new Error('ILI9341 logical dimensions must be 240x320 at rotation 0/180 or 320x240 at rotation 90/270');
	if (display.driver === 'st7789' && (nativeWidth > 240 || nativeHeight > 320))
		throw new Error('ST7789 logical dimensions exceed the rotated 240x320 panel');
	if (display.driver === 'ssd1306' && rotated)
		throw new Error('SSD1306 currently supports only rotation 0 or 180');
	const result = { rotation,
		mirrorX: display.mirrorX ?? calibration.mirrorX ?? false,
		mirrorY: display.mirrorY ?? calibration.mirrorY ?? false,
		colorOrder: display.colorOrder ?? calibration.colorOrder ?? (display.driver === 'ili9341' ? 'bgr' : 'rgb'),
		invertColor: display.invertColor ?? calibration.invertColor ?? false };
	if (['mirrorX', 'mirrorY', 'invertColor'].some(key => typeof result[key] !== 'boolean'))
		throw new Error('Display mirroring and inversion must be boolean');
	if (!['rgb', 'bgr'].includes(result.colorOrder)) throw new Error('Display color order must be rgb or bgr');
	return result;
}
