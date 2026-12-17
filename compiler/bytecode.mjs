// uVM prototype code. A project license has not yet been selected.
import { encodeRegExpProgram } from './regexp.mjs';
import { writeRegisterTypes } from './types.mjs';

import { CURRENT_PACKAGE_MAGIC, CURRENT_PACKAGE_VERSION } from './opcodes.mjs';
export { OP } from './opcodes.mjs';

export function crc32(bytes) {
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

class Writer {
	parts = [];
	u8(value) { const bytes = Buffer.alloc(1); bytes.writeUInt8(value); this.parts.push(bytes); }
	u16(value) { const bytes = Buffer.alloc(2); bytes.writeUInt16LE(value); this.parts.push(bytes); }
	u32(value) { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); this.parts.push(bytes); }
	u64(value) { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(BigInt(value)); this.parts.push(bytes); }
	f64(value) { const bytes = Buffer.alloc(8); bytes.writeDoubleLE(value); this.parts.push(bytes); }
	string(value) {
		const bytes = Buffer.from(value, 'utf8');
		if (bytes.length > 65536) throw new Error('A UTF-8 constant exceeds 65536 bytes');
		this.u32(bytes.length); this.parts.push(bytes);
	}
	finish() { return Buffer.concat(this.parts); }
}

// SilicTS board policy is parsed once at mount. Keep JSON/schema processing in
// the build tools; the MCU consumes this bounded binary hardware description.
function writeBoardPolicy(writer, policy) {
	if (!policy || ![1, 2, 3].includes(policy.version)) throw new Error('Unsupported board policy version');
	const out = new Writer();
	const vector = (values, emit, maximum = 255) => {
		if (!Array.isArray(values) || values.length > maximum) throw new Error('Board policy vector exceeds its limit');
		out.u8(values.length); for (const value of values) emit(value);
	};
	out.u8(policy.version); out.string(policy.sha256);
	if (!Array.isArray(policy.pins) || policy.pins.length > 256) throw new Error('Board policy pin count exceeds 256');
	out.u16(policy.pins.length);
	for (const pin of policy.pins) { out.u8(pin.number); out.u16(pin.capabilities); out.u8(Number(pin.available)); }
	for (const ports of [policy.spiPorts, policy.i2cPorts, policy.uartPorts]) vector(ports, value => out.u8(value));
	vector(policy.cpuFrequenciesMHz, value => out.u16(value));
	out.u8(policy.flashSizeMiB);
	out.u8(policy.consoleUart ? 1 : 0);
	if (policy.consoleUart) {
		const uart = policy.consoleUart;
		out.u8(uart.port); out.u8(uart.tx); out.u8(uart.rx); out.u32(uart.baudRate);
	}
	out.u16(policy.backlightPin ?? 65535);
	vector(policy.peripherals.adcPins, value => out.u8(value));
	for (const key of ['ledcChannels', 'pcntUnits', 'mcpwmGroups', 'rmtTxChannels']) out.u8(policy.peripherals[key]);
	vector(policy.drivers, driver => {
		out.string(driver.id); out.string(driver.version); out.string(driver.sha256);
		const kind = ['display', 'touch', 'audio'].indexOf(driver.kind), transport = ['virtual', 'spi', 'i2c', 'none', 'i2s'].indexOf(driver.transport);
		if (kind < 0 || transport < 0) throw new Error('Invalid board policy driver kind or transport');
		out.u8(kind); out.u8(transport); out.u8(driver.geometry ? 1 : 0);
		if (driver.geometry) {
			const geometry = driver.geometry;
			out.u16(geometry.nativeWidth); out.u16(geometry.nativeHeight); out.u8(Number(geometry.exact));
			let mask = 0;
			for (const rotation of geometry.rotations) {
				if (![0, 90, 180, 270].includes(rotation)) throw new Error('Invalid board policy rotation');
				mask |= 1 << (rotation / 90);
			}
			out.u8(mask);
			vector(geometry.sizes ?? [], size => {
				if (!Array.isArray(size) || size.length !== 2) throw new Error('Invalid board policy geometry size');
				out.u16(size[0]); out.u16(size[1]);
			}, 16);
		}
		out.u16(driver.address ?? 65535); out.u32(driver.maxFrequencyHz);
	}, policy.version >= 2 ? 3 : 2);
	if (policy.version >= 2) vector(policy.i2sPorts, value => out.u8(value), 16);
	if (policy.version >= 3) {
		const ram = policy.psram;
		if (ram !== null && (!ram || !(ram.interface === 'quad' ? [2, 4, 8] : ram.interface === 'octal' ? [4, 8, 16, 32, 64] : []).includes(ram.sizeMiB)))
			throw new Error('Invalid board PSRAM policy');
		out.u8(ram === null ? 0 : ram.interface === 'quad' ? 1 : 2);
		out.u8(ram?.sizeMiB ?? 0);
	}
	const bytes = out.finish();
	if (bytes.length > 65536) throw new Error('Board policy exceeds 64 KiB');
	writer.parts.push(bytes);
}

