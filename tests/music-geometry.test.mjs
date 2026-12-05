// SilicTS music geometry byte-level regression. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {join, resolve} from 'node:path';
import ts from 'typescript';
import {compileSource} from '../compiler/index.mjs';

const root=resolve(import.meta.dirname,'..');
const source=await readFile(join(root,'examples/music/canvas.ts'),'utf8');
function geometrySource(text){
	const ast=ts.createSourceFile('canvas.ts',text,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS);
	return 'const artSize=226;\n'+ast.statements.filter(statement=>{
		if(ts.isImportDeclaration(statement))return false;
		if(ts.isFunctionDeclaration(statement)&&!['dxValues','dyValues','createData','initializeGeometry','prepareGeometry','smoothBands','updateGeometry'].includes(statement.name?.text))return false;
		if(ts.isVariableStatement(statement)&&statement.declarationList.declarations.some(declaration=>['spectrum','context'].includes(declaration.name.getText(ast))))return false;
		return true;
	}).map(statement=>statement.getFullText(ast).replaceAll('CanvasRenderingContext2D','unknown')).join('\n')+(text.includes('const data = createData();')?'\nconst dark=data.dark,light=data.light,smooth=data.smooth,silence=data.silence;\nfunction geometry(levels:Float32Array):void {prepareGeometry(levels);updateGeometry(0,8,f32(artSize/2),f32(artSize/2)-f32(17));}\n':'');
}
const f=Math.fround;
const coefficients=name=>source.match(new RegExp('function '+name+'Values[\\s\\S]*?\\(\\[([^\\]]+)\\]\\)'))[1].split(',').map(value=>f(Number(value)));
const dx=coefficients('dx'),dy=coefficients('dy');
function reference(levels,smooth){
	const dark=new Float32Array(80),light=new Float32Array(80),center=f(113),inner=f(center-f(17));
	for(let band=0;band<8;band++){const previous=smooth[band];smooth[band]=f(previous+f(f(f(levels[band])-previous)*f(.35)));}
	for(let index=0;index<40;index++){
		const band=Math.floor(index/5),mix=f(f(index%5)*f(.2));
		const value=f(f(smooth[band]*f(f(1)-mix))+f(smooth[(band+1)%8]*mix));
		const outer=f(f(inner+f(3))+f(value*f(.12))),offset=Math.floor(index/2)*4,output=index%2===0?dark:light;
		output[offset]=f(center+f(dx[index]*inner));output[offset+1]=f(center+f(dy[index]*inner));
		output[offset+2]=f(center+f(dx[index]*outer));output[offset+3]=f(center+f(dy[index]*outer));
	}
	const hex=array=>Buffer.from(array.buffer,array.byteOffset,array.byteLength).toString('hex');
	return 'POINTS '+hex(dark)+' '+hex(light)+' '+hex(smooth);
}

test('compiled Music geometry retains f32 output bytes across reused, changed and offset views',{timeout:60000},async()=>{
	await mkdir(join(root,'out'),{recursive:true});const directory=await mkdtemp(join(root,'out','music-geometry-test-'));
	const first=[0,25,50,75,100,13,47,93],second=[12.25,66.875,0,99.5,80,1,33.25,6.5];
	const body=`
function dump(levels:Float32Array):void{geometry(levels);console.log('POINTS',Buffer.from(dark.buffer).toString('hex'),Buffer.from(light.buffer).toString('hex'),Buffer.from(smooth.buffer).toString('hex'));}
const firstStorage=new Float32Array(12),first=firstStorage.subarray(2,10);first.set(${JSON.stringify(first)});
const secondStorage=new Float32Array(10),second=secondStorage.subarray(1,9);second.set(${JSON.stringify(second)});
dump(first);first[0]=33;dump(first);dump(second);dump(first);smooth.fill(f32(0));dump(silence);dump(second);`;
	const input=join(directory,'app.uvm');await writeFile(input,compileSource(geometrySource(source)+body,{fileName:join(directory,'main.ts'),target:'desktop'}));
	const runtime=join(process.env.CARGO_TARGET_DIR?resolve(root,process.env.CARGO_TARGET_DIR):join(root,'target'),'debug',process.platform==='win32'?'uvm-runtime.exe':'uvm-runtime');
	const result=spawnSync(runtime,[input,'--budget','1000000'],{cwd:root,windowsHide:true,encoding:'utf8',input:'quit\n',timeout:30000,maxBuffer:4*1024*1024});
	assert.equal(result.error,undefined);assert.equal(result.status,0,result.stderr);
	const snapshot=JSON.parse(result.stdout.trim());assert.equal(snapshot.faulted,false,JSON.stringify(snapshot.failure));
	const smooth=new Float32Array(8),expected=[reference(first,smooth)];first[0]=33;expected.push(reference(first,smooth),reference(second,smooth),reference(first,smooth));
	smooth.fill(0);expected.push(reference(new Float32Array(8),smooth),reference(second,smooth));
	assert.deepEqual(snapshot.logs,expected);
});
