// SilicTS loose-equality conformance fixtures. No project license selected.
// Every helper's operand union describes only that fixture's concrete inputs.
const equalityHelpers = operand => 'function equal(a:'+operand+',b:'+operand+'):boolean{return a==b;}function different(a:'+operand+',b:'+operand+'):boolean{return a!=b;}\n';
export const looseEqualityCases = [
 {
  name: 'scalar cross-product, symmetry and inequality',
  operand: 'Scalar',
  source: `type Scalar=undefined|null|boolean|f64|string;
   const values:Scalar[]=[undefined,null,false,true,-0.0,0,1,-1,2,0.0/0.0,1.0/0.0,-1.0/0.0,'','0','1','2','false','null','undefined','  ','0x10',16];
   let equalBits='',unequalBits='';
   for(let i=0;i<values.length;i++)for(let j=0;j<values.length;j++){
    equalBits+=equal(values[i],values[j])?'1':'0';unequalBits+=different(values[i],values[j])?'1':'0';
   }
   console.log(equalBits);console.log(unequalBits);`,
 },
 {
  name: 'numeric strings use ECMAScript whitespace and grammar',
  operand: 'string | f64',
  source: `const texts=['\\uFEFF','\\u0085','\\u00A0','\\u2028','\\u2029','\\u2003','\\u001C','+0','-0','0x10','0X10','0b10','0o10','+0x10','-0x10','0x','0b2','1e2','.5','1.','1_0','Infinity','+Infinity','-Infinity','inf','NaN','1e',' 1 2 '];
   const numbers:f64[]=[0,2,8,16,100,0.5,1,1.0/0.0,-1.0/0.0];let output='';
   for(let i=0;i<texts.length;i++)for(let j=0;j<numbers.length;j++)output+=equal(texts[i],numbers[j])?'1':'0';
   console.log(output);`,
 },
 {
  name: 'operands run once before coercion and hooks retain their receiver',
  operand: 'Box | Other | int | null | undefined',
  source: `interface Box {amount:int;readonly valueOf:(this:Box)=>int;toString():string;}
   interface Other {kind:string;}
   let trace='';const box:Box={amount:7,get valueOf(){trace+='G';return function(this:Box){trace+=this===box?'V':'!';return this.amount;};},toString(){trace+='S';return 'bad';}};
   function left(){trace+='L';return box;}function right(){trace+='R';return 7;}
   console.log(equal(left(),right()),trace);trace='';console.log(equal(right(),left()),trace);
   trace='';const other:Other={kind:'other'};console.log(equal(box,box),different(box,other),equal(box,null),equal(undefined,box),trace);`,
 },
 {
  name: 'object coercion falls through in order and observes mutation',
  operand: 'typeof box | typeof skip | typeof plain | Base | int | string',
  source: `let trace='';const box={valueOf(){trace+='V';this.toString=function(){trace+='N';return '8';};return {kind:'nonprimitive'};},toString:function(){trace+='S';return '9';}};
   const skip={valueOf:4,get toString(){trace+='G';return function(){trace+='S';return '5';};}};
   const plain={kind:'plain'};
   class Base {amount=12;valueOf(){return this.amount;}}class Derived extends Base {}
   console.log(equal(box,8),trace);trace='';console.log(equal(skip,5),trace);console.log(equal(plain,'[object Object]'));
   const inherited=new Derived();console.log(equal(inherited,12));`,
 },
 {
  name: 'null prototypes and nonprimitive hook returns throw catchable TypeError',
  operand: 'Bare | typeof blocked | typeof failed | int | string',
  source: `type Hook=(()=>int)|(()=>string);interface Bare {[key:string]:Hook|undefined;}
   const bare:Bare=Object.create(null);function set(key:string,value:Hook){bare[key]=value;}function remove(key:string){delete bare[key];}
   const blocked={valueOf:undefined,toString:undefined};
   const failed={valueOf(){return {kind:'nonprimitive'};},toString():int[]{return [];}};
   try{console.log(equal(bare,1));}catch(error){console.log(error.name);}finally{console.log('bare finally');}
   set('valueOf',()=>4);console.log(equal(bare,4));remove('valueOf');set('toString',()=> '5');console.log(equal(bare,5));
   try{console.log(equal(blocked,'[object Object]'));}catch(error){console.log(error.name);}
   try{console.log(equal(failed,2));}catch(error){console.log(error.name);}
   const changed:Bare=Object.create(null);try{console.log(equal(changed,0));}catch(error){console.log(error.name);}`,
 },
 {
  name: 'user-thrown getters and methods preserve catch and finally ordering',
  operand: 'typeof getter | typeof method | int | null | undefined',
  source: `let trace='';const getter={get valueOf():()=>int{trace+='G';throw new Error('getter');}};
   const method={valueOf():int{trace+='M';throw new Error('method');}};
   try{console.log(equal(getter,1));}catch(error){console.log(error.message,trace);}finally{console.log('getter finally');}
   try{console.log(different(method,0));}catch(error){console.log(error.message,trace);}finally{console.log('method finally');}
   console.log(equal(getter,null),equal(method,undefined),equal(getter,getter));`,
 },
 {
  name: 'arrays use string-hint conversion for nested objects and undefined slots',
  operand: 'ArrayEntry[] | boolean | int | string | null | undefined',
  source: `interface Element {valueOf():int;toString():string;}
   type ArrayEntry=int|string|null|undefined|Element|ArrayEntry[];
   let trace='';const element:Element={valueOf(){trace+='V';return 9;},toString(){trace+='S';return '7';}};
   const values:ArrayEntry[][]=[[],[0],[null],[undefined],[1,2],[[[3]]],[element],[undefined,undefined,'x']];
   const expected:(boolean|int|string)[]=[false,0,'','','1,2',3,7,',,x'];let output='';
   for(let i=0;i<values.length;i++)output+=equal(values[i],expected[i])?'1':'0';console.log(output,trace);
   function identities(){const first:ArrayEntry[]=[];const second:ArrayEntry[]=[];console.log(equal(first,first),equal(first,second),equal(first,null));}
   function cycles(){const cycle:ArrayEntry[]=[];cycle.push(cycle);console.log(equal(cycle,''));const repeated:ArrayEntry[]=[1];const pair:ArrayEntry[]=[repeated,repeated];console.log(equal(pair,'1,1'));}
   identities();cycles();`,
 },
 {
  name: 'array coercion captures length but reads later elements after earlier hooks',
  operand: 'Item[] | string',
  source: `type Item=string|{toString():string};
   function shrink(){const list:Item[]=[];const first={toString(){list.pop();return 'first';}};list.push(first,'last');console.log(equal(list,'first,'),list.length);}
   function grow(){const list:Item[]=[];const first={toString(){list.push('new');return 'first';}};list.push(first);console.log(equal(list,'first'),list.length);}
   function replace(){const list:Item[]=['first','old'];const first={toString(){list[1]='new';return 'first';}};list[0]=first;console.log(equal(list,'first,new'));}
   shrink();grow();replace();`,
 },
 {
  name: 'supported built-in objects preserve identity and default primitive conversions',
  operand: 'Map<string,int> | Set<int> | Error | ArrayBuffer | DataView | Uint8Array | Date | string | int | null',
  source: `function tags(){const map=new Map<string,int>();const set=new Set<int>();const error=new Error('message');console.log(equal(map,'[object Map]'),equal(set,'[object Set]'),equal(error,'Error: message'),equal(map,map),equal(map,set));}
   function binary(){const buffer=new ArrayBuffer(2);const view=new DataView(buffer);const array=new Uint8Array([1,2]);console.log(equal(buffer,'[object ArrayBuffer]'),equal(view,'[object DataView]'),equal(array,'1,2'),equal(array,array));}
   function dates(){const date=new Date(0);const invalid=new Date(0.0/0.0);console.log(equal(date,date),equal(date,0),equal(invalid,'Invalid Date'),equal(date,null));}
   tags();binary();dates();`,
 },
 {
  name: 'class coercion follows overridden and inherited public methods',
  operand: 'Base | int',
  source: `class Base {amount=6;valueOf(){return this.amount;}}
   class Derived extends Base {override valueOf(){return this.amount+1;}}
   const base=new Base();const derived=new Derived();console.log(equal(base,6),equal(derived,7),equal(base,derived),equal(derived,derived));
   derived.amount=8;console.log(equal(derived,9));`,
 },
].map(({operand,...fixture})=>({...fixture,source:equalityHelpers(operand)+fixture.source}));

