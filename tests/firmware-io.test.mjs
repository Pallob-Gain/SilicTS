// SilicTS ESP32 fixed-image I/O reachability. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { firmwareCargoSelection, firmwareIoSelection, firmwareOwnerTurn, firmwareRustSelection, validateFirmwareEntryScratch } from '../tools/firmware-features.mjs';
import { validateFirmwareIoSymbols } from '../tools/firmware-symbols.mjs';

const lowering = { aotAbiVersion: 10 };
const describe = (hardware = {}, names = []) => ({
	application: { boardPolicy: {}, gpios: [], buses: [], ...hardware },
	nativeImports: names.map(name => ({ name, version: 1 })),
});
const headless = { version: 1, gpio: false, uart: false, spi: false, i2c: false, peripherals: [], shared: false };
const manifest = data => ({
	mode: 'aot', ...lowering, nativeLibraries: [], ioSelection: firmwareIoSelection(lowering, data, []),
});
const symbols = (...names) => names.map(name => '42001000 T ' + name).join('\n');

test('only a verified fixed image with a closed import table can omit application I/O', () => {
	const data = describe();
	assert.deepEqual(firmwareIoSelection(lowering, data, []), headless);
	for (const input of [undefined, { ...lowering, aotAbiVersion: 8 }])
		assert.equal(firmwareIoSelection(input, data, []), undefined);
	for (const input of [{}, { ...data, nativeImports: undefined }, { ...data, nativeImports: [{}] },
		describe({ peripherals: null }), describe({ peripherals: [{ kind: 'future' }] }),
		describe({ gpios: null }), describe({ buses: undefined }), describe({ uarts: null }), describe({ boardPolicy: null })])
		assert.equal(firmwareIoSelection(lowering, input, []), undefined);
	assert.equal(firmwareIoSelection(lowering, data, ['third-party-driver']), undefined);
	assert.equal(validateFirmwareIoSymbols(symbols('uvm_gpio_write'), { mode: 'vm' }, data).gpio, true);
	assert.throws(() => validateFirmwareIoSymbols('', { mode: 'vm' }, data), /Missing physical GPIO/);
});

test('only a complete declaration from every linked native library permits I/O pruning', () => {
	const data = describe({ display: null });
	const a = { id: 'a', declared: true, needs: [] };
	const b = { id: 'b', declared: true, needs: ['wifi-softap'] };
	const linked = ['b', 'a'];
	const plan = { ...manifest(data), nativeLibraries: linked, nativeLibraryNeeds: [a, b] };
	assert.deepEqual(firmwareIoSelection(lowering, data, linked, [a, b]), headless);
	validateFirmwareIoSymbols('', plan, data);
	for (const records of [undefined, [], [a], [a, a], [a, { ...b, id: 'c' }], [a, null], [a, { ...b, declared: false }],
		[a, { ...b, needs: undefined }], [a, { ...b, needs: ['future-driver'] }], [a, { ...b, needs: ['silicts-io'] }]]) {
		assert.equal(firmwareIoSelection(lowering, data, linked, records), undefined);
		assert.throws(() => validateFirmwareIoSymbols('', { ...plan, nativeLibraryNeeds: records }, data), /disagrees/);
	}
	assert.equal(firmwareIoSelection(lowering, data, linked, [a, b], true), undefined);
	assert.throws(() => validateFirmwareIoSymbols('', { ...plan, arduino: '3.3.0' }, data), /disagrees/);
	assert.throws(() => validateFirmwareIoSymbols(symbols('uvm_gpio_write'), { ...plan, ioSelection: undefined }, data), /disagrees/);
	for (const bridge of ['uvm_uart_open', 'uvm_gpio_read', 'uvm_spi_transfer', 'uvm_i2c_transfer', 'uvm_pwm_set_duty'])
		assert.throws(() => validateFirmwareIoSymbols(symbols(bridge), plan, data), /Unused/);
});

