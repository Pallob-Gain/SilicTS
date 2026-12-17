// SilicTS paired packed callback/loop benchmark. Project license not selected.
import {scheduler,timer} from '@silicts/system';
const input=new PackedArray<f32>(128);
for(let i=0;i<input.length;i++)input[i]=f32(i)/f32(8);
function mapped():f32 {
 const output=input.map(value=>value*2);
 return output[127];
}
function looped():f32 {
 const length=u32(input.length);
 const output=new PackedArray<f32>(length);
 for(let i:u32=u32(0);i<length;i++)output[i]=input[i]*f32(2);
 return output[127];
}
function reduced():f32{return input.reduce((total,value)=>total+value,f32(0));}
function summed():f32{const length=u32(input.length);let sum=f32(0);for(let i:u32=u32(0);i<length;i++)sum=sum+input[i];return sum;}
// Time only the work. A yield can wait for the next scheduler tick,
// which would quantize the whole batch at millisecond boundaries.
function round(index:int) {
	let a=f32(0), b=f32(0), c=f32(0), d=f32(0);
	let mapUs:i64=0, loopUs:i64=0, reduceUs:i64=0, sumUs:i64=0;
	for (let i=0; i<20; i++) {
		const t0=timer.getMicroseconds();
		a=a+mapped();
		mapUs+=timer.getMicroseconds()-t0;
		scheduler.yield();

		const t1=timer.getMicroseconds();
		b=b+looped();
		loopUs+=timer.getMicroseconds()-t1;
		scheduler.yield();

		const t2=timer.getMicroseconds();
		c=c+reduced();
		reduceUs+=timer.getMicroseconds()-t2;
		scheduler.yield();

		const t3=timer.getMicroseconds();
		d=d+summed();
		sumUs+=timer.getMicroseconds()-t3;
		scheduler.yield();
	}
	console.log('packed-callback-probe',index,'map-us',mapUs,'loop-us',loopUs,'reduce-us',reduceUs,
		'sum-us',sumUs,'checksums',a,b,c,d);
}
for(let i=0;i<6;i++)round(i);
console.log('packed-callback-probe-complete');
