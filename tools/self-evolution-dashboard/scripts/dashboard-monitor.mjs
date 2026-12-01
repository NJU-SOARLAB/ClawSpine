import {parseArgs} from 'node:util';
import {checkDashboardApi,checkDashboardBrowser,saveMonitorResult} from '../src/dashboard-monitor.mjs';
const {values}=parseArgs({options:{'base-url':{type:'string'},'output-dir':{type:'string'},browser:{type:'boolean',default:false},'chromium-path':{type:'string'},screenshots:{type:'string'},serve:{type:'boolean',default:false},'api-interval':{type:'string',default:'120'},'browser-interval':{type:'string',default:'900'}}});
if(!values['base-url']||!values['output-dir'])throw new Error('Explicit --base-url and --output-dir required');
const base=new URL(values['base-url']);if(!['http:','https:'].includes(base.protocol)||base.username||base.password)throw new Error('Invalid dashboard origin');
let stopped=false,lastBrowser=0;process.on('SIGTERM',()=>{stopped=true;});process.on('SIGINT',()=>{stopped=true;});
const apiInterval=Number(values['api-interval']),browserInterval=Number(values['browser-interval']);if(apiInterval<30||browserInterval<60)throw new Error('Polling interval too short');
async function cycle(){
 const results=[await checkDashboardApi(base)];
 if(values.browser&&(!values.serve||Date.now()-lastBrowser>=browserInterval*1000)){lastBrowser=Date.now();try{results.push(await checkDashboardBrowser(base,{executablePath:values['chromium-path'],screenshotDirectory:values.screenshots}));}catch(error){results.push({kind:'browser',checked_at:new Date().toISOString(),status:'failed',checks:[{id:'browser_launch',status:'fail',reason:String(error.message).slice(0,200)}],model_calls:0,mutations:0});}}
 for(const result of results){const saved=saveMonitorResult(values['output-dir'],result);if(!values.serve||saved.incident_changed)console.log(JSON.stringify({kind:saved.kind,status:saved.status,checks:saved.checks.length,incident:saved.incident,incident_changed:saved.incident_changed,model_calls:0,mutations:0}));}
 if(!values.serve&&results.some(r=>r.status==='failed'))process.exitCode=1;
}
do{await cycle();if(values.serve&&!stopped)for(let elapsed=0;elapsed<apiInterval&&!stopped;elapsed++)await new Promise(resolve=>setTimeout(resolve,1000));}while(values.serve&&!stopped);
