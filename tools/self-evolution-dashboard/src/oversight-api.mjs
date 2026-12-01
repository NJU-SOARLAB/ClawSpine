import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {randomBytes,timingSafeEqual} from 'node:crypto';

const allowed=new Set(['/api/oversight','/api/oversight/messages','/api/oversight/control']);
export function rpc(socketPath,method,params={}){
  return new Promise((resolve,reject)=>{
    const socket=net.createConnection(socketPath);let data='';
    socket.setTimeout(10000,()=>socket.destroy(new Error('监督服务响应超时')));
    socket.on('error',reject);
    socket.on('connect',()=>socket.write(JSON.stringify({method,params})+'\n'));
    socket.on('data',chunk=>{data+=chunk;if(Buffer.byteLength(data)>2_000_000)return socket.destroy(new Error('监督输出过大'));if(data.includes('\n')){socket.end();try{const value=JSON.parse(data.split('\n')[0]);value.ok?resolve(value.result):reject(new Error(value.error||'监督请求失败'));}catch(error){reject(error);}}});
    socket.on('end',()=>{if(!data.includes('\n'))reject(new Error('监督连接中断'));});
  });
}
export function sameOrigin(req,token){
  try{
    const origin=new URL(req.headers.origin),supplied=req.headers['x-oversight-token'];
    return ['http:','https:'].includes(origin.protocol)&&origin.host===req.headers.host
      &&req.headers['sec-fetch-site']!=='cross-site'&&typeof supplied==='string'
      &&Buffer.byteLength(supplied)===Buffer.byteLength(token)&&timingSafeEqual(Buffer.from(supplied),Buffer.from(token));
  }catch{return false;}
}
async function body(req){
  if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))throw Object.assign(new Error('仅接受 JSON 消息'),{status:415});
  let text='';for await(const chunk of req){text+=chunk;if(Buffer.byteLength(text)>64000)throw Object.assign(new Error('消息过长'),{status:413});}
  try{return JSON.parse(text);}catch{throw Object.assign(new Error('消息格式错误'),{status:400});}
}
export function createOversightApi(root,{transport=rpc}={}){
  const token=randomBytes(24).toString('hex');
  return async function handle(req,res,url){
    if(!allowed.has(url.pathname))return false;
    const send=(code,value)=>{res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
    let config;try{config=JSON.parse(fs.readFileSync(path.join(root,'control/oversight/config.json'),'utf8'));}catch{send(503,{error:'运行监督尚未配置'});return true;}
    try{
      if(url.pathname==='/api/oversight'&&['GET','HEAD'].includes(req.method)){
        const snapshot=await transport(config.socket_path,'snapshot',{before:url.searchParams.get('before')});
        send(200,{...snapshot,csrf_token:token,service_connected:true});return true;
      }
      if(req.method!=='POST'||url.pathname==='/api/oversight'){send(405,{error:'不支持的操作'});return true;}
      if(!sameOrigin(req,token)){send(403,{error:'请刷新页面后从当前看板发送消息'});return true;}
      const value=await body(req);
      if(url.pathname.endsWith('/messages')){
        if(typeof value.text!=='string'||!value.text.trim()||value.text.length>10000||typeof value.id!=='string'||!/^[A-Za-z0-9_-]{8,100}$/.test(value.id)){
          send(400,{error:'请输入1至10000字的消息'});return true;
        }
        send(202,await transport(config.socket_path,'message',{id:value.id,text:value.text}));
      }else{
        if(!['check_now','pause','resume'].includes(value.action)){send(400,{error:'未知巡检操作'});return true;}
        send(202,await transport(config.socket_path,'control',{action:value.action}));
      }
    }catch(error){send(error.status||503,{error:['ECONNREFUSED','ENOENT'].includes(error.code)?'监督服务暂未连接，消息未提交；请稍后重试':String(error.message).slice(0,500)});}
    return true;
  };
}
