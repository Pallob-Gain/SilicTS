// SilicTS bounded native RegExp string-method conformance. Project license not selected.
import { CURRENT_PACKAGE_MAGIC, CURRENT_PACKAGE_VERSION } from '../compiler/opcodes.mjs';
import test,{before} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';
import {compileSource} from '../compiler/index.mjs';
import {buildAot,findClang} from '../tools/aot.mjs';
import {firmwareFeatures,firmwareComponents} from '../tools/firmware-features.mjs';
import {root,runtime} from './thread-fixtures.mjs';
import {regexpStringCases as sharedCases} from './regexp-string-fixtures.mjs';
import { decodeOutput } from '../tools/protocol.mjs';
// Logging an index alone can hide a wrong numeric tag. Consume each offset
// in arithmetic and compare the exact UTF-16 positions with the Node oracle.
const regexpStringCases = [...sharedCases, {
	name: 'numeric cursor, match offsets, replacement offsets and split limits',
	source: `
		const text = '😀a';
		const re = /a/g;
		console.log(re.lastIndex + 1, text.search(re) + 1, text.search(/b/) + 1);
		const result = re.exec(text);
		if (result) console.log(result.index + 1, re.lastIndex + 1);
		const match = text.match(/a/);
		if (match) console.log((match.index ?? 0) + 1);
		re.lastIndex = 1.75;
		console.log(text.search(re), re.lastIndex + 0.25);
		console.log(text.replace(/a/, (matched, ...parts) => {
			const offset = parts[0];
			return typeof offset === 'number' ? String(offset + 1) : 'invalid';
		}));
		console.log(JSON.stringify('a,b,c'.split(/,/, 2.5)), JSON.stringify('a,b,c'.split(/,/, 4294967297)));
	`,
}];
let clang,missing;try{clang=findClang();}catch(error){missing=error.message;}
// The JS oracle cannot represent these limits as Number without rounding.
// Their exact low 32 bits are 1 and 3 respectively.
const wideLimits = `
	console.log(JSON.stringify('a,b,c,d'.split(/,/, u64('9007199254740993'))));
	console.log(JSON.stringify('a,b,c,d'.split(/,/, i64('-18014398509481981'))));
`;
const wideExpected = ['["a"]', '["a","b","c"]'];
let directory,sequence=0;
before(()=>{mkdirSync(join(root,'out'),{recursive:true});directory=mkdtempSync(join(root,'out','regexp-strings-'));});
function oracle(source){const logs=[];runInNewContext(ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,{console:{log:(...args)=>logs.push(args.map(String).join(' '))}},{timeout:10000});return logs;}
function compile(source){const id=sequence++,input=join(directory,`${id}.uvm`);const binary=compileSource(source,{fileName:join(directory,`${id}.ts`),target:'desktop'});writeFileSync(input,binary);return {input,binary};}
function run(executable,args=[]){const result=spawnSync(executable,args,{cwd:root,windowsHide:true,input:'quit\n',encoding:'latin1',timeout:30000});assert.equal(result.error,undefined,result.error?.message);return {status:result.status,stderr:result.stderr,replies:decodeOutput(result.stdout)};}
function logs(result){assert.equal(result.status,0,result.stderr||JSON.stringify(result.replies));assert.ok(result.replies.every(reply=>!reply.faulted),JSON.stringify(result.replies));return result.replies.flatMap(reply=>reply.logs??[]);}
for(const fixture of regexpStringCases)test(`RegExp string interpreter: ${fixture.name}`,()=>{const app=compile(fixture.source);assert.equal(app.binary.toString('ascii',0,4),CURRENT_PACKAGE_MAGIC);assert.deepEqual(logs(run(runtime,[app.input])),oracle(fixture.source));});
test('RegExp split preserves low bits of signed and unsigned wide limits',()=>{
	assert.deepEqual(logs(run(runtime,[compile(wideLimits).input])),wideExpected);
});
test('RegExp strings reject dynamic patterns and async callbacks',()=>{
	for(const source of [`function scan(pattern:string){return 'abc'.match(pattern);}console.log(scan('b'));`,`function scan(pattern:string){return 'abc'.search(pattern);}console.log(scan('b'));`,`console.log('a'.replace(/a/,async()=> 'b'));`])assert.throws(()=>compile(source),/compile-time|runtime pattern|synchronous|async|Promise/);
});
test('unused RegExp string helpers do not change a package',()=>{
	const baseline=compile('console.log(1);').binary;
	assert.deepEqual(compile("console.log(1);function unused(){return 'a'.replace(/a/g,'b');}").binary,baseline);
	assert.equal(compile("console.log('a'.replace('a','b'));").binary.readUInt16LE(4),CURRENT_PACKAGE_VERSION);
});
test('RegExp string methods select only their required firmware extension',()=>{
	const headless=firmwareFeatures({application:{display:null,touch:null}}),baseline=firmwareComponents(headless);
	assert.deepEqual(baseline.cargoFeatures,[]);
	assert.deepEqual(firmwareComponents(headless,{valueOperations:[193]}).cargoFeatures,['regexp']);
	for(let operation=200;operation<=207;operation++){
		const selected=firmwareComponents(headless,{valueOperations:[operation]});
		assert.deepEqual(selected.cargoFeatures,['regexp-strings']);
		assert.deepEqual(selected.sources,baseline.sources);
		assert.deepEqual(selected.requires,baseline.requires);
		assert.deepEqual(selected.defines,baseline.defines);
	}
});
test('RegExp work is bounded across matches and output expansion',()=>{
	for(const source of [`console.log('a'.repeat(5000).match(/a.*z|a/g));`,`console.log('a'.repeat(5000).replace(/a/g,"$\u0060"));`]){const result=run(runtime,[compile(source).input]);assert.notEqual(result.status,0);assert.match(result.stderr+JSON.stringify(result.replies),/work limit|65536 bytes|4 MiB/);}
});
test('RegExp strings reject materializing split surrogate boundaries',()=>{
	for(const source of [`console.log('😀'.match(/./g));`,`console.log('😀'.split(/(?:)/));`,`console.log('😀'.replace(/./,'x'));`]){const result=run(runtime,[compile(source).input]);assert.notEqual(result.status,0);assert.match(result.stderr+JSON.stringify(result.replies),/surrogate|UTF-16/);}
});
test('RegExp string deterministic corpus agrees with Node',()=>{
	const patterns=['a','a?','a*','a*?','a|ab','ab|a','(a)(b)?','(a)|(b)','(?:)','^','$','^a','a$','[ab]+','[^a]+','(ab|a)+','(a?){2}','a{0,3}?','(a)(b)(c)?','é','\\b'];
	const inputs=['','a','b','aaab','ababa',' abc ','a\nb','Éé'];let id=0;
	const source=patterns.flatMap(pattern=>['g','gi','gy','gm'].map(flags=>`function corpus${id}(){const re=new RegExp(${JSON.stringify(pattern)},${JSON.stringify(flags)});let hash=0;for(const input of ${JSON.stringify(inputs)}){const text=JSON.stringify(input.match(re))+':'+input.search(re)+':'+JSON.stringify(input.split(re,5))+':'+input.replace(re,'[$1:$2:$&]')+':'+re.lastIndex;for(const ch of text){hash=(hash*31+ch.charCodeAt(0))|0;}}console.log(hash);}corpus${id++}();`)).join('\n');
	assert.deepEqual(logs(run(runtime,[compile(source).input])),oracle(source));
});
test('RegExp strings LLVM agrees with Node',{
	skip:missing&&process.env.UVM_REQUIRE_LLVM!=='1'?missing:false,timeout:300000,
},async()=>{
	assert.ok(clang,missing);
	const source=regexpStringCases.map((fixture,index)=>`function example${index}(){${fixture.source}}example${index}();`).join('\n');
	const app=compile(source+'\n'+wideLimits),expected=[...oracle(source),...wideExpected];
	for(const opt of ['0','2']){const output=join(directory,`regexp-strings-O${opt}${process.platform==='win32'?'.exe':''}`);
		await buildAot({input:app.input,output,clang,opt},{quiet:true,build:!process.env.UVM_TEST_AOT_NO_BUILD});assert.deepEqual(logs(run(output)),expected);}

});
