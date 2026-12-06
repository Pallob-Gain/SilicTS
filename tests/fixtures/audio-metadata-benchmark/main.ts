// SilicTS offline decoder/status benchmark. Project license not selected.
// Synthetic tones; no network or UI.
import {open as openMp3} from '@silicts/audio/mp3';
import {open as openAac} from '@silicts/audio/aac';
import type {EncodedAudio, DecoderInfo} from '@silicts/audio/mp3';
import * as resources from '@silicts/resources';
import {timer} from '@silicts/system';
interface FeedState {done:boolean; error:string}
function delay():Promise<void> {return new Promise<void>(resolve=>setTimeout(resolve,25));}
async function feed(decoder:EncodedAudio,id:number,length:number,state:FeedState):Promise<void> {
    try {
        for(let repeat=0;repeat<16;repeat++) {
            let offset=0;
            while(offset<length) {
                const bytes=resources.read(id,offset,Math.min(4096,length-offset));
                let consumed=0;
                while(consumed<bytes.length) {
                    const n=await decoder.write(consumed===0?bytes:bytes.subarray(consumed),10000);
                    if(n<1||n>bytes.length-consumed)throw new Error('Invalid write count');
                    consumed+=n;
                }
                offset+=bytes.length;
            }
        }
        await decoder.finish(30000);
    } catch(error) {state.error=error instanceof Error?error.message:'Unknown feed error';}
    finally {state.done=true;}
}
function verify(current:DecoderInfo,previous:DecoderInfo):void {
    if(current.error!==''||current.levels.length!==8)throw new Error('Invalid decoder status');
    if(current.encodedBytes<previous.encodedBytes||current.decodedFrames<previous.decodedFrames||current.playedFrames<previous.playedFrames||current.underruns<previous.underruns)throw new Error('Non-monotonic status');
    for(let i=0;i<8;i++)if(current.levels[i]<0||current.levels[i]>100)throw new Error('Invalid levels');
}
function report(format:string,requests:number,total:number,maximum:number,wall:number,info:DecoderInfo):void {
    console.log('metadata-result',format,'requests',requests,'pair-total-us',total,'pair-max-us',maximum,'wall-us',wall,'encoded',info.encodedBytes,'decoded',info.decodedFrames,'played',info.playedFrames,'underruns',info.underruns,'stack-free',info.stackFree,'error',info.error);
}
interface Observation {requests:number;total:number;maximum:number;previous:DecoderInfo}
async function observe(decoder:EncodedAudio,state:FeedState,initial:DecoderInfo):Promise<Observation> {
    const result:Observation={requests:0,total:0,maximum:0,previous:initial};
    do {
        const start=timer.getMicroseconds();
        const first=decoder.info();const second=decoder.info();
        const a=await first;const b=await second;
        const elapsed=timer.getMicroseconds()-start;
        result.total+=elapsed;result.maximum=Math.max(result.maximum,elapsed);result.requests+=2;
        verify(a,result.previous);verify(b,a);result.previous=b;
        if(!state.done)await delay();
    } while(!state.done);
    return result;
}
async function finishReport(decoder:EncodedAudio,format:string,size:number,observation:Observation,begin:number):Promise<void> {
    const final=await decoder.info();verify(final,observation.previous);
    if(final.state!=='ended'||final.encodedBytes!==size*16)throw new Error('Incomplete encoded stream');
    if(!decoder.simulated&&final.decodedFrames===0)throw new Error('Decoder produced no frames');
    report(format,observation.requests,observation.total,observation.maximum,timer.getMicroseconds()-begin,final);
}
async function runMeasured(decoder:EncodedAudio,format:string,id:number,size:number):Promise<void> {
    const initial=await decoder.info();
    console.log('metadata-initial',format,'simulated',decoder.simulated,'frames',initial.decodedFrames,'errors',initial.error,'underruns',initial.underruns);
    const state:FeedState={done:false,error:''};
    const begin=timer.getMicroseconds();
    const producing=feed(decoder,id,size,state);
    const observation=await observe(decoder,state,initial);
    await producing;
    if(state.error!=='')throw new Error(state.error);
    await finishReport(decoder,format,size,observation,begin);
}
async function measure(format:string):Promise<void> {
    const resource=resources.info(format==='aac'?'/tone.aac':'/tone.mp3');
    if(resource===null)throw new Error('Missing benchmark resource');
    const decoder=format==='aac'?await openAac({volume:5}):await openMp3({volume:5});
    try {await runMeasured(decoder,format,resource.id,resource.byteLength);}
    finally {await decoder.close();}
}
await measure('mp3');await measure('aac');console.log('metadata-benchmark-complete');
