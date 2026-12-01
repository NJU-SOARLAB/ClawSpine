/** Public actor-written state only. No environment access, scores or actions. */
export const name='navigation-route-notes';
export const inject=['tools'];
export function apply(ctx,config={}){
 const sessions=new Map(),maximum=config.maxEntries??12;
 ctx.tools.register({name:'route_notes',description:'Read or update observed route progress. Notes are hypotheses, not evaluator truth.',
  parameters:{type:'object',properties:{operation:{type:'string',enum:['read','record','clear']},text:{type:'string'}},required:['operation']},
  output:{schema:{type:'object',properties:{notes:{type:'array',items:{type:'string'}},source:{type:'string'},not_goal_verdict:{type:'boolean'}},required:['notes','source','not_goal_verdict'],additionalProperties:false},
   render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
  isConcurrencySafe:()=>false,
  execute:async(args,exec)=>{
   const session=exec.agent?.session?.id??exec.sessionId??exec.session?.id;
   if(!session)throw Error('SESSION_ID_REQUIRED');
   const notes=sessions.get(session)??[];
   if(args.operation==='clear')notes.length=0;
   if(args.operation==='record'){
    if(typeof args.text!=='string'||!args.text.trim())throw Error('OBSERVATION_TEXT_REQUIRED');
    notes.push(args.text.slice(0,1200));if(notes.length>maximum)notes.splice(0,notes.length-maximum);
   }
   sessions.set(session,notes);
   return {notes:[...notes],source:'actor_public_observations',not_goal_verdict:true};
  }});
}
