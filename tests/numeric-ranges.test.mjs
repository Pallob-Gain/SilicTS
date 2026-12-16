// SilicTS source diagnostics and mutation tests. Project license not selected.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { createBuiltinRegistry, sdkDirectory } from '../compiler/builtins.mjs';
import { createNumericConstantResolver } from '../compiler/numeric-constants.mjs';
import { analyzeNumericRanges } from '../compiler/numeric-ranges.mjs';
import { equal, hull, join, refine, thresholds, widen } from '../compiler/numeric-facts.mjs';
import { numericTypes, typeFact } from '../compiler/numeric-rules.mjs';
import { conversionWarning, warningSettings } from '../compiler/numeric-warnings.mjs';

function check(text, options = {}) {
	const entry = path.resolve(import.meta.dirname, 'range-input.ts');
	const config = { noLib: true, noEmit: true, strict: true, types: [], target: ts.ScriptTarget.ESNext };
	const host = ts.createCompilerHost(config);
	const get = host.getSourceFile.bind(host);
	host.getSourceFile = (file, version, ...rest) => path.resolve(file) === entry
		? ts.createSourceFile(file, text, version, true) : get(file, version, ...rest);
	const program = ts.createProgram([entry, ...['lib/silicts.d.ts', 'primitives.d.ts'].map(f => path.join(sdkDirectory, f))], config, host);
	const checker = program.getTypeChecker();
	const builtins = createBuiltinRegistry(program);
	const source = program.getSourceFile(entry);
	assert.deepEqual(program.getSyntacticDiagnostics().map(d => d.messageText), []);
	const constant = createNumericConstantResolver(checker, { builtins });
	// Supply widths and stores directly. The range visitor must never depend
	// on TypeScript's default number arithmetic.
	function kindOf(node) {
		if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
			const member = ts.isPropertyAccessExpression(node) ? node.name : node;
			const declaration = checker.getSymbolAtLocation(member)?.valueDeclaration;
			const raw = declaration?.type?.getText();
			return raw === 'number' ? 'i32' : raw;
		}
	}
	const conversions = new Map();
	function collect(node) {
		if (ts.isVariableDeclaration(node) && numericTypes.includes(node.type?.getText()) && node.initializer)
			conversions.set(node.initializer, { to: node.type.getText(), inferred: false });
		if (ts.isElementAccessExpression(node)) conversions.set(node.argumentExpression, { to: 'i32', mode: 'index' });
		if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && numericTypes.includes(kindOf(node.left)))
			conversions.set(node.right, kindOf(node.left));
		ts.forEachChild(node, collect);
	}
	collect(source);
	const output = analyzeNumericRanges(source, { program, builtins, checker, constant, conversions, kindOf, ...options });
	const warnings = output.diagnostics.map(d => [d.code, text.slice(d.start, d.start + d.length)]);
	return { ...output, warnings };
}

test('integer and floating joins retain only common guarantees', () => {
	const a = { kind: 'u32', lo: 16n, hi: 80n, factor: 16n };
	const b = { kind: 'u32', lo: 8n, hi: 104n, factor: 8n };
	assert.deepEqual(hull(a, b), b);
	const x = { kind: 'f64', lo: 0, hi: 1, mayNaN: true, integral: true, single: true };
	const y = { ...x, hi: 3, mayNaN: false, integral: false };
	assert.deepEqual(hull(x, y), { ...y, mayNaN: true });
	const key = {};
	const before = new Map([['x', a]]);
	const after = new Map([['x', b], [key, b]]);
	const result = join(before, after);
	assert.equal(result.has(key), false);
	assert.deepEqual(widen(before, result, thresholds([200n], 32)).get('x'), { ...b, lo: 1n, hi: 127n });
	assert.ok(equal(before, join(before, undefined)));
	assert.equal(conversionWarning({ ...a, hi: 1n << 28n }, 'f32'), undefined);
	assert.equal(conversionWarning({ ...b, hi: 1n << 28n }, 'f32'), 98123);
});

test('bounds suppress only the proven stores, including an early exit', () => {
	const { warnings } = check(`
		function f(x: i32, f: f32) {
			if (x >= 0 && x <= 255) { const a: u8 = x; }
			if (x >= 0 && x <= 256) { const b: u8 = x; }
			if (x >= 0 || x <= 255) { const c: u8 = x; }
			if (x >= 0 && x + 1 <= 255) { const d: u8 = x; }
			if (Math.abs(x) <= 100) { const e: i8 = x; }
			if (f >= 0 && f <= 255) { const g: u8 = f; }
			if (f >= 0 && f <= 255 && Math.floor(f) === f) { const h: u8 = f; }
			if (x < 0 || x > 255) return;
			const i: u8 = x;
			x = 300;
			const j: u8 = x;
		}`);
	assert.deepEqual(warnings, [[98101, 'x'], [98120, 'x <= 255'], [98101, 'x'], [98101, 'x'], [98101, 'x'], [98106, 'f'], [98101, 'x']]);
});

