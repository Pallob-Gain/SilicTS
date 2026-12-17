// SilicTS native numeric conformance fixtures. Project license not yet selected.
export const arithmetic = `
function widths():void {
let a:u8=255; a++;
let b:u16=65535; b++;
let c:u32=4294967295; c++;
let d:u64=u64('18446744073709551615'); d++;
console.log('unsigned',a,b,c,d);
let e:i8=127; e++;
let f:i16=32767; f++;
let g:i32=2147483647; g++;
let h:i64=i64('9223372036854775807'); h++;
console.log('signed',e,f,g,h);
}
function integerOperations():void {
console.log('wide',u64('9007199254740993')+u64(2),i64('-9007199254740993')-i64(2));
console.log('division',i32(-7)/i32(2),i32(-7)%i32(2));
console.log('min division',i64('-9223372036854775808')/i64(-1),i64('-9223372036854775808')%i64(-1));
console.log('bits',u8(255)&u8(15),u8(1)<<u8(8),i8(-2)>>i8(1),~u8(0));
console.log('wide bits',u64(1)<<u64(63),u64('9223372036854775808')>>u64(63));
console.log('compare',u64('9007199254740993')>u64('9007199254740992'),i64(-2)<i64(-1));
}
function floatingOperations():void {
let single:f32=16777216; single+=f32(1);
let double:f64=16777216; double+=f64(1);
console.log('precision',single,double);
console.log('float special',Number.isNaN(f32(0)/f32(0)),f32(1)/f32(-0.0)===-Infinity);
const size:usize=usize(12); const difference:isize=isize(-3);
console.log('sizes',size,difference);
console.log('ordinary',16777216+1);
}
widths();integerOperations();floatingOperations();
console.log('done');
`;
export const arithmeticLogs = [
	'unsigned 0 0 0 0',
	'signed -128 -32768 -2147483648 -9223372036854775808',
	'wide 9007199254740995 -9007199254740995',
	'division -3 -1',
	'min division -9223372036854775808 0',
	// Narrow integer operands promote to int before shifting or complement.
	'bits 15 256 -1 -1',
	'wide bits 9223372036854775808 1',
	'compare true true',
	'precision 16777216 16777217',
	'float special true true',
	'sizes 12 -3',
	'ordinary 16777217',
	'done',
];

export const boundaries = `
function add(a:u64,b:u64):u64{return a+b;}
class Counter {
	value:u64=u64('9007199254740993');
	step(amount:u64):u64{this.value+=amount;return this.value;}
}
const counter=new Counter(); console.log('class',counter.step(u64(2)));
const items:u16[]=[65535]; items[0]++;
const record:{value:u8}={value:255}; record.value++;
console.log('containers',items[0],record.value);
let captured:u8=254;
const advance=()=>{captured++;return captured;};
console.log('capture',advance(),advance());
async function resume(value:u64):Promise<u64>{
	let result:u64=add(value,u64(1));
	await Promise.resolve();
	try { result+=u64(1); throw new Error('test'); }
	catch(error){result+=u64(1);}
	finally{result+=u64(1);}
	return result;
}
console.log('async',await resume(u64('9007199254740993')));
console.log('done');
`;
export const boundaryLogs = ['class 9007199254740995','containers 0 0','capture 255 0','async 9007199254740997','done'];

export const shared = `
import {Thread,Shared,SignalQueue} from '@silicts/thread';
const total=new Shared<u64>(u64('9007199254740993'));
const queue=SignalQueue.create<u64>({capacity:1});
const worker=Thread.spawn(async()=>{
	await Promise.resolve();
	total.update(value=>value+u64(2));
	queue.push(total.value);
	return total.read();
});
console.log('join',await worker.join());
console.log('shared',total.value,queue.pop());
queue.close();console.log('done');
`;
export const sharedLogs = ['join 9007199254740995','shared 9007199254740995 9007199254740995','done'];
