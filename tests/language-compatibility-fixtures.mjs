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
		function local(n:number){enum Values{A=n,B=A+2}return ()=>Values;}
		const a=local(3),b=local(7);console.log(a().A,a().B,b().A,a()===a(),a()===b());
		function forward(){function get(){return E.A;}enum E{A=4}return get();}console.log(forward());`,
	},
	{
		name:'nested declarations hoist mutual recursion and retain lexical captures',
		source:`function outer(){console.log(f(3));let n=4;
		function f(x:number):number{return x?g(x-1):n;}function g(x:number):number{return x?f(x-1):2;}
		const first=f;n=8;console.log(first===f);return f;}const f=outer();console.log(f(0));
		function factory(value:number){return add;function add(delta:number){value+=delta;return value;}}
		const a=factory(1),b=factory(20);console.log(a(2),b(3),a(4),a===b);`,
	},
	{
		name:'nested declarations preserve block scope iteration identity and later patterns',
		source:`function scopes(){const callbacks:(()=>number)[]=[];for(let i=0;i<3;i++){callbacks.push(read);function read(){return i;}}
		console.log(callbacks.map(fn=>fn()).join(','),callbacks[0]===callbacks[1]);
		{console.log(read());function read(){return 9;}}{function read(){return 11;}console.log(read());}}
		function patterns(){const get=read;const {value}={value:7};function read(){return value;}return get();}
		function laterClass(){const get=read;class Value{value=6;}function read(){return new Value().value;}return get();}
		scopes();console.log(patterns(),laterClass());`,
	},
	{
		name:'nested async declarations preserve independent awaited environments',
		source:`async function outer(n:number){const result=inner();let value=n;await Promise.resolve();return await result;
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
		const key=():'a'=>{events.push('key');return 'a';},fallback=()=>{events.push('default');return 8;};
		const source={get a():number|undefined{events.push('a');return undefined;},get b(){events.push('b');return 2;},keep:3};
		const {[key()]:selected=fallback(),...rest}=source;
		console.log(selected,Object.keys(rest).join(','),rest.b,rest.keep,events.join(','));}
		function numeric(){const {1:first,...rest}={1:'one',2:'two',label:'yes'};console.log(first,Object.keys(rest).join(','),rest[2]);}
		function parameter({a,...rest}:{a:number,b:number,c:number}){return a+rest.b+rest.c;}
		bindings();numeric();console.log(parameter({a:1,b:2,c:3}));`,
	},
	{
		name:'object rest copies own properties as data and skips deleted keys',
		source:`function copy(){const source=Object.create({inherited:1}) as {own:number,inherited:number};source.own=2;
		const {...rest}=source;console.log(Object.keys(rest).join(','),Object.hasOwn(rest,'inherited'),rest.own);}
		function special(){const source={['__proto__']:5,a:1};const {a,...rest}=source;console.log(a,Object.hasOwn(rest,'__proto__'),rest['__proto__']);}
		function mutate(){const source:{a?:number,b?:number,c?:number}={get a(){delete source.b;return 1;},b:2,c:3};
		const {...rest}=source;console.log(Object.keys(rest).join(','),rest.a,rest.c);}
		copy();special();mutate();`,
	},
	{
		name:'destructuring assignment evaluates references before getters and defaults',
		source:`function objectAssignment(){const events:string[]=[],box={value:0};
		const receiver=()=>{events.push('receiver');return box;},key=():'item'=>{events.push('key');return 'item';};
		const fallback=()=>{events.push('default');return 9;};
		const source=()=>{events.push('rhs');return {get item():number|undefined{events.push('getter');return undefined;},keep:2};};
		let rest={keep:0};const returned=({[key()]:receiver().value=fallback(),...rest}=source());
		console.log(box.value,rest.keep,Object.keys(returned).join(','),events.join(','));}
		function arrays(){let a=1,b=2,tail:number[]=[];const values=[5,6,7];
		console.log(([a,b]=[b,a]).join(','),a,b);const returned=([a,,b=8,...tail]=values);
		console.log(a,b,tail.length,returned===values);[a,b=8,...tail]=[3];console.log(a,b,tail.length);}
		objectAssignment();arrays();`,
	},
	{
		name:'nested assignment patterns support built-in iterables and loop assignment',
		source:`function nested(){let a=0,b=0,rest={extra:[] as number[]};({a,b:{value:b=4},...rest}={a:2,b:{value:undefined},extra:[8,9]});console.log(a,b,rest.extra.join(','));}
		function iterables(){let first='',last='';[first,last]='A😀';console.log(first,last);
		let a=0,b=0,tail:number[]=[];[a,,b,...tail]=new Set([2,3,4,5]);console.log(a,b,tail.join(','));
		let x=0,y=0;for([x,y] of [[1,2],[3,4]])console.log(x,y);}
		nested();iterables();`,
	},
];
