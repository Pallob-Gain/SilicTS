// SilicTS packed native memory conformance. Project license not selected.
export const packedStorage = `
function exact() {
	const values=new PackedArray<u64>([0,9007199254740993,18446744073709551615]);
	values[2]++;
	console.log('wide',values[1],values[1]+1,values[2],values.byteLength,values.BYTES_PER_ELEMENT);
	const selected=values.subarray(1,2),copied=selected.slice();selected[0]++;
	console.log('alias',values[1],copied[0],selected.buffer===values.buffer,selected.byteOffset);
	console.log('views',ArrayBuffer.isView(values),values instanceof PackedArray,values instanceof ArrayBuffer);
}
function edits() {
	const values=new PackedArray<u8>([1,2,3,4]);values.set(values.subarray(0,3),1);
	console.log('overlap',values.join(','));values.copyWithin(0,2);values.reverse();
	console.log('edits',values.join(','));values.fill(255,1,3);values[1]++;
	console.log('wrap',values.join(','),values.at(-1));
	const source:u16[]=[258,515];const dynamic=new PackedArray<u16>(source);dynamic.set([772],1);
	console.log('dynamic',dynamic.join(','),Buffer.from(dynamic.buffer).toString('hex'));
}
function iterate() {
	const values=new PackedArray<u64>([9007199254740993,7]);let sum:u64=0;
	for(const value of values)sum+=value;
	console.log('iterate',sum,values.values().next().value,values.keys().next().value);
	const entry=values.entries().next().value;console.log('entry',entry?.[1]);
}
function reads(values:PackedArray<i64>):i64{return values[0];}
function signed() {
	const storage=new ArrayBuffer(24),values=new PackedArray<i64>(storage,8,2);
	values[0]=-9223372036854775808;values[1]=9223372036854775807;values[1]++;
	console.log('signed',reads(values),values[1],values.length,values.byteOffset,values.buffer===storage);
}
function floats() {
	const single=new PackedArray<f32>([16777217,1.5]);single[0]+=1;
	const double=new PackedArray<f64>([16777217,1.5]);double[0]+=1;
	console.log('floats',single.join(','),double.join(','),single.byteLength,double.byteLength);
}
function converted() {
	const values=new PackedArray<u8>([256,-1,1.5,-1.2,299.5]);
	let x=300;x+=0;values[0]=x;
	const view=new DataView(new ArrayBuffer(8));view.setU64(0,-1);
	console.log('converted',values.join(','),view.getU64(0));
}
function optional() {
	const v=new Uint16Array([10,20,30,40]).subarray(1,3);
	const i:i16=-2;
	console.log('at',v.at(i)!+1,v.at(-1)!+1,v.at(-3)===undefined,v.at(2)===undefined,v.at(-2147483648)===undefined);
	const doubles=new PackedArray<f64>([16777217,2.5]);
	let sum:f64=0;
	for(const x of doubles)sum+=x;
	console.log('double',doubles.at(-2)!+1,sum);
	const wide=new PackedArray<u64>([9007199254740993]);
	const pair=wide.entries().next().value!;
	const it=wide.values();
	console.log('cursors',wide.keys().next().value!+1,it.next().value!+1);
	let total:u64=0;
	for(const x of wide.values())total+=x;
	console.log('values',total);
	console.log('wide at',wide.at(-1)!+1,pair[0]+1,pair[1]+1);
}
exact();edits();iterate();signed();floats();converted();optional();console.log('done');
`;
export const packedStorageLogs = [
	'wide 9007199254740993 9007199254740994 0 24 8',
	'alias 9007199254740994 9007199254740993 true 8',
	'views true true false',
	'overlap 1,1,2,3',
	'edits 3,2,3,2',
	'wrap 3,0,255,2 2',
	'dynamic 258,772 02010403',
	'iterate 9007199254741000 9007199254740993 0',
	'entry 9007199254740993',
	'signed -9223372036854775808 -9223372036854775808 2 8 true',
	'floats 16777216,1.5 16777218,1.5 8 16',
	'converted 44,255,1,0,255 18446744073709551615',
	'at 21 31 true true true',
	'double 16777218 16777219.5',
	'cursors 1 9007199254740994',
	'values 9007199254740993',
	'wide at 9007199254740994 1 9007199254740994',
	'done',
];

export const exactAccess = `
function buffers() {
	const bytes=Buffer.alloc(16);
	console.log('ends',bytes.writeUInt64LE(18446744073709551615),bytes.writeInt64BE(-9223372036854775808,8));
	console.log('bytes',bytes.toString('hex'));
	console.log('reads',bytes.readUInt64LE(),bytes.readInt64BE(8));
}
function dataViews() {
	const bytes=Buffer.alloc(16),view=new DataView(bytes.buffer);
	view.setU64(0,81985529216486895,true);
	console.log('stored',view.getU64(0,true));
	view.setI64(8,-2,false);
	console.log('data',bytes.toString('hex'),view.getU64(0,true),view.getI64(8));
	const alias=new PackedArray<u64>(bytes.buffer,0,1);alias[0]++;
	console.log('memory',view.getU64(0,true),bytes.readUInt64LE());
}
function results() {
	const bytes=Buffer.alloc(16);
	console.log('results',bytes.writeUInt64LE(9007199254740993)+1,bytes.writeUInt8(1,0)+2,
		bytes.compare(bytes)+1,bytes.copy(bytes)+3,bytes.write('abc')+2);
}
buffers();dataViews();results();console.log('done');
`;
export const exactAccessLogs = [
	'ends 8 16',
	'bytes ffffffffffffffff8000000000000000',
	'reads 18446744073709551615 -9223372036854775808',
	'stored 81985529216486895',
	'data efcdab8967452301fffffffffffffffe 81985529216486895 -2',
	'memory 81985529216486896 81985529216486896',
	'results 9 3 1 19 5',
	'done',
];

export const packedThreads = `
import {Thread,Shared,SignalQueue} from '@silicts/thread';
const initial=new PackedArray<u64>([9007199254740993]);
const shared=new Shared<PackedArray<u64>>(initial);
const queue=SignalQueue.create<PackedArray<u64>>({capacity:1});
initial[0]=0;
const worker=Thread.spawn(()=>{
	const copy=shared.value;copy[0]++;
	shared.value=copy;queue.push(copy);return copy;
});
const joined=await worker.join();joined[0]++;
const retained=shared.read(),received=queue.pop();
console.log('threads',initial[0],retained[0],received[0],joined[0],received.BYTES_PER_ELEMENT);
queue.close();console.log('done');
`;
export const packedThreadLogs = ['threads 0 9007199254740994 9007199254740994 9007199254740995 8','done'];
