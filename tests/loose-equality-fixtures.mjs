// SilicTS loose-equality conformance fixtures. No project license selected.
// Sources are fixed test programs, also executed by Node as the ordinary-JS oracle.
export const looseEqualityCases = [
	{
		name: 'scalar cross-product, symmetry and inequality',
		source: `const values:any[]=[undefined,null,false,true,-0,0,1,-1,2,0/0,1/0,-1/0,'','0','1','2','false','null','undefined','  ','0x10',16];
			let equal='',unequal='';
			for(let i=0;i<values.length;i++)for(let j=0;j<values.length;j++){
				equal+=values[i]==values[j]?'1':'0';unequal+=values[i]!=values[j]?'1':'0';
			}
			console.log(equal);console.log(unequal);`,
	},
	{
		name: 'numeric strings use ECMAScript whitespace and grammar',
		source: `const texts=['\\uFEFF','\\u0085','\\u00A0','\\u2028','\\u2029','\\u2003','\\u001C','+0','-0','0x10','0X10','0b10','0o10','+0x10','-0x10','0x','0b2','1e2','.5','1.','1_0','Infinity','+Infinity','-Infinity','inf','NaN','1e',' 1 2 '];
			const numbers=[0,2,8,16,100,0.5,1,1/0,-1/0];let output='';
			for(let i=0;i<texts.length;i++)for(let j=0;j<numbers.length;j++)output+=(texts[i] as any)==numbers[j]?'1':'0';
			console.log(output);`,
	},
	{
		name: 'operands run once before coercion and hooks retain their receiver',
		source: `let trace='';const box:any={amount:7,get valueOf(){trace+='G';return function(this:any){trace+=this===box?'V':'!';return this.amount;};},toString(){trace+='S';return 'bad';}};
			function left(){trace+='L';return box;}function right(){trace+='R';return 7;}
			console.log(left()==right(),trace);trace='';console.log(right()==left(),trace);
			trace='';const other:any={};console.log(box==box,box!=other,box==null,undefined==box,trace);`,
	},
	{
		name: 'object coercion falls through in order and observes mutation',
		source: `let trace='';const box:any={valueOf(){trace+='V';this.toString=function(){trace+='N';return '8';};return {};},toString(){trace+='S';return '9';}};
			console.log(box==8,trace);trace='';const skip:any={valueOf:4,get toString(){trace+='G';return function(this:any){trace+='S';return '5';};}};
			console.log(skip==5,trace);console.log(({} as any)=='[object Object]');
			const inherited:any=Object.create({valueOf(this:any){return this.amount;}});inherited.amount=12;console.log(inherited==12);`,
	},
	{
		name: 'null prototypes and nonprimitive hook returns throw catchable TypeError',
		source: `const bare:any=Object.create(null);try{console.log(bare==1);}catch(error){console.log((error as any).name);}finally{console.log('bare finally');}
			bare.valueOf=()=>4;console.log(bare==4);delete bare.valueOf;bare.toString=()=> '5';console.log(bare==5);
			const blocked:any={valueOf:undefined,toString:undefined};try{console.log(blocked=='[object Object]');}catch(error){console.log((error as any).name);}
			const failed:any={valueOf(){return {};},toString(){return [];}};try{console.log(failed==2);}catch(error){console.log((error as any).name);}
			const changed:any={};Object.setPrototypeOf(changed,null);try{console.log(changed==0);}catch(error){console.log((error as any).name);}`, 
	},
	{
		name: 'user-thrown getters and methods preserve catch and finally ordering',
		source: `let trace='';const getter:any={get valueOf(){trace+='G';throw 'getter';}};
			try{console.log(getter==1);}catch(error){console.log(error,trace);}finally{console.log('getter finally');}
			const method:any={valueOf(){trace+='M';throw 42;}};try{console.log(method!=0);}catch(error){console.log(error,trace);}finally{console.log('method finally');}
			console.log(getter==null,method==undefined,getter==getter);`,
	},
	{
		name: 'arrays use string-hint conversion for nested objects and preserve holes',
		source: `let trace='';const element:any={valueOf(){trace+='V';return 9;},toString(){trace+='S';return '7';}};
			const values:any[]=[[],[0],[null],[undefined],[1,2],[[[3]]],[element],[,,'x']];
			const expected:any[]=[false,0,'','','1,2',3,7,',,x'];let output='';
			for(let i=0;i<values.length;i++)output+=values[i]==expected[i]?'1':'0';console.log(output,trace);
			function identities(){const first:any=[];const second:any=[];console.log(first==first,first==second,first==null);}
			function cycles(){const cycle:any[]=[];cycle.push(cycle);console.log((cycle as any)=='');const repeated:any[]=[1];console.log(([repeated,repeated] as any)=='1,1');}
			identities();cycles();`,
	},
	{
		name: 'array coercion captures length but reads later elements after earlier hooks',
		source: `function shrink(){const list:any[]=[];const first={toString(){list.pop();return 'first';}};list.push(first,'last');console.log((list as any)=='first,',list.length);}
			function grow(){const list:any[]=[];const first={toString(){list.push('new');return 'first';}};list.push(first);console.log((list as any)=='first',list.length);}
			function replace(){const list:any[]=[];const first={toString(){list[1]='new';return 'first';}};list.push(first,'old');console.log((list as any)=='first,new');}
			shrink();grow();replace();`,
	},
	{
		name: 'supported built-in objects preserve identity and default primitive conversions',
		source: `function tags(){const map:any=new Map();const set:any=new Set();const error:any=new Error('message');console.log(map=='[object Map]',set=='[object Set]',error=='Error: message',map==map,map==set);}
			function binary(){const buffer:any=new ArrayBuffer(2);const view:any=new DataView(buffer);const array:any=new Uint8Array([1,2]);console.log(buffer=='[object ArrayBuffer]',view=='[object DataView]',array=='1,2',array==array);}
			function dates(){const date:any=new Date(0);const invalid:any=new Date(0/0);console.log(date==date,date==0,invalid=='Invalid Date',date==null);}
			tags();binary();dates();`,
	},
	{
		name: 'class coercion follows overridden and inherited public methods',
		source: `class Base { amount=6;valueOf(){return this.amount;} }
			class Derived extends Base { valueOf(){return this.amount+1;} }
			const base:any=new Base();const derived:any=new Derived();console.log(base==6,derived==7,base==derived,derived==derived);
			derived.amount=8;console.log(derived==9);`,
	},
];

export const nativeEqualityCase = {
	name: 'fixed-width numeric equality preserves exact integer operands',
	source: `function equal(a:any,b:any){return a==b;}function different(a:any,b:any){return a!=b;}
		const wide=u64('9007199254740993'),rounded=u64('9007199254740992');
		console.log(equal(wide,wide),equal(wide,rounded),equal(wide,9007199254740992),equal(wide,'9007199254740993'),different(wide,rounded));
		console.log(equal(rounded,'9007199254740993'),equal(i64('-9007199254740993'),-9007199254740992));
		console.log(equal(u8(1),true),equal(i8(0),false),equal(u16(16),'0x10'),equal(i32(-2),'-2'));
		console.log(equal(f32(0.5),'0.5'),equal(f64(0.5),f32(0.5)),equal(f32(0/0),f32(0/0)),equal(f32(-0),f64(0)));
		const value:any={valueOf(){return wide;}};console.log(equal(value,wide),equal(value,rounded));`,
	logs: ['true false false false true','true false','true true true true','true true false true','true false'],
};
