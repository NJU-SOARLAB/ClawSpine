import test from 'node:test';
import assert from 'node:assert/strict';
import {timeDomain,maximumValue,lineSegments} from '../src/expense-chart-view.mjs';

test('large time/value series preserve exact extrema without argument expansion',()=>{
 const start=Date.parse('2026-09-27T00:00:00Z');
 const times=Array.from({length:300000},(_,i)=>start+i*1000);times[123]=null;
 assert.deepEqual(timeDomain(times),[start,start+299999000]);
 const values=Array.from({length:300000},(_,i)=>i===150000?900000:-i);
 assert.equal(maximumValue(values),900000);assert.equal(values.length,300000);
});
test('time fallback, single-point padding and value floor remain unchanged',()=>{
 assert.deepEqual(timeDomain(['bad'],{start_at:1000,end_at:9000}),[1000,9000]);
 assert.deepEqual(timeDomain(['bad']),[0,1]);
 assert.deepEqual(timeDomain([5000]),[-25000,35000]);
 assert.equal(maximumValue([],1),1);assert.equal(maximumValue([-4,-2],1),1);
 assert.equal(maximumValue([2,7],10),10);
});
test('large curves keep original observations and null/basis discontinuities',()=>{
 const points=Array.from({length:150000},(_,i)=>({at:1000+i,value:i,segment:i<75000?'a':'b'}));
 points[50000].value=null;
 const segments=lineSegments(points);
 assert.equal(segments.length,3);assert.equal(segments.reduce((n,s)=>n+s.length,0),149999);
 assert.equal(segments[0].at(-1).value,49999);assert.equal(segments[1][0].value,50001);assert.equal(segments[2][0].value,75000);
});
