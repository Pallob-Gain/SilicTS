// SilicTS N1 source diagnostic goldens. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import { check, checkFiles } from './helpers/numeric-machine.mjs';
import { numericCategories } from '../compiler/numeric-warnings.mjs';

const goldens = JSON.parse(fs.readFileSync(new URL('./fixtures/numeric-warnings.json', import.meta.url), 'utf8'));
const board = { softwareDouble: true };
function diagnostics(text, options = board) {
	const result = check(text, options);
	assert.deepEqual(result.codes, [], text);
	return result.diagnostics.map(d => [d.code, text.slice(d.start, d.start + d.length)]);
}

test('every warning has one precise source span and two silent alternatives', () => {
	assert.deepEqual(goldens.map(g => g.code), Object.keys(numericCategories).map(Number));
	for (const { source, safe, explicit, ...expected } of goldens) {
		const r = check(source, board);
		assert.deepEqual(r.diagnostics.map(({ category, code, start, length, messageText }) =>
			({ category, code, start, length, messageText })), [{ ...expected, category: ts.DiagnosticCategory.Warning }], source);
		assert.equal(r.diagnostics[0].file, r.source);
		assert.deepEqual(diagnostics(safe), [], safe);
		assert.deepEqual(diagnostics(explicit), [], explicit);
	}
});

test('integer quotient origin follows actual reads, through aliases, until the next write', () => {
	const cases = [
		['const q=x/3; const a=q; const b=(a); const n:f32=b;', [[98113, 'x/3']]],
		['let q=x/3; const n:f32=q; q=2; const m:f32=q;', [[98113, 'x/3']]],
		['let q=x/3; q=2; const n:f32=q;', []],
		['let q=x/3; q=x/5; const n:f32=q;', [[98113, 'x/5']]],
		['let q=x/3; if(ok)q=2; const n:f32=q;', [[98123, 'q']]],
		['const q:i32=x/3; const n:f32=q;', [[98123, 'q']]],
		['const q=x/3; const text=String(q);', [[98113, 'x/3']]],
		['const q=x/3; const t=`${q}`; const n:f32=q;', [[98113, 'x/3']]],
		['const a=Math.floor(x/3); const b=Math.ceil(x/5); const c=Math.trunc(x/7);', [[98113, 'x/3'], [98113, 'x/5']]],
		['const q=x/3; const n=y+q;', [[98113, 'x/3']]],
		['const q=x/3; const n=y+f32(q);', []],
	];
	for (const [body, expected] of cases)
		assert.deepEqual(diagnostics('function f(x:i32,ok:boolean,y:f32){'+body+'}'), expected, body);
});

test('mixed arithmetic reports integer precision before storage, once per source operand', () => {
	const cases = [
		['x+y', [[98123, 'x']]], ['w+y', [[98108, 'w']]], ['d+w', [[98108, 'w']]],
		['f32(x)+y', []], ['(x&255)+y', []], ['y+16777217', [[98108, '16777217']]],
		['y+1e40', [[98110, '1e40']]], ['y+0.125', []],
	];
	for (const [expr, expected] of cases)
		assert.deepEqual(diagnostics('function f(x:i32,y:f32,w:i64,d:f64){const result='+expr+';}'), expected, expr);
});

test('the bigint of a union gives a number no range and no destination', () => {
	const cases = [
		["if(x<0)r='a';if(x>=0)r='b';if(x>300)r='c';", []],
		["if(typeof x==='bigint'){const l=[x,300];r=String(l.length);}", []],
		["if(typeof x!=='bigint'&&x>300)r='a';", [[98120, 'x>300']]],
	];
	for (const [body, expected] of cases)
		assert.deepEqual(diagnostics("function f(x:u8|bigint){let r='';"+body+'return r;}'), expected, body);
});

