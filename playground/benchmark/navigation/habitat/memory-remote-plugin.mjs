/** Native memory tools backed by one fixed-instance private prefix service. */
import { HabitatClient } from './plugin.mjs';
export const name='clawspine-habitat-prefix-memory';
export const inject=['tools','attachments'];
export function apply(ctx,config){
 const rpc=new HabitatClient({socketPath:config.socketPath,timeoutMs:180000});
 ctx.effect(async()=>{
  const description=await rpc.request('describe');
  if(description.identity.instance_model!==config.model||description.identity.episode_id!==config.unitId)throw new Error('MEMORY_IDENTITY_MISMATCH');
  const service={ingestHabitatObservation:(observation,options)=>rpc.request('ingest',{observation},options)};
  ctx.provide('clawspineNavigationMemory',service);
  for(const spec of description.tools){
   if(!['search_objects','search_views','inspect_evidence','search_timeline'].includes(spec.name))throw new Error('MEMORY_UNEXPECTED_TOOL');
   const parameters=structuredClone(spec.input_schema);parameters.properties.snapshot_version={type:'integer',minimum:1};
   ctx.tools.register({name:spec.name,description:spec.description+' Returns only observed-prefix evidence; never a goal verdict.',parameters,timeoutMs:180000,isConcurrencySafe:()=>false,
    execute:async(args,exec)=>{
     const {snapshot_version,...arguments_}=args;
     const result=await rpc.request('query',{tool:spec.name,arguments:arguments_,...(snapshot_version===undefined?{}:{snapshot_version})},exec);
     const images=[];
     for(const frame of result.images)images.push(await ctx.attachments.saveImage({data:Buffer.from(frame.data_base64,'base64'),mediaType:frame.media_type,name:frame.name}));
     return {canonical:result.canonical,images};
    },output:{schema:{type:'object',properties:{canonical:{type:'object',additionalProperties:true},images:{type:'array',items:{type:'object',additionalProperties:true}}},required:['canonical','images'],additionalProperties:false},render:(_args,result)=>[{type:'text',text:JSON.stringify(result.canonical)},...result.images.map(attachment=>({type:'image',attachment}))]}});
  }
 },'authenticated prefix-memory service');
}
