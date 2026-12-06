// SilicTS static RegExp parser and wire-format checks. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import {compileRegExp,encodeRegExpProgram} from '../compiler/regexp.mjs';

// Independent bounded depth-first oracle for the build-produced instructions.
// Production matching is Rust ordered Thompson, so this catches compiler branch
// priority/capture-reset mistakes without copying the production algorithm.
function execute(program,input,start=0,sticky=false){
	const units=Array.from({length:input.length},(_,i)=>input.charCodeAt(i));
	let work=0;
	const word=unit=>unit!==undefined&&((unit>=48&&unit<=57)||(unit>=65&&unit<=90)||(unit>=97&&unit<=122)||unit===95);
	const line=unit=>[10,13,0x2028,0x2029].includes(unit);
	for(let first=start;first<=units.length;first++){
		const stack=[{pc:program.start,index:first,captures:Array((program.captures+1)*2).fill(undefined)}];
		while(stack.length){
			let {pc,index,captures}=stack.pop();
			while(true){
				assert.ok(++work<100000,'test oracle bounded work');
				const [op,a,b,c]=program.instructions[pc];
				if(op===0)return {index:first,end:index,values:[input.slice(first,index),...Array.from({length:program.captures},(_,group)=>captures[(group+1)*2]===undefined||captures[(group+1)*2+1]===undefined?undefined:input.slice(captures[(group+1)*2],captures[(group+1)*2+1]))]};
				if(op===1){if(index>=units.length||!program.classes[a].some(([low,high])=>units[index]>=low&&units[index]<=high))break;index++;pc=b;}
				else if(op===2){stack.push({pc:b,index,captures:[...captures]});pc=a;}
				else if(op===3){captures[a]=index;pc=b;}
				else if(op===4){for(let group=a;group<a+b;group++){captures[group*2]=undefined;captures[group*2+1]=undefined;}pc=c;}
				else if(op===5){if(index!==0&&!(program.flags&4&&line(units[index-1])))break;pc=a;}
				else if(op===6){if(index!==units.length&&!(program.flags&4&&line(units[index])))break;pc=a;}
				else if(op===7||op===8){if((word(units[index-1])!==word(units[index]))!==(op===7))break;pc=a;}
				else assert.fail('invalid test instruction');
			}
		}
		if(sticky)break;
	}
	return null;
}
const cases=[
	['a|ab','','ab'],['ab|a','','ab'],['a+','','aaaa'],['a+?','','aaaa'],['a{2,4}','','aaaaa'],['a{2,4}?','','aaaaa'],
	['(z)((a+)?(b+)?(c))*','','zaacbbbcac'],['(aa|aabaac|ba|b|c)*','','aabaac'],['(a)?','',''],['(a?){2}','',''],
	['[a-z]+','i','ABC'],['k','i','K'],['s','i','ſ'],['é','i','É'],['\\s','','\uFEFF'],['\\d+','','١٢'],
	['[^]','','\n'],['[]','','a'],['ab','','😀ab'],['^.$','','😀'],['..','','😀'],['\\ud83d','','😀'],
	['^abc$','','abc\n'],['^abc$','m','x\rabc\ny'],['a.b','s','a\nb'],['a.b','','a\u2028b'],
	['\\bcat\\b','','a cat!'],['\\Bcat','','scat'],['(?:ab|cd)*e','','xxabcdabe'],['(a|b){0,3}?b','','aabb'],
];
for(const [source,flags,input]of cases)test(`RegExp build program agrees with JS /${source}/${flags}`,()=>{
	const program=compileRegExp(source,flags),actual=execute(program,input),expected=new RegExp(source,flags).exec(input);
	assert.deepEqual(actual,expected?{index:expected.index,end:expected.index+expected[0].length,values:[...expected]}:null);
	const bytes=encodeRegExpProgram(program);assert.equal(bytes.toString('ascii',0,4),'RXP1');assert.ok(bytes.length<32768);
});
test('advanced syntax, dynamic strings and excessive patterns fail explicitly',()=>{
	for(const [source,flags]of [['(a)\\1',''],['(?=a)a',''],['(?<a>a)',''],['a','u'],['a','v'],['a','d'],['(a?)*',''],['a{300}',''],['\\p{L}',''],['\\01','']])assert.throws(()=>compileRegExp(source,flags),/unsupported|not implemented|limit|supported|exceeds/);
	assert.throws(()=>compileRegExp(1),/compile-time strings/);
	assert.throws(()=>compileRegExp('a','gg'),SyntaxError);
	assert.throws(()=>compileRegExp('a'.repeat(4097)),/exceeds/);
});
