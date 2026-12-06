// SilicTS packed record and scalar-call DAG benchmark. No project license selected.
import { scheduler, timer } from '@silicts/system';
interface RecordValue { count:u32; gain:f32; wide:u64; active:boolean; }
function leaf(a:u32,b:u32):u32 { return a * b + u32(7); }
function middle(x:u32):u32 { return leaf(x,u32(3)) + u32(1); }
function chain(x:u32):u32 { return middle(x) + u32(2); }
function fields(n:u32):u32 {
    const value:RecordValue = {count:u32(0),gain:f32(1),wide:u64('9007199254740993'),active:true};
    for (let i:u32=u32(0);i<n;i++) {
        value.count = value.count + u32(7);
        value.gain = value.gain + f32(0.25);
        value.active = !value.active;
        if (i % u32(128) === u32(0)) scheduler.yield();
    }
    console.log('record-values',value.count,value.gain,value.active,value.wide);
    return value.count;
}
function calls(n:u32):u32 {
    let sum:u32=u32(0);
    for (let i:u32=u32(0);i<n;i++) {
        sum = sum + chain(i);
        if (i % u32(1024) === u32(0)) scheduler.yield();
    }
    return sum;
}
function construct(n:u32):u32 {
    let sum:u32=u32(0);
    for (let i:u32=u32(0);i<n;i++) {
        const value:RecordValue={count:i,gain:f32(1.5),wide:u64('9007199254740993'),active:true};
        sum=sum+value.count+u32(7);
        if(i % u32(128) === u32(0)) scheduler.yield();
    }
    return sum;
}
for (let round:u32=u32(0);round<u32(4);round++) {
    const start=timer.getMicroseconds();
    const a=fields(u32(2000));
    const fieldsEnd=timer.getMicroseconds();
    const b=construct(u32(400));
    const constructEnd=timer.getMicroseconds();
    const c=calls(u32(4000));
    console.log('v34-record-probe',round,'fields-us',fieldsEnd-start,'construct-us',constructEnd-fieldsEnd,'calls-us',timer.getMicroseconds()-constructEnd,'checksums',a,b,c);
}
console.log('v34-record-probe-complete');
