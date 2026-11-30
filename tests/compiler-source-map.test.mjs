// SilicTS compiler source-map provenance checks. No license selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { compileSourceArtifact, compileSource } from '../compiler/index.mjs';
import { validateSourceMap, sourceLocation } from '../tools/aot-debug.mjs';
import { lowerHtmlSource } from '../compiler/ssr.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
test('compiler records exact imported function positions and hashes without embedding sources',()=>{
	const source=`import {sum} from './math';\nconsole.log(sum(20,22));`;
	const math=`export function sum(a:number,b:number){\n  return a+b;\n}\n`;
	const options={fileName:'out/source-map/main.ts',files:{'math.ts':math},target:'desktop'};
	const artifact=compileSourceArtifact(source,options),map=validateSourceMap(artifact.sourceMap,artifact.binary);
	assert.deepEqual(artifact.binary,compileSource(source,options));
	const file=map.files.find(item=>item.path===path.resolve('out/source-map/math.ts'));
	assert.equal(file.sha256,hash(math));assert.equal(file.generated,undefined);assert.equal(file.text,undefined);
	const sum=map.functions.find(item=>item.name==='sum');assert.ok(sum.positions.length>0);
	assert.ok(sum.positions.some(item=>item.line===2&&item.column===10));
	assert.equal(sourceLocation(map,sum.id,sum.positions[0].pc).path,file.path);
	assert.equal(sourceLocation(map,sum.id,sum.positions.at(-1).pc+1),null,'implicit bookkeeping has no fabricated source position');
});
test('compiler marks lowered HTML positions as generated rather than original JSX',()=>{
	const app=`/** @jsxImportSource @silicts/ssr */\nexport function App(){return <main>Hello</main>;}`;
	const main=`import {render} from '@silicts/ssr';import {App} from './app';await render(App,{}, {write:async (text:string):Promise<void>=>{console.log(text);}});`;
	const options={fileName:'out/source-map-html/main.ts',files:{'app.jsx':app},target:'desktop'};
	const {binary,sourceMap}=compileSourceArtifact(main,options);validateSourceMap(sourceMap,binary);
	const original=path.resolve('out/source-map-html/app.jsx'),file=sourceMap.files.find(item=>item.originalPath===original);
	assert.ok(file);assert.equal(file.generated,true);assert.equal(file.path,`${original}.silicts-generated.ts`);
	assert.equal(file.sha256,hash(lowerHtmlSource(app,original,()=>undefined)));
	assert.notEqual(file.sha256,hash(app));assert.equal(sourceMap.files.some(item=>item.path===original),false);
});