test('clamps, masks, shifts and loop thresholds distinguish safe from lossy stores', () => {
	assert.deepEqual(check(`
		function f(x: i32, f: f32, n: u32) {
			const a: u8 = x & 255;
			const b: u8 = n % 10;
			const c: u8 = x % 10;
			const d: u8 = Math.min(100, Math.max(0, Math.round(f)));
			const e: u8 = Math.min(20, Math.max(10, Math.round(f)));
			const ready: u32 = 1 << 31;
			let mask: u8 = 0;
			for (let bit: i32 = 0; bit < 8; bit++) mask |= 1 << bit;
			for (let bit: i32 = 0; bit < 9; bit++) mask |= 1 << bit;
		}`).warnings, [[98101, 'x % 10'], [98107, 'Math.min(20, Math.max(10, Math.round(f)))'], [98101, 'mask |= 1 << bit']]);
});

test('alias paths, calls, captured writes and getters invalidate guards', () => {
	const input = `
		interface Sample { inner: { level: i32 }; }
		declare function act(): void;
		async function f(p: Sample, alias: Sample, x: i32) {
			const set = () => { x = 400; };
			if (x >= 0 && x <= 255) { set(); const v: u8 = x; }
			if (p.inner.level >= 0 && p.inner.level <= 255) {
				const a: u8 = p.inner.level;
				alias.inner = { level: 300 };
				const b: u8 = p.inner.level;
			}
			if (p.inner.level >= 0 && p.inner.level <= 255) { act(); const c: u8 = p.inner.level; }
			if (p.inner.level >= 0 && p.inner.level <= 255) { await 1; const d: u8 = p.inner.level; }
		}`;
	const hit = [98101, 'p.inner.level'];
	assert.deepEqual(check(input).warnings, [[98101, 'x'], hit, hit, hit]);
	assert.deepEqual(check(input + ' class Other { get level(): i32 { return 300; } }').warnings,
		[[98101, 'x'], hit, hit, hit, hit]);
});

test('catch and finally include values written on abrupt exits', () => {
	assert.deepEqual(check(`
		function f(x: i32) {
			if (x < 0 || x > 50) return;
			try { x = 500; throw 'bad'; } catch { const c: u8 = x; }
			finally { const d: u8 = x; }
			while (true) { try { x = 400; break; } finally { const e: u8 = x; } }
			try { x = 300; return; } finally { const g: u8 = x; }
		}`).warnings, Array.from({ length: 4 }, () => [98101, 'x']));
});

test('operation hazards and write-back conversions retain source spans', () => {
	const { warnings } = check(`
		function f(x: i32, p: f64, level: u8, flags: u32, i: f32, list: Uint8Array) {
			const bits: u8 = 300;
			const wider: i64 = x * x;
			const value: f32 = x / 3;
			const partial: f64 = 1 / 3;
			const tiny: f32 = 1e40;
			const rounded: f32 = p;
			level -= 10;
			level++;
			const a = x >> 32;
			const b = -flags;
			const bad = x / 0;
			const sign = flags + x;
			const never = level < 0;
			const item = list[i];
			const delay = Math.floor(x * 0.42);
			const wide = i * p;
		}`, { softwareDouble: true });
	assert.deepEqual(warnings, [
		[98102, '300'], [98112, 'x * x'], [98113, 'x / 3'], [98114, '1 / 3'], [98110, '1e40'],
		[98109, 'p'], [98119, 'level -= 10'], [98119, 'level++'], [98116, '32'], [98117, '-flags'],
		[98118, '0'], [98105, 'x'], [98120, 'level < 0'], [98121, 'i'], [98123, 'x'], [98115, 'i * p'],
	]);
});

test('numeric settings, category controls, severity and source positions', () => {
	for (const settings of [{ unknown: 'warn' }, { narrowing: 'yes' }, null, true]) {
		assert.throws(() => warningSettings(settings), TypeError);
	}
	const source = 'function f(x: i32) { const byte: u8 = x; }';
	assert.deepEqual(check(source, { numericWarnings: { narrowing: 'off' } }).warnings, []);
	const { diagnostics } = check(source, { warningsAsErrors: true });
	assert.equal(diagnostics[0].start, source.lastIndexOf('x'));
	assert.equal(diagnostics[0].category, ts.DiagnosticCategory.Error);
	assert.equal(diagnostics[0].messageText, "Implicit conversion from 'i32' to 'u8' keeps only the low 8 bits. Use u8(x) to check the value, or u8.wrap(x) if this is intended.");
	assert.equal(warningSettings()('constant', true), undefined);
	assert.equal(warningSettings({ libraries: 'error' })('sign', true), ts.DiagnosticCategory.Error);
});

