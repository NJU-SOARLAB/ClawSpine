import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { navigationModelRows, navigationRoute, NAVIGATION_MODELS, writeNavigationProfile } from '../model-profile.mjs';
import { nativeCredentialEnvironment, parseSimOptions, snapshotNativeInput } from '../../../../scripts/launch_dsh_sim.mjs';
import { nativeRsiPatch } from '../../../../scripts/rsi/profile.mjs';
import { apply } from '../generation-settings.mjs';
import { createHash } from 'node:crypto';
test('one same provider/catalog/default model per instance; shared generation config',()=>{
  for(const model of NAVIGATION_MODELS){const rows=navigationModelRows({model,memoryConfig:{instance_model:model}});const route=rows.find(r=>r.id==='llm-pi-ai').config.providers[navigationRoute(model).provider];assert.equal(route.models.length,1);assert.equal(route.models[0].id,model);assert.equal(route.reasoning,'off');assert.equal(route.compat.thinkingFormat,'qwen');assert.equal(route.apiKeyEnv,navigationRoute(model).apiKeyEnv);assert.equal(rows.find(r=>r.id==='agent-default-model').config.model,model);assert.equal(rows.find(r=>r.insert).insert.find(r=>r.id==='clawspine-navigation-memory').config.instance_model,model);}
  assert.throws(()=>navigationModelRows({model:NAVIGATION_MODELS[0],memoryConfig:{instance_model:NAVIGATION_MODELS[1]}}));
});
test('explicit secret names isolate final DSH from unrelated provider secrets',()=>{const result=nativeCredentialEnvironment(['BAILIAN_TOKEN_KEY'],{BAILIAN_TOKEN_KEY:'fixture-secret',OPENAI_API_KEY:'unrelated',PATH:'/bin'});assert.deepEqual(result,{BAILIAN_TOKEN_KEY:'fixture-secret'});assert.equal(nativeCredentialEnvironment(undefined,{}),undefined);assert.throws(()=>nativeCredentialEnvironment(['PATH'],{PATH:'/bin'}));assert.throws(()=>nativeCredentialEnvironment(['BAILIAN_TOKEN_KEY'],{}),/Missing/);});
test('generic launcher composition parses paths and native-only credential names',()=>{const args=['--scene-usd','/tmp/scene/room.usd','--scene-id','fixture','--spawn','0,0,0,0','--observer-eye','0,-2,1','--observer-target','0,0,1','--control-mode','whole_body','--agent-mode','native','--native-extra-patch','/tmp/custom.yml','--instructions-file','/tmp/instructions.md','--dsh-credential-env','BAILIAN_TOKEN_KEY'];const cfg=parseSimOptions(args);assert.equal(cfg.nativeExtraPatch,'/tmp/custom.yml');assert.deepEqual(cfg.dshCredentialEnv,['BAILIAN_TOKEN_KEY']);assert.throws(()=>parseSimOptions([...args,'--dsh-credential-env','literal-secret-value']));const patch=nativeRsiPatch({runDir:'/tmp/run',workspace:'/tmp/ws',backendPort:23456,actorTokenFile:'/tmp/actor',instructionsPath:'INSTANCE_INSTRUCTIONS.md'});assert.match(patch,/INSTANCE_INSTRUCTIONS\.md/);});
test('extra artifacts are sealed and provenance includes content digest',()=>{const root=mkdtempSync(join(tmpdir(),'navigation-profile-'));try{const source=join(root,'source');writeFileSync(source,'public instructions');const receipt=snapshotNativeInput(source,join(root,'copy'));assert.equal(receipt.sha256.length,64);writeFileSync(source,'changed');assert.equal(readFileSync(receipt.path,'utf8'),'public instructions');assert.throws(()=>snapshotNativeInput(source,receipt.path));const profile=writeNavigationProfile({directory:join(root,'profile'),model:NAVIGATION_MODELS[0]});const settings=JSON.parse(readFileSync(profile.settingsPath));assert.equal(settings.privilegedInfo,false);assert.equal(settings.observations.thirdPerson,false);assert.equal(settings.allowSimulationRestart,false);assert.equal(settings.asyncSimulation,true);assert(profile.launcherArgs.includes('--no-inherit-providers'));assert(!JSON.stringify(profile).includes('fixture-secret'));}finally{rmSync(root,{recursive:true});}});
test('native request settings preserve route and write temperature through public waterfall',async()=>{let hook;apply({on:(name,fn)=>{assert.equal(name,'agent/request');hook=fn;}},{temperature:0,reasoningEffort:'off',maxTokens:8192});const old=Object.freeze({provider:'bailian-token-plan',model:NAVIGATION_MODELS[0]});const next=await hook({turn:1,step:1},async()=>old);assert.deepEqual(next,{...old,temperature:0,reasoningEffort:'off',maxTokens:8192});assert.equal(old.temperature,undefined);});

test('both model profiles bind the same frozen practical Sonic navigation configuration',()=>{
  const root=mkdtempSync(join(tmpdir(),'navigation-practical-'));
  try {
    const profiles=NAVIGATION_MODELS.map((model,index)=>writeNavigationProfile({directory:join(root,String(index)),model}));
    for(const profile of profiles){
      const index=profile.launcherArgs.indexOf('--navigation-config');
      assert(index>=0);
      assert.equal(profile.launcherArgs[index+1],profile.navigationConfig.path);
      const bytes=readFileSync(profile.navigationConfig.path);
      assert.equal(createHash('sha256').update(bytes).digest('hex'),profile.navigationConfig.sha256);
      assert.deepEqual(JSON.parse(bytes),{minWalkSpeedMps:.20,stopDistanceM:.10,stopHeadingRad:.20,positionToleranceM:.20,headingToleranceRad:.35});
    }
    assert.equal(profiles[0].navigationConfig.sha256,profiles[1].navigationConfig.sha256);
  } finally {rmSync(root,{recursive:true});}
});
