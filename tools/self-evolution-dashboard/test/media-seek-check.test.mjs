import test from 'node:test';
import assert from 'node:assert/strict';
import {seekVideoForCheck} from '../src/dashboard-monitor.mjs';
class Video extends EventTarget {
 duration=.083;videoWidth=640;seeking=false;error=null;time=.05;
 pause(){}
 get currentTime(){return this.time;}
 set currentTime(value){this.time=value;this.dispatchEvent(new Event('seeked'));}
}
test('short cached video seek completion cannot race listener registration',async()=>{
 const v=new Video();const result=await seekVideoForCheck(v);
 assert.equal(result.time,v.duration*.3);assert.equal(result.width,640);
});
test('seek always changes target even when playback reached the old 60 percent target',async()=>{
 const v=new Video();v.duration=10;v.time=6;
 assert.equal((await seekVideoForCheck(v)).time,3);
});
test('invalid duration or decode error fails the check',async()=>{
 const v=new Video();v.duration=Infinity;await assert.rejects(seekVideoForCheck(v),/INVALID_DURATION/);
 const broken=new Video();Object.defineProperty(broken,'currentTime',{get(){return this.time;},set(){this.dispatchEvent(new Event('error'));}});
 await assert.rejects(seekVideoForCheck(broken),/VIDEO_DECODE_ERROR/);
});
