import assert from "node:assert/strict";
import { readFileSync, writeFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { chromium } from "playwright";
import { connectDshWeb, dshWebUrlFromOutput } from "../../scripts/dsh/web-auth.mjs";
import { verifyNavigationPose } from "../../scripts/validation/verify_navigation_result.mjs";
import { readLiveMissionReceipt } from "../../scripts/ai/read_live_mission_receipt.mjs";

function verifyOrderedPerception(receipt) {
  const calls=receipt.robotToolCalls;
  let previousMotionResultSeq=receipt.navigation.invocationSeq;
  const checks=[];
  for(const motion of calls.filter(x=>x.name==="walk"||x.name==="turn")){
    const perception=["read_camera","read_depth","read_pose"].map(name=>{
      const reading=calls.filter(x=>x.name===name&&x.callSeq>previousMotionResultSeq
        &&x.resultSeq>x.callSeq&&x.resultSeq<motion.callSeq&&!x.isError).at(-1);
      assert.ok(reading,`${motion.name} requires a successful ${name} after the prior motion and before this motion`);
      return {name,callId:reading.callId,resultSeq:reading.resultSeq};
    });
    checks.push({motionCallId:motion.callId,motionName:motion.name,perception});
    previousMotionResultSeq=motion.resultSeq;
  }
  assert.ok(checks.length>0,"at least one physical motion must have ordered perception evidence");
  return checks;
}

const mainRepo = fileURLToPath(new URL("../../", import.meta.url));
const usage="Usage: node test/live-llm-isaac.mjs --run-dir PATH --state-dir PATH [--goal 0.5,0,30]";
if(process.argv.length===3&&process.argv[2]==="--help"){console.log(usage);process.exit(0);}
const flags = new Map();
assert.equal((process.argv.length-2)%2,0,usage);
for (let i=2;i<process.argv.length;i+=2) {
  const flag=process.argv[i],value=process.argv[i+1];
  assert.ok(["--run-dir","--state-dir","--goal"].includes(flag)&&!flags.has(flag),usage);
  assert.ok(typeof value==="string"&&value.trim().length>0&&!value.startsWith("--"),usage);
  flags.set(flag,value);
}
assert.ok(flags.has("--run-dir")&&flags.has("--state-dir"),usage);
const goalParts=(flags.get("--goal")??"0.5,0,30").split(",");
assert.ok(goalParts.length===3&&goalParts.every(x=>x.trim().length>0),"--goal requires x,y,turn");
const [goalX,goalY,goalTurn]=goalParts.map(Number);
assert.ok([goalX,goalY,goalTurn].every(Number.isFinite)&&goalX>0&&goalX<=1&&goalY===0&&Math.abs(goalTurn)<=90,
  "this short acceptance supports forward distance (0,1] m, y=0, and relative turn within90degrees");
const expectedGoal={x:goalX,y:goalY,turn:goalTurn};
const runDir = resolve(flags.get("--run-dir"));
const stateDir = resolve(flags.get("--state-dir"));
assert.ok(statSync(runDir).isDirectory(),"--run-dir must identify an existing launch directory");
assert.ok(statSync(stateDir).isDirectory(),"--state-dir must identify the owning AI state directory");
const missionPath = join(stateDir,"state/missions.json");
const run = JSON.parse(readFileSync(join(runDir,"run.json"),"utf8"));
assert.equal(run.profile,"clawspine-g1-ai","the acceptance harness requires the real-AI profile");
assert.ok(typeof run.dshHome==="string"&&resolve(run.dshHome)===join(stateDir,"dsh-home"),
  "--state-dir does not match this run's recorded DSH home");
assert.ok(Number.isSafeInteger(run.rosDomainId)&&run.rosDomainId>=0&&run.rosDomainId<=232,
  "run.json must record the isolated ROS domain");
assert.equal(run.status,"running","the owning launcher must still be running");
assert.equal(run.stage,"interactive","wait for the owning launcher to reach the interactive stage");
// Older run.json versions record only the domain. Match the owning launcher's
// inherited network settings/defaults instead of silently selecting another
// discovery mode. Newer callers may record this explicit network observation.
const recordedNetwork=run.rosNetwork??run.observations?.rosNetwork;
const rosNetwork={
  rosDomainId:run.rosDomainId,
  rosLocalhostOnly:String(recordedNetwork?.rosLocalhostOnly??process.env.ROS_LOCALHOST_ONLY??"1"),
  rmwImplementation:recordedNetwork?.rmwImplementation??process.env.RMW_IMPLEMENTATION??"rmw_fastrtps_cpp",
};
assert.ok(["0","1"].includes(rosNetwork.rosLocalhostOnly),"ROS_LOCALHOST_ONLY must be 0 or 1");
assert.ok(typeof rosNetwork.rmwImplementation==="string"&&/^rmw_[A-Za-z0-9_]+$/u.test(rosNetwork.rmwImplementation),
  "RMW_IMPLEMENTATION must name a ROS middleware implementation");
const loginUrl = dshWebUrlFromOutput(readFileSync(join(runDir,"dsh.log"),"utf8"));
assert.ok(loginUrl, "real DSH login URL is not ready");
const connection = await connectDshWeb(loginUrl);
let requestNumber=0;
async function rpc(method) {
  const response=await connection.fetch(`/clawspine-ui/${method}`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({type:"client-request",rpcId:`live-check-${++requestNumber}`,method,payload:{}})});
  assert.equal(response.status,200,`${method} transport failed`);
  const json=await response.json();assert.equal(json.result.ok,true,`${method} rejected`);return json.result.value;
}
async function ready() {
  const [directory,robots]=await Promise.all([rpc("agents/list"),rpc("robots/list")]);
  assert.equal(directory.runtimeAvailable,true);
  const intended=["mission-operator","mission-agent","hr-safeguard","hr-maintenance","hr-navigation","vision-observer"].sort();
  assert.deepEqual(directory.agents.map(x=>x.pluginId).sort(),intended,"real-AI roster must exclude the scripted validation driver");
  const robot=robots.robots.find(x=>x.robotId==="g1-unit-01");
  assert.ok(robot?.synchronized);assert.equal(robot.safety?.state,"ACTIVE");
  assert.equal(robot.resourceLocks.length,0);assert.equal(robot.rosTopics.length,7);
  assert.ok(robot.rosTopics.every(x=>x.status==="healthy"),"critical ROS topics must be healthy");
  return {directory,robot};
}
async function eventually(action,timeoutMs=120000) {
  let failure;const deadline=Date.now()+timeoutMs;
  while(Date.now()<deadline){try{return await action();}catch(error){failure=error;}await new Promise(r=>setTimeout(r,250));}
  throw failure??Error("deadline elapsed");
}
function operations(){
  try{
    const journal=JSON.parse(readFileSync(missionPath,"utf8"));
    assert.equal(journal.format,"clawspine-mission-journal","unexpected Mission Store format");
    assert.equal(journal.version,1,"unsupported Mission Store version");
    assert.ok(Array.isArray(journal.operations),"Mission Store operations are unavailable");
    return journal.operations;
  }catch(error){if(error.code==="ENOENT")return [];throw error;}
}
async function odometry(name) {
  const output=join(runDir,name);
  await new Promise((done,fail)=>{
    const child=spawn("/bin/bash",["-c",'source /opt/ros/humble/setup.bash && exec /usr/bin/python3 "$@"',"ros-observation",join(mainRepo,"scripts/validation/ros_probe.py"),"sample-odom","--timeout","12","--output",output],{env:{...process.env,ROS_DOMAIN_ID:String(rosNetwork.rosDomainId),ROS_LOCALHOST_ONLY:rosNetwork.rosLocalhostOnly,RMW_IMPLEMENTATION:rosNetwork.rmwImplementation},stdio:["ignore","ignore","pipe"]});
    let error="";child.stderr.on("data",x=>error+=x);child.once("error",fail);child.once("close",code=>code===0?done():fail(Error(`odometry probe failed (${code}): ${error.slice(-300)}`)));
  });return JSON.parse(readFileSync(output,"utf8")).pose;
}

