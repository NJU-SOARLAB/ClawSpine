/** Public synthetic fixtures; infrastructure smoke only, never benchmark tools. */
import { deflateSync } from 'node:zlib';
export const name='navigation-smoke-tools';
export const inject=['tools','attachments'];
function crc32(bytes){let c=0xffffffff;for(const b of bytes){c^=b;for(let i=0;i<8;i++)c=(c>>>1)^((c&1)?0xedb88320:0);}return(c^0xffffffff)>>>0;}
function chunk(type,bytes){const t=Buffer.from(type),out=Buffer.alloc(bytes.length+12);out.writeUInt32BE(bytes.length,0);t.copy(out,4);bytes.copy(out,8);out.writeUInt32BE(crc32(Buffer.concat([t,bytes])),8+bytes.length);return out;}
export function syntheticCard(){const size=224,header=Buffer.alloc(13);header.writeUInt32BE(size,0);header.writeUInt32BE(size,4);header[8]=8;header[9]=2;const pixels=Buffer.alloc(size*(1+size*3));for(let y=0;y<size;y++)for(let x=0;x<size;x++){const pos=y*(1+size*3)+1+x*3;pixels[pos]=220;pixels[pos+1]=25;pixels[pos+2]=25;}return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]);}
export function apply(ctx){
  ctx.tools.register({name:'read_smoke_card',description:'Read the public synthetic color card for this infrastructure test.',parameters:{type:'object',properties:{},additionalProperties:false},isConcurrencySafe:()=>true,
    output:{schema:{type:'object',properties:{attachment:{type:'object',additionalProperties:true}},required:['attachment'],additionalProperties:false},render:(_args,value)=>[{type:'text',text:'Observe this synthetic test card.'},{type:'image',attachment:value.attachment}]},
    execute:async()=>({attachment:await ctx.attachments.saveImage({data:syntheticCard(),mediaType:'image/png',name:'public-test-card.png'})})});
  ctx.tools.register({name:'sum_fixture_numbers',description:'Add two integers for the public infrastructure tool test.',parameters:{type:'object',properties:{a:{type:'integer'},b:{type:'integer'}},required:['a','b'],additionalProperties:false},isConcurrencySafe:()=>true,
    output:{schema:{type:'object',properties:{sum:{type:'integer'}},required:['sum'],additionalProperties:false},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},execute:async({a,b})=>({sum:a+b})});
}
