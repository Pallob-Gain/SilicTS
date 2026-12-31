// SilicTS music spectrum-ring regression: the LVGL-style mirrored ring with raised-cosine
// bands, rotation counters and colour buckets keeps exact f32 geometry bytes. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {join, resolve} from 'node:path';
import ts from 'typescript';
import {compileSource} from '../compiler/index.mjs';
import { decodeOutput } from '../tools/protocol.mjs';

const root=resolve(import.meta.dirname,'..');
const source=await readFile(join(root,'examples/music/src/canvas.ts'),'utf8');
const geometryFunctions=['directions','createTaper','initialize','createData','createMotion','prepareGeometry','advance','addBand','accumulate','assign','updateGeometry','updateSide'];
function geometrySource(text){
	const ast=ts.createSourceFile('canvas.ts',text,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS);
	return 'const artSize=226;\n'+ast.statements.filter(statement=>{
		if(ts.isImportDeclaration(statement))return statement.importClause?.isTypeOnly;
		if(ts.isFunctionDeclaration(statement)&&!geometryFunctions.includes(statement.name?.text))return false;
		if(ts.isVariableStatement(statement)&&statement.declarationList.declarations.some(declaration=>['spectrum','context'].includes(declaration.name.getText(ast))))return false;
		return true;
	}).map(statement=>statement.getFullText(ast)).join('\n')
		+'\nconst bucketIds=motion.bucket;\nfunction geometry(levels:Float32Array):void {prepareGeometry(levels);updateGeometry(0,40,f32(artSize/2));}\n';
}
const f=Math.fround;
const radians=f(0.017453292519943295);
// Independent model of the compiled arithmetic: every f32 operation rounds before the next.
class Ring{
	constructor(){
		this.dx=new Float32Array(40);this.dy=new Float32Array(40);
		for(let bar=0;bar<40;bar++){const angle=f(f(f(4.5)+f(9*bar))*radians);this.dx[bar]=f(Math.sin(angle));this.dy[bar]=f(-Math.cos(angle));}
		this.taper=new Float32Array(34);let start=0;
		for(let band=0;band<4;band++){
			const width=[20,8,4,2][band];
			for(let step=0;step<width;step++){const angle=f(f(f(f(step*360)/width)+180)*radians);this.taper[start+step]=f(f(180+f(180*f(Math.cos(angle))))/512);}
			start+=width;
		}
		this.dark=new Float32Array(80);this.light=new Float32Array(80);
		const center=f(113),root=f(52),rest=f(58);
		for(let index=0;index<40;index++){
			const output=index%2===0?this.dark:this.light,offset=Math.floor(index/2)*4;
			output[offset]=f(center+f(this.dx[index]*root));output[offset+1]=f(center+f(this.dy[index]*root));
			output[offset+2]=f(center+f(this.dx[index]*rest));output[offset+3]=f(center+f(this.dy[index]*rest));
		}
		this.radius=new Float32Array(20);this.target=new Float32Array(40);this.bucket=new Float32Array(40);
		this.offsets=[14,5,13,11,12,7,6,1,12,7];
		this.frame=0;this.barRot=0;this.barOfs=0;this.bassCnt=0;this.lastBass=-1000;
	}
	frameWith(levels){
		let sum=f(0),peak=f(0),low=f(0);
		for(let band=0;band<8;band++){const level=f(levels[band]);sum=f(sum+level);if(level>peak)peak=level;if(band<4)low=f(low+level);}
		const bass=f(sum*f(.03125));
		this.frame++;if(this.frame>1000000){this.frame=21;this.lastBass=0;}
		if(bass>f(12)&&this.frame-this.lastBass>5){this.lastBass=this.frame;this.bassCnt++;if(this.bassCnt>=2){this.bassCnt=0;this.barOfs=(this.barOfs+1)%10;}}
		if(bass<f(4))this.barRot=(this.barRot+1)%20;
		this.radius.fill(0);
		const addBand=(band,width,tableStart,amplitude)=>{
			for(let step=0;step<width;step++){
				const slot=(band*5-Math.trunc(width/2)+step+20)%20;
				this.radius[slot]=f(this.radius[slot]+f(amplitude*this.taper[tableStart+step]));
			}
		};
		addBand(0,20,0,bass);addBand(1,8,20,f(low*f(.145)));addBand(2,4,28,f(peak*f(.76)));addBand(3,2,32,f(f(sum-low)*f(.14)));
		const blend=this.frame<20?f(this.frame):f(20);
		const first=this.barRot+this.offsets[this.barOfs],second=this.barRot+this.offsets[(this.barOfs+1)%10];
		for(let bar=0;bar<40;bar++){
			const slot=bar>=20?bar-20:19-bar;
			const a=this.radius[(slot+first)%20],b=this.radius[(slot+second)%20];
			this.target[bar]=f(f(f(b*blend)+f(a*f(f(20)-blend)))*f(.05));
		}
		const center=f(113),rest=f(58),limit=f(center-f(1)),scale=f(f(limit-rest)*f(.01887));
		for(let index=0;index<40;index++){
			const value=this.target[index];let outer=f(rest+f(value*scale));if(outer>limit)outer=limit;
			const output=index%2===0?this.dark:this.light,offset=Math.floor(index/2)*4;
			output[offset+2]=f(center+f(this.dx[index]*outer));output[offset+3]=f(center+f(this.dy[index]*outer));
			this.bucket[index]=value<f(5.6)?0:value<f(11)?1:value<f(16.4)?2:3;
		}
		const hex=array=>Buffer.from(array.buffer,array.byteOffset,array.byteLength).toString('hex');
		return 'RING '+hex(this.dark)+' '+hex(this.light)+' '+hex(this.bucket);
	}
}

