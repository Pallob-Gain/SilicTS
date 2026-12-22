// SilicTS conditions of firmware-only Rust items. Project license not yet selected.
// The builder leaves runtime code out by feature. An item that is left out while
// a caller stays breaks only the programs with that feature list. Compare the
// conditions of every definition and its uses instead of building the lists.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chipCondition, conditionGaps, impliedFeatures, scanCrates } from '../tools/rust-conditions.mjs';

const root = resolve(import.meta.dirname, '..');
// Pairs that firmwareFixedValueFeatures and firmwareFixedObjectFeatures never select together.
const exclusive = ['fixed-no-iterator-create', 'fixed-no-iterator-result', 'fixed-no-collections'].map(name => ['iterator-protocols', name]);

test('every use of a firmware item has the condition of its definition', () => {
	const scan = scanCrates({
		uvm_runtime: join(root, 'runtime/src/lib.rs'),
		uvm_lvgl: join(root, 'platforms/lvgl/src/lib.rs'),
		uvm_esp32s3: join(root, 'platforms/esp32s3/src/lib.rs'),
	}, chipCondition);
	// A scan that loses its place would find nothing.
	assert.ok(scan.definitions.length > 5000 && scan.uses.length > 100000, `${scan.definitions.length} definitions, ${scan.uses.length} uses`);
	assert.ok(scan.definitions.filter(item => typeof item.condition !== 'boolean').length > 500);
	const implied = impliedFeatures([join(root, 'runtime/Cargo.toml'), join(root, 'platforms/esp32s3/Cargo.toml')]);
	assert.ok(implied.get('fixed-data-properties')?.size);
	const gaps = conditionGaps(scan, { implied, exclusive });
	assert.deepEqual(gaps.map(gap => `${gap.kind} ${gap.name} at ${gap.at.join(', ')}: used when ${gap.condition}, defined when ${gap.definition}, missing with [${gap.witness.join(' ')}]`), []);
});

test('the comparison finds each kind of missing item', () => {
	const directory = mkdtempSync(join(tmpdir(), 'silicts-conditions-'));
	const gaps = (source, options, other = '') => {
		mkdirSync(join(directory, 'src/other'), { recursive: true });
		writeFileSync(join(directory, 'src/lib.rs'), source);
		writeFileSync(join(directory, 'src/other/mod.rs'), other);
		return conditionGaps(scanCrates({ sample: join(directory, 'src/lib.rs') }, chipCondition), options)
			.map(gap => [gap.kind, gap.name, gap.witness.join(' ')].join(' '));
	};
	const gate = (...features) => `#[cfg(not(all(target_os = "espidf", ${features.map(name => `feature = "${name}"`).join(', ')})))]\n`;
	try {
		// The record field check that a property write kept (runtime/src/record_layout.rs).
		const record = condition => `struct Mixed;\nimpl Mixed {\n${condition}fn accepts(&self) -> bool { true }\n}\n`
			+ `${gate('no-class')}fn read(record: &Mixed) -> bool { record.accepts() }\n${gate('no-write')}fn write(record: &Mixed) -> bool { record.accepts() }\n`;
		assert.deepEqual(gaps(record(gate('no-class'))), ['method accepts no-class']);
		assert.deepEqual(gaps(record(gate('no-class', 'no-write'))), []);
		// A feature that selects both cannot separate them.
		assert.deepEqual(gaps(record(gate('no-class')), { implied: new Map([['no-class', new Set(['no-write'])]]) }), []);
		assert.deepEqual(gaps(record(gate('no-class', 'no-write')) + 'fn both(record: &Mixed) { record.accepts(); }\n', { exclusive: [['no-class', 'no-write']] }), []);

		assert.deepEqual(gaps(`${gate('a')}fn helper() {}\nfn caller() { helper() }\n`), ['name helper a']);
		assert.deepEqual(gaps(`${gate('a')}fn helper() {}\nfn caller() { ${gate('a')} helper(); }\n`), []);
		assert.deepEqual(gaps(`${gate('a')}fn helper() {}\n#[cfg(all(target_os = "espidf", feature = "a"))]\nfn helper() {}\nfn caller() { helper() }\n`), []);
		assert.deepEqual(gaps(`#[cfg(test)]\nfn helper() {}\n#[test]\nfn caller() { helper() }\n`), []);
		assert.deepEqual(gaps('#[cfg(feature = "a")]\nmod other;\n#[cfg(feature = "a")]\nfn caller() { other::helper() }\n', {}, 'pub fn helper() {}\n'), []);
		assert.deepEqual(gaps('mod other;\nuse other::helper;\nfn caller() { helper() }\n', {}, '#[cfg(feature = "a")]\npub fn helper() {}\n'), ['import helper ']);
		assert.deepEqual(gaps('mod other;\nfn caller() { crate::other::helper() }\n', {}, '#[cfg(feature = "a")]\npub fn helper() {}\n'), ['path helper ']);
		assert.deepEqual(gaps('struct Row { one: u8, #[cfg(feature = "a")] two: u8 }\nfn row() -> Row { Row { one: 1 } }\n'), ['missing field Row.two a']);
		assert.deepEqual(gaps('struct Row { one: u8, #[cfg(feature = "a")] two: u8 }\nfn sum(row: &Row) -> u8 { row.one + row.two }\n'), ['field two ']);
		assert.deepEqual(gaps('fn sum() -> u8 { #[cfg(feature = "a")] let two = 2; 1 + two }\n'), ['local two ']);
		assert.deepEqual(gaps('macro_rules! call { () => { helper() }; }\n#[cfg(feature = "a")]\nfn helper() {}\n#[cfg(feature = "b")]\nfn caller() { call!() }\n'), ['name helper b']);
	} finally { assert.equal(dirname(directory), resolve(tmpdir())); rmSync(directory, { recursive: true, force: true }); }
});
