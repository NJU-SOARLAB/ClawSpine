import {chromium} from 'playwright';
const browser=await chromium.launch({executablePath:'/home/user/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',headless:true,args:['--no-sandbox']});const page=await browser.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.stack));page.on('console',m=>{if(m.type()==='error')errors.push(m.text())});
await page.goto('http://198.51.100.76:8895',{waitUntil:'networkidle'});
for(const name of ['开发任务对照','指标与模型','进化谱系','任务与资源','任务 Demo','Codex执行记录','报告与同步']){
 try{await page.getByRole('button',{name,exact:true}).click({timeout:2000});await page.locator('main h1').waitFor({timeout:2000});console.log(name,'ok');}catch(e){console.log(name,'failed',e.message,errors);break;}
}
await browser.close();