const browser=await chromium.launch({headless:true,executablePath:process.env.CLAWSPINE_BROWSER_EXECUTABLE??"/usr/bin/google-chrome"});
const context=await browser.newContext({viewport:{width:1600,height:1000}});
const page=await context.newPage();page.setDefaultTimeout(30000);
const pageErrors=[];page.on("pageerror",e=>pageErrors.push(e.message));
let missionRunId;
try {
  await eventually(ready);
  await page.goto(loginUrl,{waitUntil:"domcontentloaded"});
  const welcome=page.getByRole("button",{name:/^(Continue|继续)$/u});
  await welcome.waitFor({state:"visible",timeout:5000}).then(()=>welcome.click()).catch(()=>{});
  const robots=page.locator('[aria-label="ClawSpine robots and Agents"]');
  await robots.getByRole("button",{name:"Mission Operator",exact:true}).click();
  const editor=page.locator('[role="textbox"][contenteditable="true"]');await editor.waitFor();
  await page.locator('[data-clawspine-managed-model="true"]').getByText("deepseek-flash",{exact:true}).waitFor();
  const tile=page.locator('[data-clawspine-robot-tile]');
  await tile.getByText("MODEL",{exact:true}).waitFor();await tile.getByText(/29\/29 joints driven/u).waitFor();
  const initial=await eventually(ready);
  writeFileSync(join(runDir,"live-llm-ready.json"),JSON.stringify({ok:true,rosNetwork,agents:initial.directory.agents.map(x=>({pluginId:x.pluginId,sessionId:x.sessionId})),safety:initial.robot.safety},null,2));
  const knownMissionRunIds=new Set(operations().filter(x=>x.kind==="create").map(x=>x.input.missionRunId));
  const initialPose=await odometry("live-llm-odom-before.json");
  const command=`现在开始执行且仅执行一个短距离导航验收任务：以机器人开始执行时的身体坐标系为基准，先向前行走${goalX.toFixed(2)}米、横向位移0米，再原地向${goalTurn<0?"右":"左"}相对转动${Math.abs(goalTurn)}度，最后停止。先由Mission Agent取得Safeguard允许，再交给Navigation HR。每次运动前读取当前相机、深度、位姿；任何安全拒绝、工具失败或超时均停止并如实报告，不重试、不追加移动。只依据真实工具结果报告完成和最终位姿。最终位姿直接使用read_pose返回的原始世界坐标与yaw，不要求转换坐标系。`;
  await editor.fill(command);await page.getByRole("button",{name:/^(Send message|发送消息)$/u}).click();
  console.log("Submitted natural-language Mission through the native browser composer.");
  const deadline=Date.now()+300000;
  let terminal;
  while(Date.now()<deadline){
    // Retention compaction can remove earlier journal operations. Run identity,
    // unlike an array offset, remains valid across atomic snapshot replacement.
    const entries=operations();
    const created=entries.filter(x=>x.kind==="create"&&x.input.robotId==="g1-unit-01"
      &&!knownMissionRunIds.has(x.input.missionRunId));
    assert.ok(created.length<=1,"more than one new Mission was admitted during the single-task acceptance run");
    missionRunId??=created[0]?.input.missionRunId;
    if(missionRunId){terminal=entries.filter(x=>x.kind==="update"&&x.input.missionRunId===missionRunId&&["completed","failed","blocked"].includes(x.input.state)).at(-1);if(terminal)break;}
    await new Promise(r=>setTimeout(r,250));
  }
  assert.ok(terminal,"real Mission did not reach a terminal within300s");
  console.log(JSON.stringify({missionRunId,state:terminal.input.state,summary:terminal.input.summary}));
  assert.equal(terminal.input.state,"completed","real Mission failed or was blocked");
  const finalPose=await odometry("live-llm-odom-after.json");
  const receipt=await eventually(()=>readLiveMissionReceipt({dshHome:run.dshHome,missionRunId}),15000);
  const perceptionChecks=verifyOrderedPerception(receipt);
  const motion=verifyNavigationPose({initialPose,finalPose,canonicalPose:receipt.navigation.finalPose,expected:expectedGoal});
  const final=await eventually(ready,15000);
  await page.getByRole("tab",{name:/^(Trajectory|轨迹)$/u}).click();
  await page.getByText("submit_mission",{exact:false}).first().waitFor();
  await page.screenshot({path:join(runDir,"real-llm-trajectory.png"),fullPage:true});
  await robots.getByRole("button",{name:"Navigation HR",exact:true}).click();
  await page.getByRole("tab",{name:/^(Trajectory|轨迹)$/u}).click();
  await page.getByText("navigation_complete",{exact:false}).first().waitFor();
  await page.screenshot({path:join(runDir,"real-navigation-trajectory.png"),fullPage:true});
  assert.deepEqual(pageErrors,[],"browser errors during actual model task");
  const result={protocol:"clawspine.real-llm-isaac.v1",ok:true,model:"deepseek-flash",requestedGoal:expectedGoal,rosNetwork,missionRunId,completedAt:new Date().toISOString(),receipt,perceptionChecks,motion,safety:final.robot.safety,pageErrors};
  writeFileSync(join(runDir,"live-llm-result.json"),JSON.stringify(result,null,2),{mode:0o600});
  console.log(JSON.stringify({ok:true,missionRunId,motion,modelRequests:receipt.agents.map(x=>({plugin:x.pluginId,count:x.modelRequestCount}))}));
} catch(error) {
  await page.screenshot({path:join(runDir,"real-llm-failure.png"),fullPage:true}).catch(()=>{});
  writeFileSync(join(runDir,"live-llm-result.json"),JSON.stringify({protocol:"clawspine.real-llm-isaac.v1",ok:false,requestedGoal:expectedGoal,missionRunId,error:String(error),pageErrors,body:await page.locator("body").innerText().catch(()=>"")},null,2),{mode:0o600});
  console.error(String(error));process.exitCode=1;
} finally {await context.close();await browser.close();}
