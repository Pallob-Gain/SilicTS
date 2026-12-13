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
 const output=new PackedArray<f32>(Number(length));
 for(let i:u32=u32(0);i<length;i++)output[i]=input[i]*f32(2);
 return output[127];
}
function reduced():f32{return input.reduce((total,value)=>total+value,f32(0));}
function summed():f32{const length=u32(input.length);let sum=f32(0);for(let i:u32=u32(0);i<length;i++)sum=sum+input[i];return sum;}
function round(index:number){
 let a=f32(0),b=f32(0),c=f32(0),d=f32(0);
 const start=timer.getMicroseconds();
 for(let i=0;i<20;i++){a=a+mapped();scheduler.yield();}
 const t1=timer.getMicroseconds();
 for(let i=0;i<20;i++){b=b+looped();scheduler.yield();}
 const t2=timer.getMicroseconds();
 for(let i=0;i<20;i++){c=c+reduced();scheduler.yield();}
 const t3=timer.getMicroseconds();
 for(let i=0;i<20;i++){d=d+summed();scheduler.yield();}
 console.log('packed-callback-probe',index,'map-us',t1-start,'loop-us',t2-t1,'reduce-us',t3-t2,'sum-us',timer.getMicroseconds()-t3,'checksums',a,b,c,d);
}
for(let i=0;i<4;i++)round(i);
console.log('packed-callback-probe-complete');
