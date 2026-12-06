// SilicTS same-firmware packed/general record comparison. No project license selected.
import { scheduler, timer } from '@silicts/system';
interface Sample { count:u32; gain:f32; wide:u64; active:boolean; }
function packed(count:u32):Sample {
    return {count:count,gain:f32(1),wide:u64('9007199254740993'),active:true};
}
function general(count:u32):Sample {
    const value:any={};
    value.count=count;
    value.gain=f32(1);
    value.wide=u64('9007199254740993');
    value.active=true;
    return value;
}
function fields(value:Sample,n:u32):u32 {
    for(let i:u32=u32(0);i<n;i++) {
        value.count=value.count+u32(7);
        value.gain=value.gain+f32(0.25);
        value.active=!value.active;
        if(i%u32(128)===u32(0)) scheduler.yield();
    }
    if(value.gain!==f32(501)||!value.active||value.wide!==u64('9007199254740993')) throw new Error('record value mismatch');
    return value.count;
}
function constructPacked(n:u32):u32 {
    let sum:u32=u32(0);
    for(let i:u32=u32(0);i<n;i++) {
        const value:Sample={count:i,gain:f32(1),wide:u64('9007199254740993'),active:true};
        sum=sum+value.count+u32(7);
        if(i%u32(128)===u32(0)) scheduler.yield();
    }
    return sum;
}
function constructGeneral(n:u32):u32 {
    let sum:u32=u32(0);
    for(let i:u32=u32(0);i<n;i++) {
        const value:any={};
        value.count=i;
        value.gain=f32(1);
        value.wide=u64('9007199254740993');
        value.active=true;
        sum=sum+value.count+u32(7);
        if(i%u32(128)===u32(0)) scheduler.yield();
    }
    return sum;
}
function round(n:u32):void {
    const p=packed(u32(0));
    const g=general(u32(0));
    const start=timer.getMicroseconds();
    const a=fields(p,u32(2000));
    const t1=timer.getMicroseconds();
    const b=fields(g,u32(2000));
    const t2=timer.getMicroseconds();
    const c=constructPacked(u32(400));
    const t3=timer.getMicroseconds();
    const d=constructGeneral(u32(400));
    console.log('v34-record-paired',n,'packed-fields-us',t1-start,'general-fields-us',t2-t1,'packed-construct-us',t3-t2,'general-construct-us',timer.getMicroseconds()-t3,'checksums',a,b,c,d);
}
for(let i:u32=u32(0);i<u32(4);i++) round(i);
console.log('v34-record-paired-complete');
