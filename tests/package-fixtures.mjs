// uVM binary contract fixtures. Project license not yet selected.
// Independent fixture encoder: deliberately permits invalid references/opcodes.
import { createBoardPolicy } from '../hardware/catalog.mjs';
import { FontAssets } from '../compiler/fonts.mjs';
export function crc32(bytes) {
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

export function fixture({ constants = [null, "root", "{}"], states = [], functions = [], widgets = [{ kind: 0, parent: 65535, text: 1, style: 2 }], bindings = [], events = [] } = {}) {
	const chunks = [];
	const u8 = value => chunks.push(Buffer.from([value]));
	const u16 = value => { const b = Buffer.alloc(2); b.writeUInt16LE(value); chunks.push(b); };
	const u32 = value => { const b = Buffer.alloc(4); b.writeUInt32LE(value); chunks.push(b); };
	u16(constants.length);
	for (const value of constants) {
		if (value === null) u8(0);
		else if (typeof value === "number") { u8(1); const b = Buffer.alloc(8); b.writeDoubleLE(value); chunks.push(b); }
		else if (typeof value === "boolean") { u8(2); u8(Number(value)); }
		else { u8(3); const b = Buffer.from(value); u32(b.length); chunks.push(b); }
	}
	u16(states.length);
	for (const [name, initial] of states) { u16(name); u16(initial); }
	u16(functions.length);
	for (const { name = 1, registers = 1, code } of functions) {
		u16(name); u16(registers); u32(code.length);
		for (const [op, a = 0, b = 0, c = 0] of code) { u8(op); u8(a); u16(b); u32(c); }
	}
	u16(widgets.length);
	for (const { kind, parent, text, style } of widgets) { u8(kind); u16(parent); u16(text); u16(style); }
	u16(bindings.length);
	for (const [widget, func] of bindings) { u16(widget); u16(func); }
	u16(events.length);
	for (const [widget, func] of events) { u16(widget); u16(func); }
	const payload = Buffer.concat(chunks);
	const header = Buffer.alloc(16);
	header.write("UVM1"); header.writeUInt16LE(1, 4); header.writeUInt16LE(1, 6);
	header.writeUInt32LE(payload.length, 8); header.writeUInt32LE(crc32(payload), 12);
	return Buffer.concat([header, payload]);
}

/**
 * Upgrade a hand-assembled program with widgets into a valid UVM37 GUI package
 * description for encodePackage: a 64x64 virtual display, the desktop board
 * policy, the default font table and empty compiled style records.
 */
export function guiFixture(program) {
	const application = { peripherals: [], uarts: [], ...program.application };
	application.display = { driver: 'virtual', width: 64, height: 64, connection: null, rotation: 0, mirrorX: false, mirrorY: false, colorOrder: 'rgb', invertColor: false, ...application.display };
	application.boardPolicy = createBoardPolicy('desktop', application);
	const widgets = program.widgets.map(widget => ({ styleRecord: Buffer.from([0]), ...widget }));
	return { resources: [], gpioCallbacks: [], ...program, application, widgets, fonts: new FontAssets().finish(widgets) };
}
