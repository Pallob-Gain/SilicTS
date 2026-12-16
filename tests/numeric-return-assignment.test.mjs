// SilicTS numeric writes through inferred call results. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { check, checkFiles } from './helpers/numeric-machine.mjs';

test('assignment inference projects unannotated call results with or without a seed', () => {
	const r = check('function value(){return 1;} let s=0; s+=value(); let n; n=value(); ' +
		'function next(initial=2){return initial+1;} let seed=next(); let fromCall; fromCall=seed; ' +
		'function work(x:f32){ const scale = () => x*2; function nested(){function unrelated(){return 1.5;} return scale();} ' +
		'let total=0.0; total+=nested(); let sample; sample=nested(); let title; title="ok"; }');
	assert.deepEqual(r.codes, []);
	for (const [name, expected] of Object.entries({ s:'i32', n:'i32', fromCall:'i32', total:'f32', sample:'f32' }))
		assert.equal(r.bindings[name], expected, name);
	assert.equal(r.bindings.title, undefined);
});

test('multi-arm numeric results keep their default widths in direct writes and reductions', () => {
	const r = checkFiles('main.ts', {
		'values.ts': 'export function mask(flag:boolean){if(flag)return 0xffffffff; return 1;}',
		'main.ts': 'import {mask} from "./values"; function f(a:i32[]){let sum=0; sum+=mask(true); let word; word=mask(false); return a.reduce((total,x)=>total+mask(x>0),0);}',
	});
	assert.deepEqual(r.codes, []);
	for (const name of ['sum', 'word', 'total']) assert.equal(r.bindings[name], 'u32', name);
	const mixed = check('function value(flag:boolean){if(flag)return 1; return 1.5;} let n=0; n+=value(true);');
	assert.ok(mixed.codes.includes(98016));
});

test('inference does not use a widened TS result to break recursive dependencies', () => {
	for (const write of ['let n=0; n+=loop();', 'let n; n=loop()|0;']) {
		const r = check('function loop(){return loop()|0;}' + write);
		assert.ok(r.codes.includes(98016), write);
	}
});

test('inferred writes use single precision unless the operand supplies f64', () => {
	const r = checkFiles('main.ts', {
		'input.js': 'export function sample(){return 0.125;}',
		'main.ts': `import { sample } from "./input.js";
			function gain(step = 0.2) { return step; }
			function f(w: u64, exact: f64, values: Float64Array) {
				let total = 0.0, wide = 0.0;
				let inferred, sine, power, nested, precise, storage, legacy;
				total += gain();
				inferred = gain();
				sine = Math.sin(w);
				power = Math.pow(w, 2);
				nested = Math.sqrt(Math.pow(gain(), w));
				wide += exact;
				precise = Math.pow(exact, 2);
				storage = values[0];
				legacy = sample();
			}`,
	});
	assert.deepEqual(r.codes, []);
	for (const name of ['total', 'inferred', 'sine', 'power', 'nested'])
		assert.equal(r.bindings[name], 'f32', name);
	for (const name of ['wide', 'precise', 'storage', 'legacy'])
		assert.equal(r.bindings[name], 'f64', name);
	assert.ok(check('let index = 0; index += Math.sqrt(2);').codes.includes(98016));
});