function writeFonts(writer, fonts, widgetCount) {
	if (!fonts || !Array.isArray(fonts.faces) || !fonts.faces.length || fonts.faces.length > 64 ||
		!Array.isArray(fonts.families) || !fonts.families.length || fonts.families.length > 64 ||
		!Number.isInteger(fonts.defaultFamily) || fonts.defaultFamily < 0 || fonts.defaultFamily >= fonts.families.length ||
		!Array.isArray(fonts.refs) || fonts.refs.length > 4096)
		throw new Error('UVM27 GUI requires a bounded font table and valid default family');
	writer.u16(fonts.faces.length);
	let totalBytes = 0;
	for (const face of fonts.faces) {
		if (face.format !== 0 || !Buffer.isBuffer(face.data) || face.data.length < 12 || face.data.length > 4 * 1048576 || face.crc32 !== crc32(face.data) ||
			(face.path !== undefined && !/^assets\/[0-9a-f]{64}\.ttf$/.test(face.path)))
			throw new Error('Invalid compiled TrueType font asset');
		if (face.data.length > 64 * 1048576 - totalBytes) throw new Error('Total font assets exceed 64 MiB');
		totalBytes += face.data.length;
		writer.u8(face.format); writer.u32(face.data.length); writer.u32(face.crc32); writer.u8(face.path === undefined ? 0 : 1);
		if (face.path === undefined) writer.parts.push(face.data);
		else writer.string(face.path);
	}
	writer.u16(fonts.families.length);
	for (const family of fonts.families) {
		if (![family.normal, family.bold].every(face => Number.isInteger(face) && face >= 0 && face < fonts.faces.length)) throw new Error('Font family references an invalid face');
		writer.u16(family.normal); writer.u16(family.bold);
	}
	writer.u16(fonts.defaultFamily); writer.u16(fonts.refs.length);
	const widgets = new Set();
	for (const ref of fonts.refs) {
		if (!Number.isInteger(ref.widget) || ref.widget < 0 || ref.widget >= widgetCount || widgets.has(ref.widget) ||
			!Number.isInteger(ref.family) || ref.family < 0 || ref.family >= fonts.families.length) throw new Error('Invalid or duplicate widget font family reference');
		widgets.add(ref.widget); writer.u16(ref.widget); writer.u16(ref.family);
	}
}

