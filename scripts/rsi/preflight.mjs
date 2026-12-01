#!/usr/bin/env node
/** Separate read-only native model/vision/Code Mode connection check. */
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createNativeRobotSession } from './native-session.mjs';
import { connectArenaDsh } from '../arena/dsh-client.mjs';

const runDir = resolve(process.argv[2]);
const state = JSON.parse(await readFile(join(runDir, 'run.json'), 'utf8'));
const session = await createNativeRobotSession({ launchUrl: state.webUrl, workspace: state.workspace, reasoningEffort: 'low' });
const client = await connectArenaDsh(state.webUrl);
const result = { purpose: 'read-only-native-infrastructure-preflight-not-task', ...session, passed: false, error: null };
const prompt = '这是独立的只读环境连通检查，不是机器人任务。请直接调用read_pose、read_camera、read_third_person，并调用run_code通过tools.read_pose({})再次读取姿态。不要移动机器人，不要调用执行/停止工具，不要创建或修改文件。只报告这些入口是否返回了观测与图片。';
let snapshot;
try {
  const receipt = await client.prompt(session.sessionId, prompt);
  const deadline = Date.now() + 150000;
  while (Date.now() < deadline) {
    snapshot = await client.snapshot(session.sessionId, { maxMessages: 500 });
    const events = snapshot.records.map(row => row.event).filter(Boolean);
    const user = events.find(event => event.type === 'user/message' && event.data?.source?.rpcId === receipt.requestId);
    if (user && events.some(event => event.type === 'turn/end' && event.seq > user.seq)) {
      const calls = events.filter(event => event.type === 'tool/call').map(event => event.data.name);
      const nested = events.filter(event => event.type === 'tool/ptc-dispatch').map(event => event.data.name);
      const images = events.filter(event => event.type === 'tool/result').flatMap(event => event.data?.message?.content ?? [])
        .flatMap(block => block.content ?? []).filter(block => block.type === 'image').length;
      Object.assign(result, { rootCalls: calls, nestedCalls: nested, returnedImages: images,
        passed: ['read_pose', 'read_camera', 'read_third_person', 'run_code'].every(name => calls.includes(name))
          && nested.includes('read_pose') && images >= 2 });
      break;
    }
    await delay(500);
  }
  const events = (await readFile(join(runDir, 'physical/events.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
  result.physicalAdmissions = events.filter(event => event.event === 'execution-admitted').length;
  result.passed &&= result.physicalAdmissions === 0;
} catch (error) { result.error = String(error.message).replace(/https?:\/\/[^\s"']+/g, '[private-url]'); }
finally {
  if (!result.passed) await client.cancel(session.sessionId).catch(() => {});
  client.close();
  await writeFile(join(runDir, 'native-preflight.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  if (snapshot) await writeFile(join(runDir, 'native-preflight-follow.json'), JSON.stringify(snapshot) + '\n', { mode: 0o600, flag: 'wx' });
}
console.log(JSON.stringify(result));
if (!result.passed) process.exitCode = 1;
