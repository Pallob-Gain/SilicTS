// SilicTS typed Promise callback parity. Project license not selected.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import ts from 'typescript';
import { compareTyped } from './typed-executors.mjs';

const source = `
// A constant number needs no variable, so the captured values are parameters.
function makeStep(factor: int, offset: int) {
	return (x: int): int => x * factor + offset;
}
function makeAsync(bonus: int) {
	return async (x: int): Promise<int> => x < 20 ? x + bonus : x - bonus;
}
function makeWide(factor: int, offset: int, adjust: int) {
	return (x: int): int => x * factor + offset - adjust;
}
function makeRecovery(fallback: int, scale: int, offset: int, delta: int) {
	return async (): Promise<int> => fallback * scale + offset - delta;
}
const step = makeStep(7, 2);
const adapt = makeAsync(1);
const source = Promise.resolve<int>(3);
const first = source.then(step);
const second = source.then(adapt);
console.log('distinct', source !== first, first !== second);
first.then(value => console.log('sync', value));
second.then(value => console.log('async', value));
source.then(() => console.log('peer')).then(() => console.log('peer again'));
const low = await second;
console.log('pair', await first, low);
const high = await first.then(adapt);
console.log('high', high);
const recover = Promise.reject<int>(new Error('rejected')).then(step);
console.log('recover', await recover.catch(error => error.message));
const wide = source.then(makeWide(3, 7, 9));
const rescue = recover.catch(makeRecovery(42, 1, 3, 2));
const cleaned = source.finally(() => 7);
const preserved = recover.finally(makeRecovery(42, 1, 3, 2)).catch(error => error.message);
source.then(() => console.log('last peer')).then(() => console.log('later peer'));
cleaned.then(value => console.log('cleaned', value));
preserved.then(message => console.log('preserved', message));
console.log('wide', await wide, await rescue);
console.log('done', await cleaned, await preserved);
`;

test('scalar Promise closures preserve peer order, adoption, branches and rejection across reset',
	{ timeout: 360000 }, async t => {
		const { outputText } = ts.transpileModule(source, { compilerOptions: {
			target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
		} });
		const oracle = spawnSync(process.execPath, ['--input-type=module', '-e', outputText],
			{ encoding: 'utf8', windowsHide: true, timeout: 10000 });
		assert.ifError(oracle.error);
		assert.equal(oracle.status, 0, oracle.stderr);
		await compareTyped(t, source, oracle.stdout.trimEnd().split(/\r?\n/), ir => {
			// The factories capture one to four values. Require a registered scalar
			// entry for each target, including the branching async callback.
			const entries = [...ir.matchAll(/call i32 @uvm_aot_closure\(ptr %ctx, i32 \d+, i32 (\d+), i32 (\d+)\)/g)];
			assert.ok(entries.some(([, id, window]) => Number(window) >>> 16 === 0 &&
				ir.includes(`define i32 @uvm_aot_scalar_adapter_${id}(`)), 'missing zero-capture cleanup adapter');
			for (const count of [1, 2, 3, 4]) {
				const callback = entries.find(([, , window]) => Number(window) >>> 16 === count);
				assert.ok(callback, `missing closure with ${count} captures`);
				assert.ok(ir.includes(`define i32 @uvm_aot_scalar_adapter_${callback[1]}(`));
			}
		});
	});
