import test from 'node:test';import assert from 'node:assert/strict';import {apply} from '../modules/route-notes.mjs';
test('state is bounded and cannot cross sessions',async()=>{
 let tool;apply({tools:{register:t=>tool=t}},{maxEntries:2});
 for(const text of ['one','two','three'])await tool.execute({operation:'record',text},{agent:{session:{id:'a'}}});
 const get=async id=>(await tool.execute({operation:'read'},{sessionId:id})).notes;
 assert.deepEqual(await get('a'),['two','three']);assert.deepEqual(await get('b'),[]);
 await tool.execute({operation:'clear'},{sessionId:'a'});assert.deepEqual(await get('a'),[]);
});
test('native DSH output is a canonical value rendered separately',async()=>{
 let tool;apply({tools:{register:t=>tool=t}});
 const args={operation:'record',text:'Observed doorway'},value=await tool.execute(args,{sessionId:'one'});
 assert.equal(typeof tool.output.render,'function');
 assert.deepEqual(tool.output.schema.required,['notes','source','not_goal_verdict']);
 assert.deepEqual(JSON.parse(tool.output.render(args,value)[0].text),value);
 assert.equal(value.content,undefined);
});