test('compiled Music ring retains mirrored f32 geometry, rotation counters and colour buckets',{timeout:60000},async()=>{
	await mkdir(join(root,'out'),{recursive:true});const directory=await mkdtemp(join(root,'out','music-geometry-test-'));
	// Quiet frames rotate the ring, loud frames (mean above 48) trigger bass hits, and the
	// first twenty frames blend two shuffles; views with byte offsets reuse their storage.
	const frames=[[0,0,0,0,0,0,0,0],[5,3,8,2,1,4,6,2],[90,80,100,70,60,95,85,75],[100,100,100,100,100,100,100,100],[12,66,0,99,80,1,33,6],
		[100,90,100,90,100,90,100,90],[0,0,0,0,0,0,0,0],[100,100,100,100,100,100,100,100],[40,10,70,20,55,5,90,35],[100,100,100,100,100,100,100,100],
		[100,100,100,100,100,100,100,100],[2,2,2,2,2,2,2,2],[100,100,100,100,100,100,100,100],[100,100,100,100,100,100,100,100]];
	const body=`
function dump(levels:Float32Array):void{geometry(levels);console.log('RING',Buffer.from(data.dark.buffer).toString('hex'),Buffer.from(data.light.buffer).toString('hex'),Buffer.from(bucketIds.buffer).toString('hex'));}
const storage=new Float32Array(12),view=storage.subarray(2,10);
${[0, 5, 10].map(start => `function part${start}():void{${frames.slice(start, start + 5).map(frame => `view.set(${JSON.stringify(frame)});dump(view);`).join('')}}`).join('\n')}
part0();part5();part10();`;
	const input=join(directory,'app.uvm');await writeFile(input,compileSource(geometrySource(source)+body,{fileName:join(directory,'main.ts'),target:'desktop'}));
	const runtime=join(process.env.CARGO_TARGET_DIR?resolve(root,process.env.CARGO_TARGET_DIR):join(root,'target'),'debug',process.platform==='win32'?'uvm-runtime.exe':'uvm-runtime');
	const result=spawnSync(runtime,[input,'--budget','5000000'],{cwd:root,windowsHide:true,encoding:'latin1',input:'quit\n',timeout:30000,maxBuffer:4*1024*1024});
	assert.equal(result.error,undefined);assert.equal(result.status,0,result.stderr);
	const snapshot=decodeOutput(result.stdout)[0];assert.equal(snapshot.faulted,false,JSON.stringify(snapshot.failure));
	const ring=new Ring();
	assert.deepEqual(snapshot.logs,frames.map(frame=>ring.frameWith(frame)));
});