test('declared callback libraries preserve reachable hardware and independently select entry storage', () => {
	const nativeLibraries = ['probe'], nativeLibraryNeeds = [{ id: 'probe', declared: true, needs: [] }];
	const nativeRegistry = 'probe.map\t1\tprobe\ti32,callback_i32_i32\ti32\t2\n';
	for (const hardware of [{}, { display: { driver: 'ili9341' } }, { interrupts: [{ gpio: 0 }] },
		{ uarts: [{ port: 1, onData: 0, onReadable: null }] }, { peripherals: [{ kind: 'encoder' }] }]) {
		const description = { ...describe({ display: null, ...hardware }, ['probe.map', 'uvm.i2c.write']),
			widgets: [], languageFeatures: [], valueOperations: [] };
		const options = { description, lowering, nativeLibraries, nativeLibraryNeeds, nativeRegistry,
			ownerTurn: firmwareOwnerTurn(lowering, description, nativeLibraries, false) };
		const { ioSelection, cargoFeatures, entryScratch } = firmwareCargoSelection(options);
		assert.deepEqual(ioSelection, firmwareIoSelection(lowering, description, []));
		assert.equal(ioSelection.i2c, true);
		const env = firmwareRustSelection({ mode: 'aot', features: {}, ioSelection });
		assert.equal(env.UVM_FIRMWARE_APP_SPI, '0');
		assert.equal(env.UVM_FIRMWARE_APP_I2C, '1');
		assert.equal(env.UVM_FIRMWARE_APP_PERIPHERALS, ioSelection.peripherals.join(',') || 'none');
		assert.ok(cargoFeatures.includes('native-callbacks'));
		assert.equal(entryScratch, Boolean(hardware.display || hardware.interrupts || hardware.uarts));
		assert.equal(cargoFeatures.includes('fixed-no-entry-scratch'), !entryScratch);
		const selected = { mode: 'aot', ...lowering, nativeLibraries, nativeLibraryNeeds, ioSelection, entryScratch };
		validateFirmwareEntryScratch(selected, description, '');
		assert.throws(() => validateFirmwareEntryScratch({ ...selected, entryScratch: !entryScratch }, description, ''), /storage selection/);
		for (const override of [{ arduino: true }, { mode: 'vm' }, { nativeLibraryNeeds: [] }]) {
			const kept = firmwareCargoSelection({ ...options, ...override });
			assert.equal(kept.ioSelection, undefined);
			assert.equal(kept.entryScratch, true);
		}
	}
});

test('GPIO and UART startup retain hardware paths even without calls, buses use the verified imports', () => {
	const basic = describe({ gpios: [{ pin: 7 }], uarts: [{ port: 1 }] });
	assert.deepEqual(manifest(basic).ioSelection, { ...headless, gpio: true, uart: true });
	assert.deepEqual(manifest(describe({ interrupts: [{ gpio: 0 }] })).ioSelection, { ...headless, gpio: true, peripherals: ['gpio-interrupt'] });
	const bus = { buses: [{ kind: 'spi' }, { kind: 'i2c' }] };
	const handles = describe(bus, ['uvm.spi.handle', 'uvm.i2c.handle']);
	assert.deepEqual(manifest(handles).ioSelection, headless);
	assert.throws(() => validateFirmwareIoSymbols(symbols('uvm_spi_transfer'), manifest(handles), handles), /Unused/);
	for (const name of ['uvm.i2c.read', 'uvm.i2c.write', 'uvm.i2c.writeRead', 'uvm.spi.transfer']) {
		const data = describe(bus, [name]);
		const kind = name.split('.')[1];
		assert.deepEqual(manifest(data).ioSelection, { ...headless, [kind]: true });
		assert.throws(() => validateFirmwareIoSymbols('', manifest(data), data), /Missing selected/);
		assert.equal(validateFirmwareIoSymbols(symbols('uvm_' + kind + '_transfer'), manifest(data), data)[kind], true);
	}
	assert.throws(() => validateFirmwareIoSymbols(symbols('uvm_uart_open'), manifest(basic), basic), /Missing selected gpio/);
	assert.throws(() => validateFirmwareIoSymbols(symbols('uvm_gpio_open', 'uvm_gpio_read', 'uvm_gpio_write'),
		manifest(basic), basic), /Missing selected uart/);
});

test('native touch, display and audio retain shared registries independently of the generic transfers', () => {
	const panel = describe({ display: { driver: 'ili9341' }, touch: { driver: 'ft6336g' },
		buses: [{ kind: 'spi' }, { kind: 'i2c' }] });
	assert.deepEqual(manifest(panel).ioSelection, { ...headless, shared: true });
	assert.deepEqual(manifest(describe({ audio: { driver: 'es8311' } })).ioSelection, { ...headless, shared: true });
	const linked = symbols('uvm_gpio_open', 'uvm_gpio_write', 'uvm_i2c_device_open', 'spi_bus_initialize', 'uvm_buses_close');
	assert.deepEqual(validateFirmwareIoSymbols(linked, manifest(panel), panel),
		{ gpio: true, uart: false, spi: false, i2c: false });
});

