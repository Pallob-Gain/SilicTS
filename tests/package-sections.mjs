// SilicTS test-only offsets for mutating one documented package section.
// Project license not selected. This is not an execution-time package parser.
import assert from 'node:assert/strict';
import { CURRENT_PACKAGE_MAGIC, CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import { crc32 } from '../compiler/bytecode.mjs';
export function packageSections(bytes) {
	assert.equal(bytes.toString('ascii', 0, 4), CURRENT_PACKAGE_MAGIC);
	assert.equal(bytes.readUInt16LE(4), CURRENT_PACKAGE_VERSION);
	assert.equal(bytes.readUInt16LE(6), CURRENT_PACKAGE_VERSION);
	const sections = {};
	let offset = 16;
	const u8 = () => bytes.readUInt8(offset++);
	const u16 = () => { const value = bytes.readUInt16LE(offset); offset += 2; return value; };
	const u32 = () => { const value = bytes.readUInt32LE(offset); offset += 4; return value; };
	const string = () => { const length = u32(); offset += length; };
	const table = (name, size) => { sections[name] = offset; const count = u16(); offset += count * size; return count; };
	// The constants that are texts, by their number.
	sections.texts = new Set();
	for (let count = u16(), id = 0; id < count; id++) {
		const tag = u8();
		if (tag === 1) offset += 8;
		else if (tag === 2) offset++;
		else if (tag === 3) { sections.texts.add(id); string(); }
		else if (tag === 5) offset += 9;
		else if (tag === 6) { offset++; const length = u16(); offset += length; }
		else if (tag === 7 || tag === 10) string();
		else if (tag === 8) {
			const header = u8();
			if (header & 0x80) offset += 2;
			for (let fields = header & 0x7f; fields > 0; fields--) { offset++; const length = u16(); offset += length; }
		}
		else if (tag === 9) offset++;
		else assert.ok(tag === 0 || tag === 4, `Unknown constant tag ${tag}`);
	}
	table('states', 4);
	sections.functions = offset;
	for (let count = u16(); count > 0; count--) { offset += 4; const instructions = u32(); offset += instructions * 8; }
	// Widget: kind, parent, text, then an inline compiled style record.
	sections.widgets = offset;
	for (let count = u16(); count > 0; count--) {
		offset += 5;
		for (let entries = u8(); entries > 0; entries--) {
			const tag = u8(), id = tag & 0x7f;
			offset += id <= 8 ? (tag & 0x80 ? 8 : 2) : id <= 11 ? 4 : 1;
		}
	}
	table('bindings', 4); table('events', 4);
	offset += 2; string(); string(); string(); table('buses', 12); table('gpios', 5);
	if (u8()) { string(); offset += 4; const connection = u8(); offset += connection === 1 ? 13 : connection === 2 ? 5 : 0; }
	table('uarts', 14);
	table('handlers', 16);
	for (let count = u16(); count > 0; count--) { const external = u8() & 1; offset += 4; const length = u32(); if (external) { string(); offset += 4; } else offset += length; }
	table('imageRefs', 5);
	table('propertyBindings', 5); table('progress', 3);
	table('dataCallbacks', 4);
	table('callables', 3); for (let count = u16(); count > 0; count--) { string(); offset += 2; }
	table('captures', 2);
	table('peripherals', 24); table('gpioCallbacks', 7);
	table('functionShapes', 2);
	sections.resources = offset;
	for (let count = u16(); count > 0; count--) { string(); string(); const length = u32(); offset += 4; if (u8()) string(); else offset += length; }
	sections.touch = offset; if (u8()) { string(); if (u8()) offset += 7; }
	sections.displayOrientation = offset; if (u8()) offset += 6;
	sections.nativeWidgets = offset;
	for (let count = u16(); count > 0; count--) { offset += 2; const length = u16(); offset += length; }
	sections.touchFlags = offset; offset++;
	sections.drives = offset;
	for (let count = u16(); count > 0; count--) {
		string(); string(); string(); if (u8()) { string(); offset += 8; }
		if (u8()) { string(); offset += 6; const pins = u8(); offset += pins; }
	}
	sections.driveEnd = offset;
	sections.boardPolicy = offset;
	const policyVersion = u8(); string(); const pins = u16(); offset += pins * 4;
	for (let i = 0; i < 3; i++) { const count = u8(); offset += count; }
	const clocks = u8(); offset += clocks * 2; offset++;
	if (u8()) offset += 7;
	offset += 2; const adc = u8(); offset += adc + 4;
	for (let drivers = u8(); drivers > 0; drivers--) {
		string(); string(); string(); offset += 2;
		if (u8()) { offset += 6; const sizes = u8(); offset += sizes * 4; }
		offset += 6;
	}
	if (policyVersion >= 2) { const count = u8(); offset += count; }
	if (policyVersion >= 3) { sections.boardPsram = offset; offset += 2; }
	sections.fonts = offset;
	const fontCount = u16();
	for (let count = fontCount; count > 0; count--) {
		offset++; const length = u32(); offset += 4;
		if (u8()) string(); else offset += length;
	}
	if (fontCount) {
		table('fontFamilies', 4); sections.defaultFontFamily = offset; offset += 2;
		table('fontRefs', 4);
	}
	sections.audio = offset;
	if (u8()) { string(); offset += 22; }
	sections.types = offset; offset += 4;
	const functions = u16();
	for (let f = 0; f < functions; f++) { const slots = u16(); offset += slots * 2; }
	sections.signatures = offset;
	for (let f = 0; f < functions; f++) { const arity = u8(); offset += 3 + 2 * arity; }
	assert.equal(offset, bytes.length, 'Documented fixture sections exhaust the package');
	assert.ok(offset <= bytes.length, 'Section offsets must stay inside the package');
	return sections;
}

/** Byte offset of one function's first instruction (8 bytes each). */
export function instructionOffset(bytes, index) {
	let offset = packageSections(bytes).functions;
	const count = bytes.readUInt16LE(offset); offset += 2;
	assert.ok(index < count, 'Function index is inside the table');
	for (let current = 0; ; current++) {
		const instructions = bytes.readUInt32LE(offset + 4);
		if (current === index) return offset + 8;
		offset += 8 + instructions * 8;
	}
}

/** Copy a package, overwrite one instruction, and keep its checksum valid. */
export function patchInstruction(bytes, index, pc, [opcode, a = 0, b = 0, c = 0]) {
	const patched = Buffer.from(bytes);
	const offset = instructionOffset(patched, index) + pc * 8;
	patched.writeUInt8(opcode, offset); patched.writeUInt8(a, offset + 1);
	patched.writeUInt16LE(b, offset + 2); patched.writeUInt32LE(c, offset + 4);
	return withChecksum(patched);
}

/** Recompute the header length and CRC after a test mutation. */
export function withChecksum(bytes) {
	bytes.writeUInt32LE(bytes.length - 16, 8);
	bytes.writeUInt32LE(crc32(bytes.subarray(16)), 12);
	return bytes;
}
