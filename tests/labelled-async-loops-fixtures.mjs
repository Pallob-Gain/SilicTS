// SilicTS labelled exits and async-from-sync iteration fixtures. Project license not selected.
export const marker='labelled async loops done';
export const cases=[
	{name:'labelled blocks, chained loop labels, switch and all loop forms',version:34,source:`
let result='';
stop:{result+='a';for(let i=0;i<3;i++){if(i===1)break stop;result+='b';}result+='bad';}
console.log('block',result);
const captures:Array<()=>number>=[];
outer:again:for(let i=0;i<4;i++){
	for(let j=0;j<3;j++){captures.push(()=>i);if(j===0)continue outer;}
}
console.log('captures',captures[0](),captures[1](),captures[2](),captures[3]());
let count=0;
scan:for(const key in {first:1,second:2}){for(const value of [1,2]){count++;switch(value){case 1:continue scan;default:break;}}}
console.log('in',count);
let i=0;repeat:while(i<3){i++;switch(i){case 1:continue repeat;case 2:break;default:break repeat;}console.log('while',i);}
let j=0;more:do{j++;if(j<2)continue more;break more;}while(true);console.log('do',j);
exit:switch(1){case 1:result+='c';break exit;default:result+='bad';}console.log(result);
empty:;empty:console.log('reuse');
`},
	{name:'labelled exits preserve nested finalizers and replacement completions',source:`
function exits(){
	outer:for(let i=0;i<3;i++){
		try{inner:for(let j=0;j<2;j++){try{if(i===0)continue outer;if(i===1)break inner;break outer;}finally{console.log('inner',i,j);}}}
		finally{console.log('outer',i);}
		console.log('after-inner',i);
	}
	block:{try{try{break block;}finally{console.log('a');}}finally{console.log('b');}}
	let index=0;
	override:while(index<3){try{index++;break override;}finally{if(index<2)continue override;console.log('replaced',index);}}
	try{kept:for(let value=0;value<2;value++){if(value===0)continue kept;break kept;}console.log('inside');}finally{console.log('one finalizer');}
}
exits();
`},
	{name:'for await supports builtin values, promise unwrapping and lexical captures',source:`
async function arrays(){
	const captures:Array<()=>number>=[];
	for await(const value of [Promise.resolve(2),Promise.resolve(3)]){captures.push(()=>value);await 0;console.log('value',value);}
	console.log('captured',captures[0](),captures[1]());
	const valuesWithUndefined=[1,undefined,3];for await(const value of valuesWithUndefined)console.log('element',value);
	let evaluations=0;const values=[1,2];function source(){evaluations++;return values;}
	for await(const value of source()){console.log('live',value);if(value===1)values.push(3);}
	console.log('evaluations',evaluations);
}
async function builtins(){
	for await(const value of 'A😀')console.log('string',value);
	for await(const value of new Uint8Array([7,8]))console.log('bytes',value);
}
async function collections(){
	for await(const value of new Set([Promise.resolve(5),Promise.resolve(6)]))console.log('set',value);
	for await(const [key,value] of new Map([['x',9],['y',10]]))console.log('map',key,value);
	let item=0;for await(item of [11,12])console.log('assigned',item);
}
await arrays();await builtins();await collections();
`},
	{name:'for await abrupt exits and pending finalizers retain iterator state',source:`
async function consume(){
	const iterator=[Promise.resolve(1),Promise.resolve(2),Promise.resolve(3)].values();
	outer:for await(const value of iterator){try{console.log('iter',value);if(value===1)continue outer;break outer;}finally{await 0;console.log('finally',value);}}
	console.log('remaining',await iterator.next().value);
	const bad=[Promise.reject(new Error('rejected')),Promise.resolve(7)].values();
	try{for await(const value of bad){console.log('unexpected',value);}}catch(error){console.log('caught',error.message);}finally{console.log('after rejection');}
	console.log('after-rejected',await bad.next().value);
}
async function bodyThrow(){
	try{for await(const value of [1]){try{throw new Error(String(value));}finally{await 0;console.log('body cleanup');}}}catch(error){console.log('body throw',error.message);}
}
async function nested(){
	outer:for await(const value of [1,2]){for await(const inner of [3,4]){try{console.log('nested',value,inner);continue outer;}finally{await 0;console.log('nested cleanup');}}}
}
async function returning(){for await(const value of [Promise.resolve(8)]){try{return value;}finally{await 0;console.log('return cleanup');}}return 0;}
await consume();await bodyThrow();await nested();console.log('returned',await returning());
`},
	{name:'async-from-sync next, exhaustion and close preserve microtask ordering',source:`
async function ticks(){for(let i=0;i<14;i++){await 0;console.log('tick',i);}}
async function normal(){console.log('start');for await(const value of [Promise.resolve(1)])console.log('item',value);console.log('exhausted');}
async function broken(){console.log('start-break');for await(const value of [1]){console.log('breaking',value);break;}console.log('closed');}
async function thrown(){try{for await(const value of [1])throw new Error(String(value));}catch(error){console.log('closed-throw',error.message);}}
async function rejected(){try{for await(const value of [Promise.reject(new Error('no'))])console.log('never',value);}catch(error){console.log('rejected',error.message);}}
async function empty(){for await(const value of [])console.log('never',value);console.log('empty');}
let pending=ticks();await normal();await pending;
pending=ticks();await broken();await pending;
pending=ticks();await thrown();await pending;
pending=ticks();await empty();await pending;
pending=ticks();await rejected();await pending;
`},
];
