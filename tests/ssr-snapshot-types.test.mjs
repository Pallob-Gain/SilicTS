// SilicTS compile-time SSR snapshot input contracts. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { compileSource } from '../compiler/index.mjs';

const fileName = resolve('out/ssr-snapshot-types.ts');
const snapshotImport = "import { snapshot } from '../sdk/ssr/native';";
const compile = source => compileSource(source, { fileName });
const rejected = source => assert.throws(() => compile(source), /SSR snapshot:/, source);

test('SSR snapshots accept exact scalar kinds, optional fields and nested data', () => {
	assert.ok(compile(snapshotImport + `
		interface Row { name:string; value:u64; optional?:string }
		const rows:Row[]=[{name:'one',value:u64(5)}];
		const copy=snapshot({rows, empty:undefined, nil:null, flag:true, text:'ok',
			a:u8(1),b:u16(2),c:u32(3),d:u64(4),e:i8(-1),f:i16(-2),g:i32(-3),h:i64(-4),
			i:f32(1.25),j:f64(2.5),k:usize(1),l:isize(-1), ordinary:1});
	`).length > 0);
});

test('snapshot record arrays check every literal against the exact rest element', () => {
	const setup = snapshotImport + 'interface Row { marker:int } const rows:Row[]=[];';
	assert.ok(compile(setup + 'let i=1;rows.push({marker:i},{marker:2});snapshot(rows);').length > 0);
	for (const [body, diagnostic] of [
		["rows.push({marker:1},{marker:'wrong'});", /not assignable to type 'i32'/],
		["rows.push({other:1});", /'other' does not exist in type 'Row'/],
		["const wrong:{marker:u16}={marker:1}; rows.push(wrong);", /native numeric kinds are disjoint|Numeric storage types differ/],
		["const unsafe:any=0; rows.push({marker:unsafe});", /any is not supported/],
	]) assert.throws(() => compile(setup + body), diagnostic);
});

test('SSR snapshots reject concrete unsupported nested payloads', () => {
	for (const expression of [
		'new Date()', 'new Map<string,int>()', 'new Uint8Array([1])',
		'new Error("failure")', '()=>1', '{get n(){return 1;}}', '1n', 'Symbol.iterator',
	]) rejected(snapshotImport + 'const copy=snapshot({nested:' + expression + '});');
	rejected(snapshotImport + 'class Props {n=1;} const copy=snapshot(new Props());');
	assert.throws(() => compile(snapshotImport + 'const copy=snapshot({outer:{callback:()=>1}});'), /props\.outer\.callback/);
});

test('SSR render wrappers enforce the same props contract by declaration identity', () => {
	for (const name of ['render', 'renderFragment']) rejected(`
		import { ${name} as draw, type Writer } from '@silicts/ssr';
		const writer:Writer={async write(chunk:string):Promise<void>{}};
		interface Props { callback:()=>int }
		function component(props:Props){return async(writer:Writer):Promise<void>=>{};}
		draw(component,{callback:()=>1},writer);
	`);
	rejected(`
		import { Response } from '@silicts/http';
		import type { Writer } from '@silicts/ssr';
		interface Props { callback:()=>int }
		function component(props:Props){return async(writer:Writer):Promise<void>=>{};}
		function serve(response:Response){return response.render(component,{callback:()=>1});}
	`);
});

test('SSR restrictions do not apply to unrelated methods or reject unresolved generic bodies', () => {
	assert.ok(compile(snapshotImport + `
		function forward<T>(value:T):T|Error{return snapshot(value);}
		function render<T>(value:T):T{return value;}
		const callback=render(()=>1);
		class Props {n=1;}
		const result=forward(new Props());
	`).length > 0);
});

test('SSR plain concrete render props still compile without conversion wrappers', () => {
	assert.ok(compile(`
		import { render, type Writer } from '@silicts/ssr';
		interface Props { value:u64; flags:boolean[] }
		function component(props:Props){return async(writer:Writer):Promise<void>=>{await writer.write(String(props.value));};}
		const writer:Writer={async write(chunk:string):Promise<void>{}};
		render(component,{value:u64(3),flags:[true,false]},writer);
	`).length > 0);
});

test('SSR diagnostics terminate on recursive record and indexed types', () => {
	assert.ok(compile(snapshotImport + 'interface Data{value:int;next?:Data}function copy(value:Data){return snapshot(value);}const result=copy({value:1});').length > 0);
	rejected(snapshotImport + 'interface Data{next?:Data;callback:()=>void}function copy(value:Data){return snapshot(value);}');
	rejected(snapshotImport + 'interface Bag{[key:string]:int|(()=>void)}const bag:Bag={};const copy=snapshot(bag);');
});
