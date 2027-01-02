// SilicTS board-derived GUI defaults. Project license not yet selected.
// Normalize declarations only; capability and ownership checks follow in catalog.
import { resolveDriver } from './drivers.mjs';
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

export function resolveGuiDefaults(board, buses, display, touch, lookup = resolveDriver) {
	if (display) {
		display.driver ??= board.defaultDisplay?.driver;
		if (!display.driver) throw new Error(`Target ${board.id} has no default display driver; specify driver and connection`);
		if (!display.connection && board.chip !== 'desktop') {
			const defaults = board.defaultDisplay;
			if (!defaults?.bus || lookup('display', defaults.driver).id !== lookup('display', display.driver).id)
				throw new Error(`Display ${display.driver} requires an explicit connection for ${board.id}`);
			// The board's wiring sets the clock; the panel driver's limit caps it.
			const limit = lookup('display', display.driver).maxFrequencyHz;
			const frequencyHz = defaults.connection?.frequencyHz;
			display.connection = { ...defaults.connection, bus: defaultBus(buses, defaults.bus, 'display'),
				...(Number.isInteger(frequencyHz) && Number.isInteger(limit) && limit > 0 && frequencyHz > limit ? { frequencyHz: limit } : {}) };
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
			// Identity calibration is not recorded.
			if (Object.values(orientation).some(Boolean)) touch.orientation = orientation;
			else delete touch.orientation;
		}
		if (driver === 'none') {
			if (touch.connection) throw new Error('A target without a touch driver cannot use touch wiring; specify a driver');
			touch = null;
		} else {
			touch.driver = driver;
			const manifest = lookup('touch', driver);
			if (manifest.transport === 'i2c' && !touch.connection) {
				if (defaults?.driver !== driver) throw new Error(`Touch ${driver} requires an explicit connection for ${board.id}`);
				const bus = defaultBus(buses, defaults.bus ?? { kind: 'i2c', port: defaults.port,
					pins: { sda: defaults.sda, scl: defaults.scl }, frequencyHz: manifest.maxFrequencyHz }, 'touch');
				touch.connection = { kind: 'i2c', ...(defaults.connection ?? { address: defaults.address ?? manifest.defaults?.address,
					reset: defaults.reset ?? null, interrupt: defaults.interrupt ?? null }), bus };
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
	if (display.rotation === undefined) display.rotation = defaults?.rotation;
}

/** Simulator clipping uses logical pixels and leaves panel calibration unchanged. */
export function resolveDisplayEdge(display, defaults = {}) {
	const { edge = defaults.edge } = display;
	const { cornerRadius = edge === defaults.edge ? defaults.cornerRadius : undefined } = display;
	if (edge !== undefined && !['rect', 'rounded', 'fillet'].includes(edge))
		throw new Error('Display edge must be rect, rounded, or fillet');
	if (edge !== 'fillet') {
		if (cornerRadius !== undefined) throw new Error('Display cornerRadius requires a fillet edge');
		// Preserve the implicit rectangle when revalidating a decoded package.
		return edge === undefined ? {} : { edge };
	}
	const shorter = Math.min(display.width, display.height);
	const radius = cornerRadius === undefined ? shorter / 10 : cornerRadius;
	if (!Number.isFinite(radius) || radius <= 0 || radius > shorter / 2)
		throw new Error(`Display cornerRadius must be greater than 0 and at most ${shorter / 2} logical pixels`);
	return { edge, cornerRadius: radius };
}

/** Calibration is in native portrait axes; application dimensions are logical. */
export function resolveDisplayOrientation(display, calibration = {}, manifest = resolveDriver('display', display.driver)) {
	const geometry = manifest.geometry;
	const fallback = geometry && geometry.nativeHeight > geometry.nativeWidth && display.width > display.height && geometry.rotations.includes(90) ? 90 : 0;
	const rotation = display.rotation !== undefined ? display.rotation :
		calibration.rotation !== undefined ? calibration.rotation : fallback;
	if (![0, 90, 180, 270].includes(rotation)) throw new Error('Display rotation must be 0, 90, 180, or 270 degrees');
	const rotated = rotation === 90 || rotation === 270;
	const nativeWidth = rotated ? display.height : display.width;
	const nativeHeight = rotated ? display.width : display.height;
	if (geometry) {
		if (!geometry.rotations.includes(rotation)) throw new Error(`${manifest.id.toUpperCase()} does not support rotation ${rotation}`);
		if (nativeWidth > geometry.nativeWidth || nativeHeight > geometry.nativeHeight ||
			(geometry.sizes?.length && !geometry.sizes.some(([width, height]) => width === nativeWidth && height === nativeHeight)) ||
			(geometry.exact && (nativeWidth !== geometry.nativeWidth || nativeHeight !== geometry.nativeHeight)))
			throw new Error(`${manifest.id.toUpperCase()} logical dimensions must fit the rotated ${geometry.nativeWidth}x${geometry.nativeHeight} panel`);
	}
	const result = { rotation,
		mirrorX: display.mirrorX ?? calibration.mirrorX ?? false,
		mirrorY: display.mirrorY ?? calibration.mirrorY ?? false,
		colorOrder: display.colorOrder ?? calibration.colorOrder ?? manifest.defaults?.colorOrder ?? 'rgb',
		invertColor: display.invertColor ?? calibration.invertColor ?? false };
	if (['mirrorX', 'mirrorY', 'invertColor'].some(key => typeof result[key] !== 'boolean'))
		throw new Error('Display mirroring and inversion must be boolean');
	if (!['rgb', 'bgr'].includes(result.colorOrder)) throw new Error('Display color order must be rgb or bgr');
	return result;
}
