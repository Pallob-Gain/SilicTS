// SilicTS source-library conformance cases. Project license not selected.
export const libraryCases = [
	{
		name: 'call and apply use each declared or defaulted numeric parameter width',
		source: `function total(this:{base:int},first=3,...rest:int[]):int{
				let n=this.base+first;for(const value of rest)n+=value;return n;
			}
			function widths(a:u8,b:i16){return a+b;}
			const context={base:10};
			console.log(total.call(context,4,1,2),total.apply(context,[5,6,7]));
			console.log(widths.call(null,300,-2),widths.apply(null,[300,-5]));`,
		logs:['17 28','42 39'],
	},
	{
		name: 'objects and arrays retain identity and evaluate assignment receivers once',
		source: `const box={value:2};const alias=box;const list=[box];
			alias.value+=3;list.push({value:9});console.log(box===alias,list[0]===box,list.length,box.value);
			let calls=0;function select(){calls++;return list[0];}
			select().value+=4;console.log(calls,box.value,list.pop()?.value,list.length);
			const values=[1,2,3];const copied=values.slice(1);values[0]=8;copied.push(4);
			console.log(values.join('-'),copied.join('-'),values.includes(2),values.indexOf(3));`,
		logs:['true true 2 5','1 9 9 1','8-2-3 2-3-4 true 2'],
	},
	{
		name:'undefined, defaults, optional access, destructuring and rest parameters',
		source:`function choose(value:int|null|undefined=7){return value??9;}
			function sum(first=1,...rest:int[]){let total=first;for(let i=0;i<rest.length;i++)total+=rest[i];return total;}
			function read(options:{amount?:int}|undefined){return options?.amount??4;}
			console.log(typeof undefined,undefined===null,choose(),choose(null),choose(0),read(undefined),read({amount:0}));
			const {left,right:renamed=3}={left:2,right:undefined};const [first,...tail]=[4,5,6];
			console.log(left,renamed,first,tail.join(','),sum(),sum(2,3,4));
			let value:int|undefined=undefined;value??=8;let zero=0;let two=2;console.log(value,(zero||5),(two&&3),!zero);`,
		logs:['undefined false 7 9 0 4 0','2 3 4 5,6 1 9','8 5 3 true'],
	},
	{
		name:'binary operations and standard scalar operations follow JavaScript results',
		source:`let bits=0xff;bits&=0x0f;console.log(bits,(-1>>>0),((-2147483648)>>31),(u32(0x80000000)>>31),(1<<33),~0,3**4);
			const text='  AbCd  ';console.log(text.length,text.trim().toLowerCase(),text.slice(2,4),text.indexOf('C'),text.includes('Ab'),text.charCodeAt(2));
			console.log(Math.abs(-3),Math.floor(2.9),Math.ceil(2.1),Math.round(-1.5),Math.trunc(-1.9),Math.min(3,1,2),Math.imul(0xffffffff,5));
			console.log(Number('12'),String(42),Boolean(''),parseInt('ff',16),parseFloat('2.5px'));
			console.log('a,b,c'.split(',').slice(1).join('-'));`,
		logs:['15 4294967295 -1 1 2 -1 81','8 abcd Ab 4 true 65','3 2 3 -1 -1 1 -5','12 42 false 255 2.5','b-c'],
	},
	{
		name:'generic helpers and stateful imported modules initialize once',
		source:`import compute,{next,queue} from './library';import * as library from './library';
			console.log(compute(4),next(),library.next());queue.push(9);console.log(library.queue.length,queue[0]);`,
		files:{'library.ts':`console.log('initialize');let count=0;export const queue:int[]=[];
			export function next(){count++;return count;}
			export default function compute<T>(value:T):T{return value;}`},
		logs:['initialize','4 1 2','1 9'],
	},
	{
		name:'ordinary JavaScript implementation modules use JSDoc types',
		source:`import {mask} from './mask.js';console.log(mask(15,3));`,
		files:{'mask.js':`/** @param {number} value @param {number} mask */
			export function mask(value, mask) { return value & mask; }`},
		logs:['3'],
	},
	{
		name:'generic defaults, overload implementations, default object exports and package source resolution',
		source:`import operations from './default';import {identity} from './overload';import {increment} from 'source-library';
			let current=2;function pick<T>(first:T,second:T=first){return second;}function latest(value=current){return value;}
			current=7;console.log(pick('first'),pick(1,3),latest(),identity(4),identity('text'),operations.double(3),increment(5));`,
		files:{'default.ts':`export default {double:(value:int)=>value*2};`,
			'overload.ts':`export function identity(value:int):int;export function identity(value:string):string;export function identity(value:int|string):int|string{return value;}`,
			'node_modules/source-library/package.json':JSON.stringify({name:'source-library',type:'module',exports:{'.':{import:'./index.js'}}}),
			'node_modules/source-library/index.js':`/** @param {number} value */ export function increment(value){return value+1;}`},
		logs:['first 3 7 4 text 6 6'],
	},
	{
		name:'array callback helpers keep receiver, index, length snapshot and exception behavior',
		source:`const values=[1,2,3];const doubled=values.map((value,index)=>value*2+index);const even=doubled.filter(value=>value%2===0);
			console.log(doubled.join(','),even.join(','),values.reduce((sum,value)=>sum+value,0),values.reduce((sum,value)=>sum+value));
			console.log(values.some(value=>value===2),values.every(value=>value>0),values.find(value=>value>1),values.findIndex(value=>value>9));
			let visited=0;values.forEach(value=>{visited++;if(value===1)values.push(4);});console.log(visited,values.length);
			try{values.map(value=>{if(value===2)throw new Error('stop');return value;});}catch(error){if(error instanceof Error)console.log(error.message);}`,
		logs:['2,5,8 2,8 6 6','true true 2 -1','3 4','stop'],
	},
	{
		name:'optional chains short-circuit the remaining property and call steps',
		source:`function pick(present:boolean):{nested:{value:int;run:(n:int)=>int}}|undefined{return present?{nested:{value:8,run:(n:int)=>n+2}}:undefined;}
			let effects=0;function side(){effects++;return 3;}
			console.log(pick(false)?.nested.value,pick(false)?.nested.run(side()),effects);
			console.log(pick(true)?.nested.run(side()),effects);
			function text(present:boolean):string|undefined{return present?' A ':undefined;}
			console.log(text(true)?.trim().toLowerCase(),text(false)?.trim().toLowerCase());`,
		logs:['undefined undefined 0','5 1','a undefined'],
	},
	{
		name:'object copying reads accessors explicitly and dense arrays retain undefined entries',
		source:`let effects=0;const source={get value():int{effects++;return 4;}};const target={set value(value:int){effects+=value;}};
			console.log(Object.assign(target,{value:source.value})===target,effects);
			const data={value:source.value};const copy={...data};data.value=11;console.log(copy.value,effects,Object.keys(copy).join(','));
			const list:(int|undefined)[]=[undefined,2,undefined];let visited=0;const mapped=list.map(value=>{visited++;return value;});
			console.log(list.length,Object.keys(list).join(','),3 in list,0 in list,visited,Object.keys(mapped).join(','));
			console.log(Array.isArray(copy),Array.isArray(list),Object.hasOwn(list,'3'),Object.hasOwn(list,'0'));
			const filled=[...list];console.log(Object.keys(filled).join(','),filled[0]===undefined);`,
		logs:['true 5','4 6 value','3 0,1,2 false true 3 0,1,2','false true false true','0,1,2 true'],
	},
	{
		name:'computed method calls preserve receivers and left-to-right single evaluation',
		source:`let trace='';class Counter{value=1;add(delta:int){this.value+=delta;return this.value;}}
			const item=new Counter();function receiver(){trace+='r';return item;}function key():'add'{trace+='k';return 'add';}function argument(){trace+='a';return 3;}
			console.log(receiver()[key()](argument()),trace,item.value);
			const context={value:5,add:function(this:{value:int},delta:int){this.value+=delta;return this.value;}};
			console.log(context['add'](2),context.value);`,
		logs:['4 rka 4','7 7'],
	},
	{
		name:'class methods capture module cells through directly called imported helpers',
		files:{
			'helper.ts':`class Item { value=4; } let calls=0;
				export function make(){return new Item();}
				export function read(item:Item){calls++;return item.value+calls;}`,
			'consumer.ts':`import {make,read} from './helper';
				export class Consumer { item=make(); run(){return read(this.item);} }`,
		},
		source:`import {Consumer} from './consumer';const value=new Consumer();console.log(value.run(),value.run());`,
		logs:['5 6'],
	},
	{
		name:'fluent class methods preserve polymorphic this and constrained generic receivers',
		source:`class Counter { value=0; add(amount:int):this{this.value+=amount;return this;} read(){return this.value;} }
			function increment<T extends Counter>(value:T):T{return value.add(1);}
			const counter=new Counter();console.log(counter.add(2).add(3).read(),increment(counter).read());`,
		logs:['5 6'],
	},
	{
		name:'closure shorthand properties capture lexical parameters and imported module cells',
		files:{'capture.ts':`export let shared=7;export function bump(){shared++;}`},
		source:`import {shared,bump} from './capture';
			function factory(value:int){return ()=>({value,shared});}
			const read=factory(12);bump();console.log(JSON.stringify(read()));
			function instance(value:int){return new class {read(){return {value,shared};}};}
			console.log(JSON.stringify(instance(15).read()));`,
		logs:['{"value":12,"shared":8}','{"value":15,"shared":8}'],
	},
	{
		name:'callback properties, indirect rest calls, and dynamic spread arrays',
		source:`const callbacks={run:(value:int)=>value*2};console.log(callbacks.run(4));
			const sum=(first:int,...rest:int[])=>{let value=first;for(let i=0;i<rest.length;i++)value+=rest[i];return value;};
			const tuple:[int,int,int]=[2,3,4];console.log(sum(...tuple));
			const inputs=[3];inputs.push(4);console.log(sum(2,...inputs));`,
		logs:['8','9','9'],
	},
];