export function encodePackage(program) {
	const writer = new Writer();
	writer.u16(program.constants.length);
	for (const constant of program.constants) {
		if (constant && typeof constant === 'object' && Number.isInteger(constant.primitive) && typeof constant.bits === 'string') {
			if ((program.minimumVersion ?? 1) < 24) throw new Error('Native primitive constants require UVM24');
			writer.u8(5); writer.u8(constant.primitive); writer.u64(constant.bits);
		}
		else if (constant && typeof constant === 'object' && typeof constant.bigint === 'string') {
			if ((program.minimumVersion ?? 1) < 33) throw new Error('BigInt constants require UVM33');
			let value = BigInt(constant.bigint);
			const sign = Number(value < 0n); if (sign) value = -value;
			const bytes = [];
			while (value) { bytes.push(Number(value & 255n)); value >>= 8n; if (bytes.length > 512) throw new Error('BigInt constant exceeds 4096 bits'); }
			writer.u8(6); writer.u8(sign); writer.u16(bytes.length); writer.parts.push(Buffer.from(bytes));
		}
		else if (constant && typeof constant === 'object' && constant.regexp !== undefined) {
			if ((program.minimumVersion ?? 1) < 33) throw new Error('RegExp constants require UVM33');
			const bytes = encodeRegExpProgram(constant.regexp);
			if (bytes.length > 65536) throw new Error('RegExp program exceeds 65536 bytes');
			writer.u8(7); writer.u32(bytes.length); writer.parts.push(bytes);
		}
		else if (constant && typeof constant === 'object' && constant.recordLayout) {
			if ((program.minimumVersion ?? 1) < 34) throw new Error('Packed record layouts require UVM34');
			const fields = constant.recordLayout;
			if (!Array.isArray(fields) || fields.length < 1 || fields.length > 64) throw new Error('Invalid packed record layout');
			const id = constant.classId;
			if (id !== undefined && (!(program.packageVersion === 38 || program.minimumVersion >= 38) ||
				!Number.isInteger(id) || id < 1 || id > 0xffff))
				throw new Error('Invalid class layout');
			writer.u8(8); writer.u8(fields.length | (id === undefined ? 0 : 0x80));
			if (id !== undefined) writer.u16(id);
			for (const [key, kind] of fields) {
				const bytes = Buffer.from(key, 'utf8');
				if (!key || bytes.length > 4096 || kind < 1 || kind > (program.packageVersion === 38 || program.minimumVersion >= 38 ? 13 : 12)) throw new Error('Invalid packed record field');
				writer.u8(kind); writer.u16(bytes.length); writer.parts.push(bytes);
			}
		}
		else if (constant && typeof constant === 'object' && constant.symbol !== undefined) {
			if ((program.minimumVersion ?? 1) < 34 || ![1, 2].includes(constant.symbol)) throw new Error('Invalid well-known Symbol constant');
			writer.u8(9); writer.u8(constant.symbol);
		}
		else if (constant && typeof constant === 'object' && constant.jsonSchema !== undefined) {
			const bytes = constant.jsonSchema;
			if ((program.minimumVersion ?? 1) < 38 || !Array.isArray(bytes) || bytes.length < 5 || bytes.length > 65536 ||
				bytes.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255)) throw new Error('Invalid JSON schema constant');
			writer.u8(10); writer.u32(bytes.length); writer.parts.push(Buffer.from(bytes));
		}
		else if (constant === null) writer.u8(0);
		else if (constant === undefined) {
			if ((program.minimumVersion ?? 1) < 13) throw new Error('Undefined constants require UVM13');
			writer.u8(4);
		}
		else if (typeof constant === 'number') { writer.u8(1); writer.f64(constant); }
		else if (typeof constant === 'boolean') { writer.u8(2); writer.u8(Number(constant)); }
		else { writer.u8(3); writer.string(constant); }
	}
	writer.u16(program.states.length);
	for (const state of program.states) { writer.u16(state.name); writer.u16(state.initial); }
	writer.u16(program.functions.length);
	for (const fn of program.functions) {
		writer.u16(fn.name); writer.u16(Math.max(1, fn.registers)); writer.u32(fn.instructions.length);
		for (const [opcode, a, b, c] of fn.instructions) {
			writer.u8(opcode); writer.u8(a); writer.u16(b); writer.u32(c);
		}
	}
	const touchOrientation = program.application?.touch?.orientation;
	const touchFlags = Number(touchOrientation?.mirrorX === true)
		| (Number(touchOrientation?.mirrorY === true) << 1)
		| (Number(touchOrientation?.swapXY === true) << 2);
	// Every GUI package carries compiled binary widget style/configuration records (UVM37).
	if (program.widgets.length && !program.application) throw new Error('GUI packages require an application bootstrap');
	const version = Math.max(program.packageVersion ?? 1, program.minimumVersion ?? 1, program.widgets.length ? 37 : 1, program.application?.audio ? 28 : 1, program.application?.boardPolicy ? 26 : 1, program.application?.uarts?.length ? 3 : program.application ? 2 : 1,
		touchFlags ? 20 : 1, program.application?.peripherals?.some(p => p.kind === 'encoder' || p.kind === 'encoder-generator') ? 22 : 1);
	writer.u16(program.widgets.length);
	for (const widget of program.widgets) {
		writer.u8(widget.kind); writer.u16(widget.parent); writer.u16(widget.text);
		if (!Buffer.isBuffer(widget.styleRecord) || widget.styleRecord.length > 145) throw new Error('UVM37 widgets require a compiled style record');
		writer.parts.push(widget.styleRecord);
	}
	for (const list of [program.bindings, program.events]) {
		writer.u16(list.length);
		for (const entry of list) { writer.u16(entry.widget); writer.u16(entry.fn); }
	}
	if (version >= 2) {
		const { target, chip, revision, buses, gpios, display } = program.application;
		writer.u16(program.startup);
		writer.string(target); writer.string(chip); writer.string(revision);
		writer.u16(buses.length);
		for (const bus of buses) {
			const spi = bus.kind === 'spi';
			writer.u8(spi ? 0 : 1); writer.u8(bus.port);
			writer.u16(spi ? bus.pins.sck : bus.pins.sda);
			writer.u16(spi ? bus.pins.mosi : bus.pins.scl);
			writer.u16(spi ? (bus.pins.miso ?? 65535) : 65535);
			writer.u32(bus.frequencyHz);
		}
		writer.u16(gpios.length);
		for (const gpio of gpios) {
			writer.u16(gpio.pin); writer.u8(gpio.direction === 'input' ? 0 : 1);
			writer.u8(Number(gpio.initial)); writer.u8(['none', 'up', 'down'].indexOf(gpio.pull));
		}
		writer.u8(display ? 1 : 0);
		if (display) {
			writer.string(display.driver); writer.u16(display.width); writer.u16(display.height);
			const connection = display.connection;
			writer.u8(!connection ? 0 : connection.kind === 'spi' ? 1 : 2);
			if (connection) {
				writer.u16(connection.bus);
				if (connection.kind === 'spi') {
					writer.u16(connection.cs ?? 65535); writer.u16(connection.dc);
					writer.u16(connection.reset ?? 65535); writer.u32(connection.frequencyHz); writer.u8(connection.mode);
				} else {
					writer.u8(connection.address); writer.u16(connection.reset ?? 65535);
				}
			}
		}
	}
	if (version >= 3) {
		const uarts = program.application.uarts ?? [];
		writer.u16(uarts.length);
		for (const uart of uarts) {
			writer.u8(uart.port); writer.u16(uart.pins.tx); writer.u16(uart.pins.rx);
			writer.u32(uart.baudRate); writer.u8(uart.dataBits);
			writer.u8(['none', 'odd', 'even'].indexOf(uart.parity)); writer.u8(uart.stopBits);
			writer.u16(uart.onReadable ?? 65535);
		}
	}
	if (version >= 4) {
		writer.u16(program.handlers.length);
		for (const handler of program.handlers) {
			writer.u16(handler.function); writer.u32(handler.start); writer.u32(handler.end);
			writer.u32(handler.catchPC); writer.u16(handler.catchRegister);
		}
	}
	if (version >= 5) {
		if (writer.finish().length + 16 > 1048576) throw new Error('Application prefix exceeds 1 MiB before image assets');
		writer.u16(program.assets.length);
		for (const asset of program.assets) {
			const external = asset.path !== undefined;
			if (external && version < 8) throw new Error('External assets require UVM8');
			// Bit 0 selects external storage; UVM36 adds RGB565 (1) and RGB565A8 (2) above it.
			const format = ['rgba8', 'rgb565', 'rgb565a8'].indexOf(asset.format ?? 'rgba8');
			if (format < 0) throw new Error(`Unsupported image asset format ${asset.format}`);
			if (format > 0 && version < 36) throw new Error('RGB565 image assets require UVM36');
			writer.u8(format << 1 | (external ? 1 : 0)); writer.u16(asset.width); writer.u16(asset.height);
			writer.u32(asset.data.length);
			if (external) { writer.string(asset.path); writer.u32(asset.crc32); }
			else writer.parts.push(asset.data);
		}
		writer.u16(program.imageRefs.length);
		for (const image of program.imageRefs) {
			writer.u16(image.widget); writer.u16(image.asset); writer.u8(image.fit);
		}
	}
	if (version >= 6) {
		if (program.bindings.length + program.propertyBindings.length > 4096) throw new Error('At most 4096 text and property bindings are supported');
		writer.u16(program.propertyBindings.length);
		for (const binding of program.propertyBindings) {
			writer.u16(binding.widget); writer.u8(binding.property); writer.u16(binding.fn);
		}
		writer.u16(program.progress.length);
		for (const progress of program.progress) { writer.u16(progress.widget); writer.u8(progress.variant); }
	}
	if (version >= 7) {
		writer.u16(program.dataCallbacks.length);
		for (const callback of program.dataCallbacks) { writer.u16(callback.uart); writer.u16(callback.fn); }
	}
	if (version >= 9) {
		writer.u16(program.callables.length);
		for (const callable of program.callables) { writer.u16(callable.fn); writer.u8(callable.arity); }
		writer.u16(program.nativeImports.length);
		for (const binding of program.nativeImports) { writer.string(binding.name); writer.u16(binding.version); }
	}
	if (version >= 10) {
		writer.u16(program.functions.length);
		for (const fn of program.functions) { writer.u8(fn.captureCount ?? 0); writer.u8((fn.async ? 1 : 0) | (fn.generator ? 2 : 0)); }
	}
	if (version >= 12) {
		const kinds = ['adc', 'ledc', 'pcnt', 'mcpwm', 'rmt', 'encoder', 'encoder-generator'];
		const peripherals = program.application.peripherals ?? [];
		writer.u16(peripherals.length);
		for (const peripheral of peripherals) {
			writer.u8(kinds.indexOf(peripheral.kind)); writer.u16(peripheral.pin); writer.u8(peripheral.channel);
			writer.u32(peripheral.frequency); writer.u8(peripheral.resolution); writer.f64(peripheral.initialDuty);
			writer.u32(peripheral.filterNs); writer.u8(peripheral.attenuation);
			if (version >= 22) writer.u16(peripheral.pinB ?? 65535);
		}
		const callbacks = program.application.gpios.flatMap((gpio, index) => gpio.onChange == null ? [] : [{ ...gpio, index }]);
		writer.u16(callbacks.length);
		for (const gpio of callbacks) {
			writer.u16(gpio.index); writer.u16(gpio.onChange);
			writer.u8(['none', 'rising', 'falling', 'both'].indexOf(gpio.edge)); writer.u16(gpio.debounceMs);
		}
	}
	if (version >= 13) {
		writer.u16(program.functions.length);
		for (const fn of program.functions) {
			writer.u8(fn.receivesThis ? 1 : 0);
			writer.u8(fn.restIndex ?? 255);
		}
	}
	if (version >= 15) {
		writer.u16((program.resources ?? []).length);
		for (const resource of program.resources ?? []) {
			writer.string(resource.route); writer.string(resource.mime);
			writer.u32(resource.data.length); writer.u32(resource.crc32);
			writer.u8(resource.path ? 1 : 0);
			if (resource.path) writer.string(resource.path);
			else writer.parts.push(resource.data);
		}
	}
	if (version >= 16) {
		const touch = program.application.touch;
		writer.u8(touch ? 1 : 0);
		if (touch) {
			writer.string(touch.driver);
			const connection = touch.connection;
			writer.u8(connection ? 1 : 0);
			if (connection) {
				if (connection.kind !== 'i2c') throw new Error('Touch requires an I2C connection');
				writer.u16(connection.bus); writer.u8(connection.address);
				writer.u16(connection.reset ?? 65535); writer.u16(connection.interrupt ?? 65535);
			}
		}
	}
	if (version >= 17) {
		const display = program.application.display;
		writer.u8(display ? 1 : 0);
		if (display) {
			writer.u16(display.rotation);
			writer.u8(Number(display.mirrorX)); writer.u8(Number(display.mirrorY));
			writer.u8(display.colorOrder === 'bgr' ? 1 : 0); writer.u8(Number(display.invertColor));
		}
	}
	if (version >= 19) {
		const descriptors = program.nativeWidgets ?? [];
		if (descriptors.length && version < 37 || descriptors.some(item => !Buffer.isBuffer(item.config) || item.config.length > 8192)) throw new Error('Native widgets require compiled UVM37 configuration records');
		if (descriptors.reduce((total, item) => total + item.config.length, 0) > 131072) throw new Error('Native widget configurations exceed 128 KiB');
		writer.u16(descriptors.length);
		for (const item of descriptors) { writer.u16(item.widget); writer.u16(item.config.length); writer.parts.push(item.config); }
	}
	if (version >= 20) writer.u8(touchFlags);
	if (version >= 21) {
		const drives = program.application.drives ?? [];
		writer.u16(drives.length);
		for (const drive of drives) {
			writer.string(drive.name); writer.string(drive.type); writer.string(drive.filesystem);
			writer.u8(drive.partition ? 1 : 0);
			if (drive.partition) {
				writer.string(drive.partition.label); writer.u32(drive.partition.offset); writer.u32(drive.partition.size);
			}
			writer.u8(drive.connection ? 1 : 0);
			if (drive.connection) {
				const c = drive.connection;
				writer.string(c.kind); writer.u8(c.port); writer.u8(c.width ?? 0); writer.u32(c.frequencyHz);
				const keys = c.kind === 'spi' ? ['sck', 'mosi', 'miso', 'cs'] : ['clk', 'cmd', ...Array.from({ length: c.width }, (_, i) => `d${i}`)];
				writer.u8(keys.length); for (const key of keys) writer.u8(c.pins[key]);
			}
		}
	}
	if (version >= 26) writeBoardPolicy(writer, program.application?.boardPolicy);
	if (version >= 28 && !program.widgets.length) writer.u16(0);
	else if (version >= 27) writeFonts(writer, program.fonts, program.widgets.length);
	if (version >= 28) {
		const audio = program.application?.audio;
		writer.u8(audio ? 1 : 0);
		if (audio) {
			writer.string(audio.driver);
			for (const key of ['port', 'sda', 'scl', 'address']) writer.u8(audio.control[key]);
			writer.u32(audio.control.frequencyHz); writer.u8(audio.i2s.port);
			writer.u16(audio.i2s.mclk ?? 65535); writer.u8(audio.i2s.bclk); writer.u8(audio.i2s.ws);
			writer.u16(audio.i2s.dataOut ?? 65535); writer.u16(audio.i2s.dataIn ?? 65535);
			writer.u16(audio.amplifier?.pin ?? 65535); writer.u8(audio.amplifier?.activeLevel ?? 0);
			writer.u8(audio.speakerChannels); writer.u8(audio.microphoneChannels);
		}
	}
	if (version === 38 || version === 39) writeRegisterTypes(writer, program);
	const payload = writer.finish();
	const limit = version >= 5 ? 8 : 1;
	if (payload.length + 16 > limit * 1048576) throw new Error(`Application package exceeds ${limit} MiB`);
	const header = Buffer.alloc(16);
	header.write(version === CURRENT_PACKAGE_VERSION ? CURRENT_PACKAGE_MAGIC : version === 38 ? 'UVMc' : version === 37 ? 'UVMb' : version === 36 ? 'UVMa' : version === 35 ? 'UVMZ' : version === 34 ? 'UVMY' : version === 33 ? 'UVMX' : version === 32 ? 'UVMW' : version === 31 ? 'UVMV' : version === 30 ? 'UVMU' : version === 29 ? 'UVMT' : version === 28 ? 'UVMS' : version === 27 ? 'UVMR' : version === 26 ? 'UVMQ' : version === 25 ? 'UVMP' : version === 24 ? 'UVMO' : version === 23 ? 'UVMN' : version === 22 ? 'UVMM' : version === 21 ? 'UVML' : version === 20 ? 'UVMK' : version === 19 ? 'UVMJ' : version === 18 ? 'UVMI' : version === 17 ? 'UVMH' : version === 16 ? 'UVMG' : version === 15 ? 'UVMF' : version === 14 ? 'UVME' : version === 13 ? 'UVMD' : version === 12 ? 'UVMC' : version === 11 ? 'UVMB' : version === 10 ? 'UVMA' : `UVM${version}`); header.writeUInt16LE(version, 4); header.writeUInt16LE(version, 6);
	header.writeUInt32LE(payload.length, 8); header.writeUInt32LE(crc32(payload), 12);
	return Buffer.concat([header, payload]);
}
