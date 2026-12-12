// SilicTS control-flow and collection differential fixtures. Project license not selected.
export const collectionCases=[
	{
		name:'switch evaluates cases until the first strict match and preserves default fallthrough',version:9,
		source:`function probe(value:number|string){console.log('test',value);return value;}
			function choose(value:number|string){console.log('choose',value);switch(value){
			case probe(1):console.log('one');break;default:console.log('default');
			case probe(2):console.log('two');case probe('2'):console.log('tail');}}
			choose(1);choose(2);choose('2');choose(9);`,
	},
	{
		name:'switch breaks and outer-loop continues preserve nested finalizers',version:9,
		source:`function run(){for(let index=0;index<4;index++){try{switch(index){
			case 0:console.log('continue');continue;
			case 1:try{console.log('break');break;}finally{console.log('case cleanup');}
			case 2:try{return 7;}finally{console.log('return cleanup');}
			default:console.log('unreachable');}}finally{console.log('outer cleanup',index);}console.log('loop tail',index);}return 9;}
			console.log('result',run());
			let choice=1;switch(choice){case 1:{const local=4;console.log(local);break;}default:console.log('wrong');}`,
	},
	{
		name:'for-of visits array mutations, undefined values, Unicode code points and typed bytes',version:14,
		source:`const values=[1,2];for(const value of values){console.log('array',value);if(value===1)values.push(3);}
			const missing:(number|undefined)[]=[undefined,4,undefined];for(const value of missing)console.log('missing',value);
			for(const letter of 'A😀B')console.log('codepoint',letter,letter.length);
			let assigned=0;for(assigned of new Uint8Array([4,255,7]))console.log('byte',assigned);console.log('last',assigned);
			for(const value of Buffer.from([8,9]))console.log('buffer',value);`,
	},
	{
		name:'for-in preserves enumerable prototype order, deletion and nonenumerable shadowing',version:34,
		source:`class Base{declare inherited:number;declare shadow:number;}
			Base.prototype.inherited=1;Base.prototype.shadow=2;
			class Derived extends Base{'2'='two';'1'='one';override shadow=3;a=4;b?:number=5;}
			const object=new Derived();
			for(const key in object){console.log('key',key);if(key==='a')delete object.b;}
			class Parent{static shadow=()=>7;static visible=8;}
			class Child extends Parent{static override shadow(){return 1;}}
			for(const key in Child)console.log('prototype',key);
			for(const key in {a:1,b:2}){console.log('loop',key);break;}`,
	},
	{
		name:'Map and Set use reference identity, SameValueZero keys and constructor iterables',version:34,
		source:`function maps(){const key={id:1};const map=new Map<object|number|string,string>();
			console.log(map.set(key,'object')===map,map.set(NaN,'nan')===map);map.set(-0,'zero');map.set('1','string');
			console.log(map.size,map.get(key),map.get({id:1}),map.get(NaN),map.has(0),map.has(1));
			console.log(map.delete('1'),map.delete('missing'));const copy=new Map(map);console.log(copy.size,copy.get(key));
			map.clear();console.log(map.size===0,map.size,map instanceof Map,map instanceof Set);}
			function sets(){const key={id:1};const set=new Set<object|number>([key,key,NaN,NaN,-0,0]);
			console.log(set.size,set.add(4)===set,set.has(key),set.has({id:1}),set.has(NaN));
			console.log(set.delete(4),set.delete(4));const copy=new Set(set);console.log(copy.size,copy instanceof Set);set.clear();console.log(set.size);}
			maps();sets();`,
	},
	{
		name:'Map and Set iterators remain live through mutation and permanently exhaust',version:14,
		source:`function maps(){const map=new Map([['a',1],['b',2],['c',3]]);const iterator=map.entries();console.log('first',iterator.next().value?.join(':'));
			map.delete('b');map.set('d',4);for(const [key,value] of iterator){console.log('entry',key,value);if(key==='c'){map.clear();map.set('e',5);}}
			console.log('done',iterator.next().done);map.set('f',6);console.log('still done',iterator.next().done);}
			function sets(){const set=new Set([1,2]);const iterator=set.values();for(const value of iterator){console.log('first set',value);break;}
			set.add(3);for(const value of iterator)console.log('remaining',value);
			for(const [key,value] of set.entries())console.log('pair',key,value);}
			maps();sets();`,
	},
	{
		name:'collection forEach uses live entries and the supplied callback receiver',version:14,
		source:`function maps(){const map=new Map([['a',1],['b',2]]);const context={prefix:'map'};
			map.forEach(function(this:{prefix:string},value,key,owner){console.log(this.prefix,key,value,owner===map);if(key==='a'){map.delete('b');map.set('c',3);}},context);}
			function sets(){const set=new Set([1,2]);set.forEach((value,key,owner)=>{console.log('set',value,key,owner===set);if(value===1){set.delete(2);set.add(3);}});
			try{set.forEach(value=>{throw new Error('stop');});}catch(error){if(error instanceof Error)console.log(error.message);}}
			maps();sets();`,
	},
	{
		name:'for-of creates fresh destructured lexical captures and closes finalizers on exits',version:14,
		source:`const callbacks:(()=>string)[]=[];for(let [key,value] of new Map([['a',1],['b',2]])){callbacks.push(()=>key+value);value++;}
			console.log(callbacks[0](),callbacks[1]());
			const fixed:(()=>number)[]=[];for(const value of [1,2,3])fixed.push(()=>value);console.log(fixed[0](),fixed[1](),fixed[2]());
			for(const value of [1,2,3]){try{if(value===1)continue;break;}finally{console.log('cleanup',value);}}
			function returns(){for(const value of [3,4]){try{return value;}finally{console.log('return',value);}}return 0;}console.log(returns());`,
	},
	{
		name:'built-in iterators expose next results and array keys values entries',version:14,
		source:`const values=[7,8];const iterator=values.values();console.log(iterator.next().value);values.push(9);
			for(const value of iterator)console.log('value',value);console.log(iterator.next().done,iterator.next().value===undefined);
			for(const key of values.keys())console.log('key',key);for(const [key,value] of new Uint16Array([258,3]).entries())console.log('typed',key,value);
			const empty=new Map<string,number>();console.log(empty.size,new Set<number>(null).size);
			function optional(value:Map<string,number>|undefined){return value?.get('key')??0;}console.log(optional(undefined),optional(new Map([['key',4]])));`,
	},
	{
		name:'collection constructors preserve entry getter order and supported iterable values',version:34,
		source:`function entries(){const pair={get 0(){console.log('key getter');return 'key';},get 1(){console.log('value getter');return 12;}};
			function* pairs():Generator<[string,number]>{yield [pair[0],pair[1]];}
			const map=new Map(pairs());console.log(map.get('key'));
			const failure={get 0():string{throw new Error('entry failure');},get 1(){console.log('unexpected');return 1;}};
			function* broken():Generator<[string,number]>{yield [failure[0],failure[1]];}
			try{new Map(broken());}catch(error){if(error instanceof Error)console.log(error.message);}finally{console.log('entry cleanup');}}
			function values(){console.log(new Map<string,number>(undefined).size,new Set<number>(undefined).size);for(const character of new Set('A😀A'))console.log('character',character);
			for(const value of new Set(new Uint8Array([5,5,6])))console.log('typed set',value);}
			entries();values();`,
	},
	{
		name:'built-in iterable spread and assignment targets preserve evaluation order',version:34,
		source:`function spreads(){const map=new Map([['a',1],['b',2]]);console.log([...map.keys()].join(','),[...map.values()].join(','));
			console.log([...new Set([1,2,1])].join(','),[...'A😀B'].join('|'),[...new Uint8Array([7,8])].join(','));
			const combine=(...values:number[])=>values.join(':');console.log(combine(...new Set([4,5])));}
			function assignments(){const holder={value:0};let calls=0;const target=()=>{calls++;return holder;};
			for(target().value of [2,3])console.log('assigned',holder.value);console.log('calls',calls);
			const captures:(()=>string)[]=[];for(const key in {one:1,two:2})captures.push(()=>key);console.log(captures[0](),captures[1]());}
			spreads();assignments();`,
	},
	{
		name:'enumeration distinguishes canonical indices and preserves current Map entry values',version:34,
		source:`function keys(){const value={'01':1,'+1':2,'4294967295':3,'-0':4,'2':5,'0':6,'4294967294':7};for(const key in value)console.log('property',key);}
			function map(){const values=new Map([['a',1],['b',2]]);const iterator=values.entries();const first=iterator.next().value!;
			values.set('a',7);values.set('b',8);console.log('snapshot',first[0],first[1]);for(const [key,value] of iterator)console.log('updated',key,value);
			for(const [key,value] of values)console.log('order',key,value);}
			keys();map();`,
	},
	{
		name:'named function identities are stable keys while evaluated function expressions stay distinct',version:14,
		source:`function key(){return value;}let value=4;
			function getKey(){return key;}class Holder{get(){return key;}}
			const map=new Map<()=>number,number>();map.set(key,1);console.log(key===key,map.has(key),map.get(getKey()),map.has(new Holder().get()));
			const object={key};console.log(object.key===key);value=9;const saved=getKey();console.log(saved());
			const expressions:(()=>number)[]=[];for(const item of [1,2])expressions.push(function(){return item;});
			console.log(expressions[0]===expressions[1],expressions[0](),expressions[1]());`,
	},
	{
		name:'async enumeration and switch preserve captures, awaiting and finalizer order',version:14,
		source:`async function run(){const callbacks:(()=>number)[]=[];for(const value of new Set([1,2,3])){callbacks.push(()=>value);try{
				switch(await Promise.resolve(value)){case 1:continue;case 2:console.log('two');break;default:return callbacks[0]()+callbacks[2]();}
			}finally{await Promise.resolve();console.log('finally',value);}}return 0;}
			console.log('result',await run());`,
	},
	{
		// Array-typed sources take the indexed loop when they are arrays at run time.
		name:'for-of over arrays re-reads length, sees mutation and missing values and keeps iterator semantics for other values',version:34,
		source:`function mutations(){const grow=[1,2,3],seen:number[]=[];for(const value of grow){seen.push(value);if(value<3)grow.push(value+10);}console.log('grow',seen.join(','),grow.length);
				const shrink=[1,2,3,4,5],kept:number[]=[];for(const value of shrink){kept.push(value);shrink.pop();}console.log('shrink',kept.join(','),shrink.length);
				const missing:(number|undefined)[]=[1,undefined,3];missing.push(undefined,undefined);for(const value of missing)console.log('missing',value);
				let list=[1,2,3];const read:number[]=[];for(const value of list){read.push(value);list=[9,9,9,9];}console.log('source',read.join(','),list.length);
				const items=['a','b','c'];for(const item of items){if(item==='a')items.splice(0,1);console.log('splice',item);}}
			function bindings(){const pairs:[string,number][]=[['a',1],['b',2]];for(const [name,count] of pairs)console.log('pair',name,count);
				const target={value:0};for(target.value of [4,5])console.log('member',target.value);
				let assigned=0;for(assigned of [6,7,8])if(assigned===7)break;console.log('assigned',assigned);
				const callbacks:(()=>number)[]=[];for(let value of [1,2,3]){value*=10;callbacks.push(()=>value);}console.log('closures',callbacks.map(callback=>callback()).join(','));}
			function control(){let total=0;outer:for(const row of [[1,2],[3,4],[5,6]]){for(const cell of row){if(cell===2)continue outer;if(cell===6)break outer;total+=cell;}total+=100;}console.log('labels',total);
				const first=(values:readonly number[],limit:number)=>{for(const value of values)if(value>limit)return value;return -1;};console.log('return',first([1,5,9],4),first([],4));
				try{for(const value of [1,2,3]){try{if(value===2)throw new Error('stop '+value);}finally{console.log('finally',value);}}}catch(error){if(error instanceof Error)console.log(error.message);}
				const tuple:[number,string]=[1,'two'];for(const value of tuple)console.log('tuple',value);}
			function others(set:number[]|Set<number>,text:string[]|string){for(const value of set)console.log('number source',value);
				for(const value of text)console.log('string source',value);
				for(const [key,value] of new Map([['x',1]]))console.log('map',key,value);for(const value of 'ab')console.log('string',value);}
			async function awaiting(values:number[]){let sum=0;for(const value of values){sum+=await Promise.resolve(value);if(sum>3)values.push(1);if(values.length>5)break;}return sum;}
			mutations();bindings();control();others(new Set([7,8]),'hé');others([7,8],['h','é']);
			console.log('async',await awaiting([1,2,3]));`,
	},
	{
		name:'for-of over arrays and custom iterables honours an own Symbol.iterator and generator bodies',version:34,
		source:`function* doubled(values:number[]):Generator<number,undefined,number|undefined>{for(const value of values){const back=yield value*2;if(back)values.push(back);}}
			function generators(){const values=[1,2],steps=doubled(values);console.log('gen',steps.next().value,steps.next(5).value,steps.next().value,steps.next().done,values.length);}
			function custom(){const values={*[Symbol.iterator]():Generator<number>{try{yield 9;yield 8;yield 7;}finally{console.log('closed');}}};
				for(const value of values){console.log('own',value);if(value===8)break;}
				const plain=[3,4];for(const value of plain)console.log('plain',value);}
			function labelled(){const rows=[[1,2],[3]];outer:for(const row of rows){for(const cell of row){if(cell===2)continue outer;console.log('cell',cell);}}}
			generators();custom();labelled();`,
	},
];