test('verification checks exact firmware symbols and independently recomputes the I/O selection', () => {
	const data = describe(), plan = manifest(data);
	const unrelated = symbols('gpio_set_level', 'uart_driver_install', 'uvm_gpio_write_extra', 'spi_bus_free') +
		'\n         U uvm_spi_transfer\n42001000 D uvm_i2c_transfer';
	assert.deepEqual(validateFirmwareIoSymbols(unrelated, plan, data),
		{ gpio: false, uart: false, spi: false, i2c: false });
	for (const name of ['uvm_gpio_write', 'uvm_spi_transfer', 'uvm_i2c_transfer', 'uvm_uart_read'])
		assert.throws(() => validateFirmwareIoSymbols(symbols(name), plan, data), /Unused/);
	assert.throws(() => validateFirmwareIoSymbols('', plan, describe({ gpios: [{ pin: 7 }] })), /disagrees/);
	assert.throws(() => validateFirmwareIoSymbols('', { ...plan, mode: 'vm' }, data), /disagrees/);
});

test('fixed-image resource selection excludes sibling bridges using the same native driver', () => {
	const kinds = {
		adc: ['uvm_adc_open', 'uvm_adc_read'],
		ledc: ['uvm_ledc_open', 'uvm_pwm_set_duty'],
		mcpwm: ['uvm_mcpwm_open', 'uvm_pwm_set_duty'],
		pcnt: ['uvm_pcnt_open', 'uvm_pcnt_read', 'uvm_pcnt_clear'],
		encoder: ['uvm_pcnt_encoder_open', 'uvm_pcnt_read', 'uvm_pcnt_clear'],
		rmt: ['uvm_rmt_open', 'uvm_rmt_transmit'],
		'encoder-generator': ['uvm_rmt_encoder_open', 'uvm_encoder_generate', 'uvm_encoder_start', 'uvm_encoder_stop'],
	};
	const all = new Set(Object.values(kinds).flat());
	for (const [kind, required] of Object.entries(kinds)) {
		const data = describe({ peripherals: [{ kind }, { kind }] });
		const plan = manifest(data);
		assert.deepEqual(plan.ioSelection.peripherals, [kind]);
		const selected = [...required, 'uvm_peripherals_close_all'];
		validateFirmwareIoSymbols(symbols(...selected), plan, data);
		assert.throws(() => validateFirmwareIoSymbols(symbols(...selected.slice(1)), plan, data), /Missing selected peripheral/);
		for (const name of all) if (!required.includes(name))
			assert.throws(() => validateFirmwareIoSymbols(symbols(...selected, name), plan, data), /Unused peripheral/);
	}
	const backlight = describe({ display: { driver: 'ili9341', backlightPin: 45 } });
	const names = ['uvm_backlight_set', 'uvm_backlight_close', 'ledc_timer_config'];
	validateFirmwareIoSymbols(symbols(...names), manifest(backlight), backlight);
	assert.throws(() => validateFirmwareIoSymbols(symbols(...names, 'uvm_pwm_set_duty'), manifest(backlight), backlight),
		/Unused peripheral/);
});

test('GPIO interrupts use dedicated shutdown only without other resources', () => {
	const irq = { gpios: [{ pin: 7 }], interrupts: [{ gpio: 0 }] };
	const data = describe(irq);
	const names = ['uvm_gpio_open', 'uvm_gpio_read', 'uvm_gpio_write', 'uvm_gpio_interrupt_open',
		'uvm_gpio_interrupt_next', 'uvm_gpio_interrupt_remove'];
	assert.throws(() => validateFirmwareIoSymbols(symbols(...names), manifest(data), data), /uvm_gpio_interrupt_close_all/);
	validateFirmwareIoSymbols(symbols(...names, 'uvm_gpio_interrupt_close_all'), manifest(data), data);
	const both = describe({ ...irq, peripherals: [{ kind: 'adc' }] });
	validateFirmwareIoSymbols(symbols(...names, 'uvm_adc_open', 'uvm_adc_read', 'uvm_peripherals_close_all'), manifest(both), both);
});
