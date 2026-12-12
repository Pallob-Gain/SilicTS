// SilicTS iterator protocol and synchronous generator conformance fixtures.
export const cases=[
{name:'delegation preserves result identity and getter order with binding cleanup',source:`
let events='';let returned: { readonly done: boolean; readonly value: number } | undefined;const source={ [Symbol.iterator](){return {next(){const result={get done():false{events+='d';return false;},get value(){events+='v';return 3;}};returned=result;return result;},return():IteratorReturnResult<undefined>{events+='r';return {done:true,value:undefined};}};}};
function* delegated():Generator<number,void,undefined>{yield* source;}const iterator=delegated();const first=iterator.next();console.log(first===returned,first.done,first.value,events);console.log(JSON.stringify(iterator.return(undefined)),events);
function fail():never{throw new Error('initializer');}function destructure(){try{const closing:Iterable<undefined>={[Symbol.iterator](){return {next(){return {done:false,value:undefined};},return(){events+='c';return {done:true,value:undefined};}};}};const [value=fail()]=closing;}catch(error){console.log(error.message,events);}}destructure();
`},

{name:'generator class receiver and receiver-preserving builtin Symbol calls',source:`
class Counter { value=4; *values():Generator<number,void,undefined>{yield this.value;this.value++;yield this.value;} }
const counter=new Counter();const iterator=counter.values();console.log(iterator.next().value,iterator.next().value,counter.value);
const map=new Map([[1,2]]);const factory=()=>map[Symbol.iterator]();const entries=factory();console.log(JSON.stringify(entries.next()));
// Builtin methods are sealed. Replace a writable callback, preserving the array receiver.
const array=[7,8];
const iterable={ [Symbol.iterator]:()=>array[Symbol.iterator]() };
console.log(iterable[Symbol.iterator]().next().value);
iterable[Symbol.iterator]=function(){return [9].values();};
for(const value of iterable)console.log(value);
`},
{name:'async iterator abrupt completion and sync rejected value cleanup',source:`
let events='';const source={ [Symbol.asyncIterator](){return {async next(){return {value:1,done:false};},async return():Promise<IteratorResult<number>>{events+='r';throw new Error('cleanup');}};}};
async function first(){try{for await(const value of source){throw new Error('original');}}catch(error){console.log(error.message,events);}}await first();
async function second(){try{for await(const value of source){break;}}catch(error){console.log(error.message,events);}}await second();
function* rejected():Generator<Promise<never>,void,undefined>{try{yield Promise.reject(new Error('rejected'));}finally{events+='f';}}
async function third(){try{for await(const value of rejected()){console.log('unexpected');}}catch(error){console.log(error.message,events);}}await third();
`},

{name:'iterable spread constructors and binding cleanup',source:`
let events='';function* sequence():Generator<number,void,undefined>{try{yield 1;yield 2;yield 3;}finally{events+='f';}}
function spread(){console.log([...sequence()].join(','),events);}spread();
function set(){const value=new Set(sequence());console.log(value.size,value.has(2),events);}set();
function destructure(){const [a=0,b=0]=sequence();console.log(a,b,events);}destructure();
function rest(){const [a,...tail]=sequence();console.log(a,tail.join(','),events);}rest();
function assign(){let a=0,b=0;[a=0,b=0]=sequence();console.log(a,b,events);}assign();
function empty(){const []=sequence();console.log(events);}empty();
`},
{name:'symbols are primitives and rest preserves symbol identity',source:`
const key=Symbol.iterator;console.log(typeof key,Boolean(key),String(key),JSON.stringify([key]),JSON.stringify({key}),JSON.stringify(key));console.log(key==Symbol.iterator,key==(Symbol.asyncIterator as symbol));
const source={1:10,visible:2,[Symbol.iterator](){return [4][Symbol.iterator]();}};const numeric=1;const {[numeric]:skip,...rest}=source;console.log(Object.keys(rest).join(','));for(const value of rest)console.log(value);
function withoutSymbol(){const {[Symbol.iterator]:omitted,...plain}=source;const hasSymbol=Symbol.iterator in plain;console.log(Object.keys(plain).join(','),hasSymbol);}withoutSymbol();
`},

{name:'generator suspension sends, return and finally',source:`
let events='';function initial(){events+='p';return 3;}
function* values(x=initial()):Generator<number,number,number>{events+='b';try{const y=yield x;events+='r';if(y===undefined)throw new Error('missing send');yield y+1;return 9;}finally{events+='f';}}
const iterator=values();console.log(events);console.log(JSON.stringify(iterator.next(99)),events);console.log(JSON.stringify(iterator.next(5)),events);console.log(JSON.stringify(iterator.return(42)),events);console.log(JSON.stringify(iterator.next(0)));
const untouched=values();console.log(JSON.stringify(untouched.return(8)),events);
`},
{name:'generator throw injection and yielding finally',source:`
function* values():Generator<number|string,number,undefined>{try{try{yield 1;}catch(error){yield 'caught:'+String(error);}}finally{yield 4;}return 5;}
const iterator=values();console.log(JSON.stringify(iterator.next()));console.log(JSON.stringify(iterator.throw(new Error('bad'))));console.log(JSON.stringify(iterator.return(9)));console.log(JSON.stringify(iterator.next()));console.log(JSON.stringify(iterator.next()));
`},
{name:'custom sync protocol getters receiver and close',source:`
let events='';const source={count:0,[Symbol.iterator](){events+='i';const owner=this;return {get next(){events+='n';return function(){owner.count++;return {value:owner.count,done:owner.count>3};};},return(){events+='r';return {done:true,value:undefined};}};}};
for(const value of source){console.log(value);if(value===2)break;}console.log(events,source.count);
try{for(const value of ({[Symbol.iterator](){return {next(){return {done:false,value:1};},return():IteratorResult<number>{throw new Error('close');}};}})){throw new Error('body');}}catch(error){console.log(error.message);}
`},
{name:'generator delegation next return throw and method syntax',source:`
const source={*items():Generator<number,number,undefined>{yield 2;return 3;}};
function* outer():Generator<number,number,undefined>{const result=yield* source.items();yield result;return 4;}const first=outer();console.log(JSON.stringify(first.next()),JSON.stringify(first.next()),JSON.stringify(first.next()));
function* caught():Generator<number,void,undefined>{try{yield* [7,8];}catch(error){if(error instanceof Error)console.log(error.name);else throw error;yield 9;}}const second=caught();console.log(JSON.stringify(second.next()),JSON.stringify(second.throw(new Error('bad'))));
function* child():Generator<number,number|undefined,undefined>{try{yield 1;}finally{yield 2;}return undefined;}function* delegated():Generator<number,number|undefined,undefined>{return yield* child();}const third=delegated();console.log(JSON.stringify(third.next()),JSON.stringify(third.return(10)),JSON.stringify(third.next()));
`},
{name:'async protocol versus async from sync values and close',source:`
let events='';let count=0;const promised=Promise.resolve(7);function samePromise(value:Promise<number>|number|undefined){return value===promised;}
const asynchronous={ [Symbol.asyncIterator](){events+='a';return {async next(){return {done:count++>0,value:promised};},async return(){events+='r';return {done:true,value:undefined};}};},[Symbol.iterator](){throw new Error('wrong');}};
async function first(){for await(const value of asynchronous){console.log(samePromise(value));break;}console.log(events);}await first();
const synchronous={*[Symbol.iterator]():Generator<Promise<number>,void,undefined>{try{yield Promise.resolve(8);}finally{events+='f';}}};
async function second(){for await(const value of synchronous){console.log(value);break;}console.log(events);}await second();
`},
{name:'symbol descriptors spread and isolated string enumeration',source:`
const key=Symbol.iterator;const source={value:1,[Symbol.iterator](){return [2,3][Symbol.iterator]();}};const copy={...source};console.log(typeof key,Object.keys(copy).join(','),JSON.stringify(copy));for(const value of copy)console.log(value);
`},
{name:'generator expression reentry and iterator close',source:`
let iterator:Generator<number,undefined,undefined>|undefined;const make=function*():Generator<number,undefined,undefined>{const current=iterator;if(current===undefined)throw new Error('missing');try{current.next();}catch(error){if(error instanceof Error)console.log(error.name);else throw error;}yield 1;return undefined;};iterator=make();console.log(JSON.stringify(iterator.next()));
let events='';function* values():Generator<number,void,undefined>{try{yield 1;yield 2;}finally{events+='f';}}for(const value of values()){break;}console.log(events);
`},
{name:'labelled nested protocol loops close and fresh bindings',source:`
let events='';function* values(name:string):Generator<number,void,undefined>{try{yield 1;yield 2;}finally{events+=name;}}const callbacks:(()=>number)[]=[];
outer:for(const a of values('a')){for(const b of values('b')){callbacks.push(()=>a*10+b);continue outer;}}console.log(events,callbacks.map(callback=>callback()).join(','));
`}
];

// Reachability must retain every callable path that can customize iteration.
cases.push({
  "name": "reachable declarations retain protocols through defaults callbacks namespaces and recursive generators",
  "source": "\nconst values={ [Symbol.iterator]:()=>[1,2].values() };function install(){values[Symbol.iterator]=()=>[9].values();}\nfunction initialize(){install();return 0;}function throughDefault(value=initialize()){return value;}throughDefault();for(const item of values)console.log('overridden',item);\nfunction show(label:string,values:Iterable<number>){for(const item of values)console.log(label,item);}\nfunction* readings(value=3):Generator<number,void,undefined>{yield value;}\nconst handlers={readings};show('namespace',handlers.readings(4));\nfunction callback(){return readings(5);}function invoke(fn:()=>Generator<number,void,undefined>){return fn();}show('callback',invoke(callback));\nfunction* recursive(value:number):Generator<number,void,undefined>{yield value;if(value>0)yield* recursive(value-1);}show('recursive',recursive(2));\nfunction outer(){function* nested():Generator<number,void,undefined>{yield 6;}return nested();}show('nested',outer());\n"
});
