import {test} from 'node:test';
import assert from 'node:assert/strict';
import {markerPoints} from '../src/chart-markers.mjs';
test('dense targets bounded, preserve endpoints/extremes and original observations',()=>{const points=Array.from({length:30000},(_,i)=>({at:i,value:i}));points[137].value=1e9;points[915].value=-1e9;const before=JSON.stringify(points);const result=markerPoints(points);assert.ok(result.length<=240);assert.equal(result[0],points[0]);assert.equal(result.at(-1),points.at(-1));assert.ok(result.includes(points[137]));assert.ok(result.includes(points[915]));assert.equal(JSON.stringify(points),before);assert.ok(result.every((p,i)=>!i||p.at>result[i-1].at));});
test('small series retains every selectable point',()=>{const points=Array.from({length:20},(_,i)=>({at:i,value:i%2}));assert.equal(markerPoints(points),points);});