export const nativeEqualityCase = {
 name: 'fixed-width numeric equality preserves exact integer operands',
 // Coercing operands keep exactly one numeric width in each union.
 // Use explicit f64 to compare wide integers against the rounded binary64 value.
 source: equalityHelpers('u64 | string | WideBox')+`interface WideBox {valueOf():u64;}
  function byte(a:u8|boolean,b:boolean){return a==b;}
  function signedByte(a:i8|boolean,b:boolean){return a==b;}
  function hex(a:u16|string,b:string){return a==b;}
  function decimal(a:i32|string,b:string){return a==b;}
  function fraction(a:f32|string,b:string){return a==b;}
  const wide=u64('9007199254740993'),rounded=u64('9007199254740992');
  console.log(equal(wide,wide),equal(wide,rounded),wide==f64(9007199254740992),equal(wide,'9007199254740993'),different(wide,rounded));
  console.log(equal(rounded,'9007199254740993'),i64('-9007199254740993')==f64(-9007199254740992));
  console.log(byte(u8(1),true),signedByte(i8(0),false),hex(u16(16),'0x10'),decimal(i32(-2),'-2'));
  console.log(fraction(f32(0.5),'0.5'),f64(0.5)==f32(0.5),f32(0.0/0.0)==f32(0.0/0.0),f32(-0.0)==f64(0));
  const value:WideBox={valueOf(){return wide;}};console.log(equal(value,wide),equal(value,rounded));`,
 logs: ['true false false false true','true false','true true true true','true true false true','true false'],
};
