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