test('software double promotion follows the destination and suppresses only a redundant precision warning', () => {
	const mixed = 'function f(y:f32,d:f64){const result:f32=(y+d)*2;}';
	assert.deepEqual(diagnostics(mixed), [[98115, 'y+d']]);
	assert.deepEqual(diagnostics(mixed, { softwareDouble: false }), [[98109, '(y+d)*2']]);
	assert.deepEqual(diagnostics(mixed, { ...board, numericWarnings: { 'double-promotion': 'off' } }), [[98109, '(y+d)*2']]);
	assert.deepEqual(diagnostics('function f(x:i32){const a=Math.sqrt(x);return x+0.5;}'), [[98123, 'x'], [98123, 'x']]);
	assert.deepEqual(diagnostics('function f(x:i32,d:f64):f64 {const a:f64=Math.sqrt(x); const b=(x+0.5)*d;return x+0.5;}'), [[98115, '(x+0.5)*d'], [98123, 'x']]);
	assert.deepEqual(diagnostics('function f(n:u64){const v=n+0.5;const t=Math.sqrt(n);}'), [[98108, 'n'], [98108, 'n']]);
	assert.deepEqual(diagnostics('function f(n:u16){const v=n+0.5;const t=Math.sqrt(n);}'), []);
});

test('known values report the converted or wrapped result', () => {
	const r = check('function f(){const frac:u8=3.7; const rounded:f32=16777217;const product=i32(1000000)*10000;}');
	assert.deepEqual(r.diagnostics.map(d => d.code), [98106, 98108, 98111]);
	assert.match(r.diagnostics[0].messageText, /3\.7.*becomes 3\./);
	assert.match(r.diagnostics[1].messageText, /16777217.*becomes 16777216\./);
	assert.match(r.diagnostics[2].messageText, /10000000000 becomes 1410065408/);
});

test('the default of a pattern warns like any other stored value', () => {
	const lost = [
		'function f(r:{x?:i32}):i32 {const {x=0.5}=r;return x;}',
		'function f({x=0.5}:{x?:i32}):i32 {return x;}',
		'const f=({x=0.5}:{x?:i32}):i32=>x;',
		'function f(l:i32[]):i32 {const [x=0.5]=l;return x;}',
		'function f(r:{x?:i32}):i32 {let x:i32=1;({x=0.5}=r);return x;}',
		'function f(l:{x?:i32}[]) {for(const {x=0.5} of l)f([{x}]);}',
		'function f(r:{o?:{x?:i32}}):i32 {const {o:{x=0.5}={}}=r;return x;}',
		'function f(on:boolean,w:i32):i32 {const [x=0.5]=on?[w]:[];return x;}',
	];
	for (const source of lost) assert.deepEqual(diagnostics(source), [[98106, '0.5']], source);
	assert.deepEqual(diagnostics('function f(r:{x?:u8}):u8 {const {x=600}=r;return x;}'), [[98102, '600']]);
	for (const source of ['function f(r:{x?:f32}):f32 {const {x=0.5}=r;return x;}', 'function f({x=5}:{x?:i32}):i32 {return x;}',
		'function f(r:{x?:i32},w:f32):i32 {const {x=i32.trunc(w)}=r;return x;}', 'function f(on:boolean):f32 {const {o={x:0.5}}=on?{o:{x:3}}:{};return o.x;}']) assert.deepEqual(diagnostics(source), [], source);
	// Two new records of one expression store a type that holds both numbers.
	assert.deepEqual(diagnostics('function f(on:boolean,w:i32):f32 {const {o={x:0.5}}=on?{o:{x:w}}:{};return o.x;}'), [[98123, 'w']]);
});

