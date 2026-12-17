// SilicTS source-language compatibility cases. Project license not selected.
export const languageCases = [
	{
		name:'enums initialize numeric string computed and merged members once',
		source:`let calls=0;function next(){calls++;return 8;}
		enum Numeric {First,Second,Gap=5,Next,Duplicate=5,Computed=next(),After=Computed+1}
		function numeric(){console.log(Numeric.First,Numeric.Second,Numeric.Next,Numeric[5],Numeric.Computed,Numeric.After,calls);}
		function strings(){enum Text {A='alpha',B='beta'}enum Mixed{Text='text',Number=3}console.log(Object.keys(Text).join(','),Text.A,Mixed[3]);}
		function merged(){enum Merged{One=1}enum Merged{Two=2}console.log(Object.keys(Merged).join(','));return Numeric.After+Merged.Two;}
		numeric();strings();console.log(merged());`,
	},
	{
		name:'const enums erase and local enums preserve activation identity',
		source:`const enum Flags{A=1,B=A<<2,Text='yes'}console.log(Flags.A,Flags.B,Flags.Text);
		function local(n:i32){enum Values{A=n,B=A+2}return ()=>Values;}
		const a=local(3),b=local(7);console.log(a().A,a().B,b().A,a()===a(),a()===b());
		function forward(){function get(){return E.A;}enum E{A=4}return get();}console.log(forward());`,
	},
	{
		name:'nested declarations hoist mutual recursion and retain lexical captures',
		source:`function outer(){let n=4;console.log(f(3));
		function f(x:i32):i32{return x?g(x-1):n;}function g(x:i32):i32{return x?f(x-1):2;}
		const first=f;n=8;console.log(first===f);return f;}const f=outer();console.log(f(0));
		function factory(value:i32){return add;function add(delta:i32){value+=delta;return value;}}
		const a=factory(1),b=factory(20);console.log(a(2),b(3),a(4),a===b);`,
	},
	{
		name:'nested declarations preserve block scope iteration identity and later patterns',
		source:`function scopes(){const callbacks:(()=>i32)[]=[];for(let i=0;i<3;i++){callbacks.push(read);function read(){return i;}}
		console.log(callbacks.map(fn=>fn()).join(','),callbacks[0]===callbacks[1]);
		{console.log(read());function read(){return 9;}}{function read(){return 11;}console.log(read());}}
		function patterns(){const get=read;const {value}={value:7};function read(){return value;}return get();}
		function laterClass(){const get=read;class Value{value=6;}function read(){return new Value().value;}return get();}
		scopes();console.log(patterns(),laterClass());`,
	},
	{
		name:'nested async declarations preserve independent awaited environments',
		source:`async function outer(n:i32){let value=n;const result=inner();await Promise.resolve();return await result;
		async function inner(){await Promise.resolve();return value;}}
		console.log(await outer(3),await outer(7));`,
	},
	{
		name:'do while checks after the body and preserves cleanup transfers',
		source:`let count=0,checks=0;
		function check(){checks++;return count<4;}
		do{count++;try{if(count===1)continue;if(count===3)break;console.log('body',count);}finally{console.log('cleanup',count);}}while(check());
		console.log('counts',count,checks);do{console.log('once');}while(false);
		function result(){do{try{return 7;}finally{console.log('return cleanup');}}while(true);}
		console.log(result());let outer=0;do{outer++;switch(outer){case 1:continue;default:break;}console.log('switch',outer);}while(outer<2);`,
	},
	{
		name:'do while supports awaited bodies and conditions',
		source:`let count=0;async function next(){await Promise.resolve();return count<3;}
		do{await Promise.resolve();count++;if(count===1)continue;console.log(count);}while(await next());`,
	},
	{
		name:'object rest preserves computed key getter and default order',
		source:`function bindings(){const events:string[]=[];
		const key=():'a'=>{events.push('key');return 'a';},fallback=():i32=>{events.push('default');return 8;};
		const source={get a():i32|undefined{events.push('a');return undefined;},get b(){events.push('b');return 2;},keep:3};
		const {[key()]:selected=fallback()}=source;
		const {a,...rest}={a:selected,b:source.b,keep:source.keep};
		console.log(selected,Object.keys(rest).join(','),rest.b,rest.keep,events.join(','));}
		function numeric(){const {1:first,...rest}={1:'one',2:'two',label:'yes'};console.log(first,Object.keys(rest).join(','),rest[2]);}
		function parameter({a,b,c}:{a:i32,b:i32,c:i32}){const {a:first,...rest}={a,b,c};return first+rest.b+rest.c;}
		bindings();numeric();console.log(parameter({a:1,b:2,c:3}));`,
	},
	{
		name:'object rest copies own properties as data and skips deleted keys',
		source:`function copy(){const two:i32=2;const source=Object.create<i32>(null);source.own=two;
		const {...rest}=source;console.log(Object.keys(rest).join(','),Object.hasOwn(rest,'inherited'),rest.own);}
		function special(){const five:i32=5,one:i32=1;const source=Object.create<i32>(null);source['__proto__']=five;source.a=one;const {a,...rest}=source;console.log(a,Object.hasOwn(rest,'__proto__'),rest['__proto__']);}
		function mutate(){const source:{a:i32,b?:i32,c:i32}={a:1,b:2,c:3};
		const trigger={get value(){delete source.b;return 1;}};
		const {value}=trigger;const {...rest}=source;console.log(Object.keys(rest).join(','),rest.a,rest.c);}
		copy();special();mutate();`,
	},
	{
		name:'destructuring assignment evaluates references before getters and defaults',
		source:`function objectAssignment(){const events:string[]=[],box:{value:i32}={value:0};
		const receiver=()=>{events.push('receiver');return box;},key=():'item'=>{events.push('key');return 'item';};
		const fallback=():i32=>{events.push('default');return 9;};
		const source=()=>{events.push('rhs');return {get item():i32|undefined{events.push('getter');return undefined;},keep:2};};
		const returned=({[key()]:receiver().value=fallback()}=source());const {...rest}={keep:returned.keep};
		console.log(box.value,rest.keep,Object.keys(returned).join(','),events.join(','));}
		function arrays(){let a:i32=1,b:i32=2,skipped:i32=0;const eight:i32=8;const values:[i32,i32,i32]=[5,6,7];
		console.log(([a,b]=[b,a]).join(','),a,b);const returned=([a,skipped,b=eight]=values);const [,,,...tail]=values;
		console.log(a,b,tail.length,returned===values);const short:[i32,undefined]=[3,undefined];[a,b=8]=short;const [,,...empty]=[3];console.log(a,b,empty.length);}
		objectAssignment();arrays();`,
	},
	{
		name:'nested assignment patterns support built-in iterables and loop assignment',
		source:`function nested(){let a:i32=0,b:i32=0;const source:{a:i32,b:{value:i32|undefined},extra:i32[]}={a:2,b:{value:undefined},extra:[8,9]};({a,b:{value:b=4}}=source);const {...rest}=source;console.log(a,b,rest.extra.join(','));}
		function iterables(){let first:string|undefined='',last:string|undefined='';[first,last]='A😀';console.log(first,last);
		const items=new Set([2,3,4,5]);const [a,,b,...tail]=items;console.log(a,b,tail.join(','));
		let x:i32=0,y:i32=0;for([x,y] of [[1,2],[3,4]])console.log(x,y);}
		nested();iterables();`,
	},
];
