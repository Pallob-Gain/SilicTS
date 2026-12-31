// SilicTS native widget definitions consumed by generic TSX lowering. Project license not selected.
const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const text = (value, max = 256) => typeof value === 'string' && value.isWellFormed() && Buffer.byteLength(value, 'utf8') <= max && !value.includes('\0');
const check = (ok, message) => { if (!ok) throw new Error(message); };
const range = value => check(Number.isFinite(value.minimum) && Number.isFinite(value.maximum) && value.minimum >= -1e9 && value.maximum <= 1e9 && value.minimum < value.maximum, 'minimum and maximum must be finite and increasing within -1e9..1e9');
const def = (kind, defaults, properties, binding, extra = {}) => Object.freeze({ kind, defaults, properties, binding, ...extra });
export const WIDGET_STYLE_KEYS = Object.freeze(['width', 'height', 'flex', 'fontSize', 'fontWeight', 'fontFamily', 'color']);
export const CONTAINER_STYLE_KEYS = Object.freeze([...WIDGET_STYLE_KEYS, 'flexDirection', 'alignItems', 'justifyContent', 'padding', 'gap', 'backgroundColor']);
export const WIDGET_DEFINITIONS = Object.freeze({
 Video: def(17, {}, ['width', 'height'], null, { reference: 'video', container: true, size: { width: 320, height: 240 }, configure(value) {
  check(integer(value.width, 1, 640) && integer(value.height, 1, 480) && value.width * value.height <= 153600, 'Video viewport must be at most 640x480 and 153600 pixels');
 } }),
	TextInput: def(6, { placeholder: '', maxLength: 256, password: false, keyboard: true }, ['placeholder', 'maxLength', 'password', 'keyboard'], { name: 'value', id: 5, type: 'string' }, {
		event: 'string', enabled: true, size: { width: 180, height: 36 },
		configure(value) {
			if (value.keyboard === 'auto') value.keyboard = true;
			check(text(value.placeholder), 'TextInput placeholder exceeds 256 UTF-8 bytes');
			check(integer(value.maxLength, 1, 1024), 'TextInput maxLength must be 1..1024');
			check(typeof value.password === 'boolean' && typeof value.keyboard === 'boolean', 'TextInput password/keyboard flags must be Boolean');
		},
	}),
	Switch: def(7, {}, [], { name: 'checked', id: 3, type: 'boolean' }, { event: 'boolean', enabled: true, size: { width: 48, height: 26 } }),
	Checkbox: def(8, { label: '' }, ['label'], { name: 'checked', id: 3, type: 'boolean' }, { event: 'boolean', enabled: true, size: { width: 200, height: 30 }, configure: value => check(text(value.label), 'Checkbox label exceeds 256 UTF-8 bytes') }),
	Dropdown: def(9, {}, ['options'], { name: 'selected', id: 4, type: 'number' }, { event: 'number', enabled: true, size: { width: 180, height: 36 }, configure(value) {
		check(Array.isArray(value.options) && integer(value.options.length, 1, 32) && value.options.every(option => text(option, 128) && option.length > 0 && !/[\r\n]/.test(option)), 'Dropdown options require 1..32 nonempty single-line strings, each at most 128 UTF-8 bytes');
	} }),
	Calendar: def(10, { minYear: 1900, maxYear: 2100 }, ['minYear', 'maxYear'], { name: 'value', id: 6, type: 'string' }, { event: 'string', enabled: true, size: { width: 240, height: 240 }, configure(value) {
		check(integer(value.minYear, 1900, 2100) && integer(value.maxYear, value.minYear, 2100), 'Calendar year bounds must be increasing integers in 1900..2100');
	} }),
	Chart: def(11, { variant: 'line', minimum: 0, maximum: 100 }, ['variant', 'minimum', 'maximum', 'series'], { name: 'data', id: 7, type: 'chart', optional: true }, { size: { width: 240, height: 150 }, configure(value) {
		range(value); check(['line', 'bar'].includes(value.variant), 'Chart variant must be line or bar');
		check(Array.isArray(value.series) && integer(value.series.length, 1, 8), 'Chart requires 1..8 series');
		for (const series of value.series) {
			check(series && Object.keys(series).every(key => ['name', 'color', 'points'].includes(key)) && text(series.name, 128) && /^#[0-9a-f]{6}$/i.test(series.color), 'Chart series require name, #rrggbb color, and points');
			check(Array.isArray(series.points) && integer(series.points.length, 1, 256) && series.points.every(point => Number.isFinite(point) && point >= value.minimum && point <= value.maximum), 'Chart series require 1..256 finite points within the chart range');
		}
		check(value.series.every(series => series.points.length === value.series[0].points.length), 'Chart series must have equal point counts');
	}, dataCheck(config, rows) {
		check(rows.length === config.series.length && rows.every((columns, index) => columns === config.series[index].points.length), 'Chart data must match the configured series and point counts');
	} }),
	Canvas: def(16, { capacity: 32 }, ['capacity', 'width', 'height'], { name: 'data', id: 7, type: 'chart', optional: true }, { reference: true, container: true, size: { width: 160, height: 160 }, configure(value) {
		if (value.mode === '2d') {
			check(integer(value.capacity, 1, 1024), 'Canvas context capacity must be 1..1024 commands');
			check(integer(value.width, 1, 1024) && integer(value.height, 1, 1024) && value.width * value.height <= 524288, 'Canvas bitmap must be 1..1024 pixels per axis and at most 524288 pixels');
			return;
		}
		check(value.width === undefined && value.height === undefined, 'Canvas bitmap dimensions require a ref');
		check(integer(value.capacity, 1, 64), 'Canvas capacity must be 1..64 command rows');
	}, dataCheck(config, rows) {
		check(integer(rows.length, 1, config.capacity) && rows.every(columns => columns === 8), 'Canvas data requires 1..capacity rows of exactly 8 numbers');
	} }),
	Gauge: def(12, { minimum: 0, maximum: 100, label: '' }, ['minimum', 'maximum', 'label'], { name: 'value', id: 8, type: 'number' }, { size: { width: 128, height: 128 }, configure(value) { range(value); check(text(value.label, 128), 'Gauge label exceeds 128 UTF-8 bytes'); } }),
	ScrollView: def(13, { direction: 'vertical' }, ['direction'], null, { container: true, configure: value => check(['vertical', 'horizontal', 'both'].includes(value.direction), 'ScrollView direction must be vertical, horizontal or both') }),
	TabView: def(14, {}, [], { name: 'selected', id: 4, type: 'number' }, { container: true, event: 'number', enabled: true }),
	Tab: def(15, {}, ['title'], null, { container: true, configure: value => check(text(value.title, 128) && value.title.length > 0, 'Tab requires a nonempty title of at most 128 UTF-8 bytes') }),
});