test('the default of a pattern knows the facts at its declaration and changes them like any other code', () => {
	const inside = body => `function f(r:{x?:u8},w:i32) {if(w>=0&&w<100)${body}}`;
	for (const source of [inside('{const {x=w}=r;}'), inside('for(let i=0;i<3;i++){const {x=w}=r;}'), inside('while(true){const {x=w}=r;break;}'),
		'function f(r:{x?:u8},v:i32) {const w=v&255;const {x=w}=r;}', 'function f(r:u8[],w:i32) {if(w>=0&&w<100){const [x=w]=r;}}',
		'function f(r:{x?:u8}[],w:i32) {if(w>=0&&w<100)for(const {x=w} of r)f([{x}],w);}']) assert.deepEqual(diagnostics(source), [], source);
	assert.deepEqual(diagnostics('function f(r:{x?:u8},w:i32) {const {x=w}=r;}'), [[98101, 'w']]);
	// The default writes w, or a function or getter does so before the next use.
	for (const [source, text] of [
		['function f(r:{x?:i32},w:i32) {if(w>=0&&w<100){const {x=(w=1000)}=r;const y:u8=w;}}', 'w'],
		['function f(r:{x?:i32},w:i32) {const set=()=>{w=1000;return 1;};if(w>=0&&w<100){const {x=set()}=r;const y:u8=w;}}', 'w'],
		['class K {n=5;get x():i32|undefined {this.n=1000;return undefined;} go() {if(this.n>=0&&this.n<100){const {x=1}=this;const y:u8=this.n;}}}', 'this.n'],
	]) assert.deepEqual(diagnostics(source), [[98101, text]], source);
});

test('a value that shows only whole numbers loses no fraction', () => {
	assert.deepEqual(diagnostics('function f(x:0.5|5) {let y:i32=0;if(x===5)y=x;}'), []);
	for (const source of ['function f(x:0.5|5) {let y:i32=0;y=x;}', 'function f(x:f32) {let y:i32=0;y=x;}']) assert.deepEqual(diagnostics(source), [[98106, 'x']], source);
});

test('search compares the original key and JavaScript sources keep their ECMAScript semantics', () => {
	assert.deepEqual(diagnostics('function f(a:u8[]){a.includes(0.5);a.indexOf(300);a.includes(200);}'), [[98120, '0.5'], [98120, '300']]);
	for (const file of ['main.js', 'main.cjs', 'main.mjs']) {
		assert.deepEqual(checkFiles(file, { [file]: 'const x=1/3; const y=2<<40;' }, board).diagnostics, []);
	}
});

test('section 12.6 ring, clamp, mask, kind and exact conversion examples', () => {
	assert.deepEqual(diagnostics(`
		function convert(value:i32):u8 { if(value>=0&&value<=255)return value; return 0; }
		function use(word:u32,n:u32,level:i32,list:i32[],f:f32,flags:u64,blink:boolean) {
			let mask:u8=0;
			for(let bit=0;bit<8;bit++)mask|=1<<bit;
			const low:u8=word&0xFF;
			const digit:u8=n%10;
			const percent:u8=Math.min(100,Math.max(0,level));
			const count:u32=list.length;
			const duration=Math.floor(list.length/2);
			const ratio=Math.trunc(level/7);
			const c:u8=Math.min(100,Math.max(0,Math.round(f)));
			const READY:u32=1<<31;
			const more=flags&~0x0F;
			const open:f32=blink?0.12:1;
		}
		declare function moveTo(a:f32,b:f32):void;
		function draw(x:i32,y:f32){moveTo(x-12.5,y);}
	`), [[98123, 'x']]);
	assert.deepEqual(diagnostics('declare function moveTo(x:f32):void;function draw(x:i32){moveTo(f32(x)-12.5);}'), []);
	assert.deepEqual(diagnostics(`
		function scale(value:f32):u8 {if(value>=0&&value<=255)return value;return 0;}
		function use(n:i32,level:u8,flags:u64,f:f32){
			const digit:u8=n%10;
			level-=10;level++;
			flags|=1<<31;
			const m:u64=~level;
			const c:u8=Math.min(20,Math.max(10,Math.round(f)));
		}
	`), [[98106, 'value'], [98101, 'n%10'], [98119, 'level-=10'], [98119, 'level++'],
		[98105, '1<<31'], [98103, '~level'], [98107, 'Math.min(20,Math.max(10,Math.round(f)))']]);
});
