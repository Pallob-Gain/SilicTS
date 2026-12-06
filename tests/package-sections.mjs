// SilicTS test-only offsets for mutating one documented package section.
// Project license not selected. This is not an execution-time package parser.
import assert from 'node:assert/strict';
export function packageSections(bytes) {
	const version = bytes.readUInt16LE(4), sections = {};
	let offset = 16;
	const u8 = () => bytes.readUInt8(offset++);
	const u16 = () => { const value = bytes.readUInt16LE(offset); offset += 2; return value; };
	const u32 = () => { const value = bytes.readUInt32LE(offset); offset += 4; return value; };
	const string = () => { const length = u32(); offset += length; };
	const table = (name, size) => { sections[name] = offset; const count = u16(); offset += count * size; return count; };
	for (let count = u16(); count > 0; count--) {
		const tag = u8();
		if (tag === 1) offset += 8;
		else if (tag === 2) offset++;
		else if (tag === 3) string();
		else if (tag === 5) offset += 9;
		else if (tag === 6) { offset++; const length = u16(); offset += length; }
		else if (tag === 7) string();
		else if (tag === 8) {
			for (let fields = u8(); fields > 0; fields--) { offset++; const length = u16(); offset += length; }
		}
		else if (tag === 9) offset++;
		else assert.ok(tag === 0 || tag === 4, `Unknown constant tag ${tag}`);
	}
	table('states', 4);
	for (let count = u16(); count > 0; count--) { offset += 4; const instructions = u32(); offset += instructions * 8; }
	table('widgets', 7); table('bindings', 4); table('events', 4);
	if (version >= 2) {
		offset += 2; string(); string(); string(); table('buses', 12); table('gpios', 5);
		if (u8()) { string(); offset += 4; const connection = u8(); offset += connection === 1 ? 13 : connection === 2 ? 5 : 0; }
	}
	if (version >= 3) table('uarts', 14);
	if (version >= 4) table('handlers', 16);
	if (version >= 5) {
		for (let count = u16(); count > 0; count--) { const external = u8(); offset += 4; const length = u32(); if (external) { string(); offset += 4; } else offset += length; }
		table('imageRefs', 5);
	}
	if (version >= 6) { table('propertyBindings', 5); table('progress', 3); }
	if (version >= 7) table('dataCallbacks', 4);
	if (version >= 9) { table('callables', 3); for (let count = u16(); count > 0; count--) { string(); offset += 2; } }
	if (version >= 10) table('captures', 2);
	if (version >= 12) { table('peripherals', version >= 22 ? 24 : 22); table('gpioCallbacks', 7); }
	if (version >= 13) table('functionShapes', 2);
	if (version >= 15) {
		sections.resources = offset;
		for (let count = u16(); count > 0; count--) { string(); string(); const length = u32(); offset += 4; if (u8()) string(); else offset += length; }
	}
	if (version >= 16) { sections.touch = offset; if (u8()) { string(); if (u8()) offset += 7; } }
	if (version >= 17) { sections.displayOrientation = offset; if (u8()) offset += 6; }
	if (version >= 19) for (let count = u16(); count > 0; count--) { offset += 2; string(); }
	if (version >= 20) { sections.touchFlags = offset; offset++; }
	if (version >= 21) {
		sections.drives = offset;
		for (let count = u16(); count > 0; count--) {
			string(); string(); string(); if (u8()) { string(); offset += 8; }
			if (u8()) { string(); offset += 6; const pins = u8(); offset += pins; }
		}
		sections.driveEnd = offset;
	}
	if (version >= 26) {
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
	}
	if (version >= 27) {
		sections.fonts = offset;
		const fontCount = u16();
		for (let count = fontCount; count > 0; count--) {
			offset++; const length = u32(); offset += 4;
			if (u8()) string(); else offset += length;
		}
		if (fontCount || version < 28) {
			table('fontFamilies', 4); sections.defaultFontFamily = offset; offset += 2;
			table('fontRefs', 4);
		}
	}
	if (version >= 28) {
		sections.audio = offset;
		if (u8()) { string(); offset += 22; }
	}
	assert.equal(offset, bytes.length, 'Documented fixture sections exhaust the package');
	assert.ok(offset <= bytes.length, 'Section offsets must stay inside the package');
	return sections;
}
