// SilicTS v34 on-device native conformance. Project license not selected.
let passed=0;
function check(value:boolean,label:string){if(!value)throw new Error(label);passed++;}
interface Item{small:u8;wide:u64;gain:f32;active:boolean;}
function records(){
 const a:Item={small:u8(255),wide:u64('9007199254740993'),gain:f32(1.5),active:true};
 const b=a;a.small=a.small+u8(1);a.gain=a.gain*f32(2);
 check(b.small===u8(0),'record identity/wrapping');check(b.wide===u64('9007199254740993'),'record exact word');
 check(b.gain===f32(3),'record f32');
 const dynamic:any=a;dynamic.extra='ok';check(dynamic.extra==='ok'&&b.gain===f32(3),'record shape fallback');
 dynamic.small='changed';check(dynamic.small==='changed'&&b.wide===u64('9007199254740993'),'record kind fallback');
}
function packed(){
 const a=new PackedArray<u32>([1,2,3,4]);const doubled=a.map(x=>x*u32(2));
 check(doubled.join(',')==='2,4,6,8','packed map');
 check(doubled.filter(x=>x>u32(3)).join(',')==='4,6,8','packed filter');
 check(doubled.filter(x=>true).byteLength===16,'packed full filter');
 check(a.reduce((x,y)=>x+y)===u32(10),'packed reduce');
}
function packedWords(){
 const words=new PackedArray<u64>([u64('9007199254740993'),u64(2)]);
 check(words.map(x=>x+u64(1))[0]===u64('9007199254740994'),'packed word map');
}
function packedMutation(){
 const typed=new Uint8Array([1,2,3]);const changed=typed.map((x,i)=>{if(i===0)typed[1]=9;return x+256;});
 check(changed.join(',')==='1,9,3','typed mutation/wrap');
}
function packedEmpty(){
 let caught=false;try{new Float64Array(0).reduce((x,y)=>x+y);}catch(e){caught=true;}
 check(caught,'empty reduce throws');
}
function generators(){
 let closed=0;
 function* sequence(){try{yield 1;yield* [2,3];return 4;}finally{closed++;}}
 const it=sequence();check(it.next().value===1,'generator next');check(it.next().value===2,'yield delegate');
 check(it.return(9).value===9&&closed===1,'generator return cleanup');
 let sum=0;for(const x of sequence())sum+=x;check(sum===6&&closed===2,'generator for-of');
 function* finalYield():Generator<number,number,unknown>{try{yield 1;}finally{yield 7;}return 0;}
 const other=finalYield();other.next();check(other.return(9).value===7,'finally suspend');
 const final=other.next();check(final.done===true&&final.value===9,'finally return');
}
function custom(){
 let closed=0;let n=0;
 const iterable={ [Symbol.iterator](){return {next(){return {value:++n,done:n>3};},return(){closed++;return {value:0,done:true};}};}};
 let sum=0;for(const x of iterable){sum+=x;if(x===2)break;}
 check(sum===3&&closed===1,'custom iterator close');
 const symbolObject={ [Symbol.iterator]:12, name:'kept'};const copy={...symbolObject};
 check(copy[Symbol.iterator]===12&&copy.name==='kept','symbol copy');
}
async function asynchronous(){
 let n=0;let closed=0;
 const source={ [Symbol.asyncIterator](){return {async next(){await Promise.resolve(0);n++;return {value:n,done:n>3};},async return(){closed++;return {value:0,done:true};}};}};
 let sum=0;for await(const x of source){sum+=x;if(x===2)break;}
 check(sum===3&&closed===1,'async iterator close');
}
function regularExpressions(){
 check('ab12cd34'.match(/\d+/g)!.join(',')==='12,34','regex match');
 const pattern=/b/g;pattern.lastIndex=3;check('abc'.search(pattern)===1&&pattern.lastIndex===3,'regex search restore');
 check('a12b34'.replace(/(\d+)/g,'[$1]')==='a[12]b[34]','regex replacement');
 check('a12b34'.replace(/\d+/g,(match)=>'<'+match+'>')==='a<12>b<34>','regex callback');
 check('a1b2'.split(/(\d)/).join('|')==='a|1|b|2|','regex split capture');
}
records();packed();packedWords();packedMutation();packedEmpty();generators();custom();await asynchronous();regularExpressions();
console.log('V34 MCU PASS',passed);