test('destination kinds, exact checked calls, array copies and warning priorities', () => {
	const integer = typeFact('i32'), small = typeFact('u8'), wide = typeFact('u64');
	assert.equal(conversionWarning(integer, 'u32'), 98103);
	assert.equal(conversionWarning(integer, 'u8', { inferred: true, writeBack: true }), 98104);
	assert.equal(conversionWarning(integer, 'u8', { mode: 'copy' }), 98122);
	assert.equal(conversionWarning(small, 'u32', { mode: 'copy' }), undefined);
	assert.equal(conversionWarning(integer, 'f32'), 98123);
	assert.equal(conversionWarning(integer, 'f32', { range: [0, 100] }), undefined);
	assert.equal(conversionWarning(wide, 'f64'), 98108);
	assert.equal(conversionWarning({ ...wide, lo: 500n }, 'u8', { mode: 'checked' }), 98111);
	assert.equal(conversionWarning({ ...wide, lo: 500n }, 'u8', { mode: 'search' }), 98120);
	for (const mode of ['checked', 'saturate', 'wrap', 'trunc'])
		assert.equal(conversionWarning(integer, 'u8', { mode }), undefined);
	assert.deepEqual(check(`
		function f(x: i32, large: i64) {
			const a: u32 = x;
			const b: f32 = x;
			const c: f64 = large;
			const d: u8 = u8(700);
			const e: u8 = u8(x);
		}`).warnings, [[98103, 'x'], [98123, 'x'], [98108, 'large'], [98111, '700']]);
});

test('integer guards are conservative over signedness, fractions and values above 2^53', () => {
	for (const [lo, hi] of [[-2n, 5n], [0n, 6n], [9007199254740992n, 9007199254741000n]]) {
		const fact = { ...typeFact('i64'), lo, hi };
		for (const b of [-1, 0, 0.5, 1, lo, hi, Number(lo), Number(hi)]) {
			for (const [op, compare] of [['<', x => x < b], ['>', x => x > b], ['<=', x => x <= b],
				['>=', x => x >= b], ['==', x => x == b], ['!=', x => x != b]]) {
				for (let x = lo; x <= hi; x++) {
					const limited = refine(fact, op, { lo: b, hi: b }, compare(x));
					assert.ok(limited && limited.lo <= x && x <= limited.hi);
				}
			}
		}
	}
});

test('ordinary calls which shadow SDK methods cannot prove safe ranges', () => {
	assert.deepEqual(check(`
		function f(Math: { min(a:i32, b:i32): i32 }, x: i32) {
			if (Math.min(255, x) >= 0) { const q: u8 = x; }
		}
		function g(x: u8, y: u64) {
			const m: u64 = ~x;
			y |= 1 << 31;
			const f = y & ~0x0F;
		}`).warnings, [[98101, 'x'], [98103, '~x'], [98105, '1 << 31']]);
});

test('compiler library types, repeated cases and integer quotient contexts', () => {
	assert.deepEqual(check(`
		function f(a: i32, b: i32, chunk: Uint8Array) {
			const n: u32 = chunk.length;
			const x = Math.floor(chunk.length / 2);
			const y = Math.trunc(a / b);
			const z = Math.ceil(a / b);
			const q = a / 3;
			const rounded: f32 = q;
			switch (a) { case 1: break; case 1: break; default: break; }
		}`).warnings, [[98113, 'a / b'], [98113, 'a / 3'], [98120, '1']]);
});

test('conditional effects and replaced receivers cannot manufacture a bound', () => {
	assert.deepEqual(check(`
		function f(p: {a:i32}, other: {a:i32}, cb: ((arg:i32) => void) | undefined, x:i32) {
			p.a = (p = other, 0);
			const a: u8 = p.a;
			cb?.(x = 0);
			const b: u8 = x;
		}`).warnings, [[98101, 'p.a'], [98101, 'x']]);
});

test('ordinary assignments distinguish write-back from non-fitting operands', () => {
	assert.deepEqual(check(`
		function f(b: u8, count: i32, other: u8) {
			b += count;
			b = b + 10;
			b = 10 + b;
			b += 300;
			b = other + 1;
		}`).warnings, [[98101, 'b += count'], [98119, 'b + 10'], [98119, '10 + b'],
			[98101, 'b += 300'], [98101, 'other + 1']]);
});

test('floating facts use f32 for inferred work and retain explicit wide inputs', () => {
	const { facts } = check(`
		function f(i: u64, x: f64) {
			const small = 1.1;
			const sine = Math.sin(i);
			const power = i ** 2;
			const wide = Math.sin(x);
		}
	`);
	const byText = new Map([...facts].map(([node, value]) => [node.getText(), value]));
	for (const expr of ['1.1', 'Math.sin(i)', 'i ** 2']) {
		assert.equal(byText.get(expr)?.kind, 'f32', expr);
		assert.equal(byText.get(expr).single, true, expr);
	}
	assert.equal(byText.get('1.1').lo, Math.fround(1.1));
	assert.equal(byText.get('Math.sin(x)').kind, 'f64');
});
