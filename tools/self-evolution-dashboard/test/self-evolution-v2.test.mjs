import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {build} from 'esbuild';
import {dashboardTabs, dashboardTab, archiveUrl} from '../src/self-evolution-v2-navigation.mjs';
import {candidateForest, pollDelay, smokePresentation, smokeChecks, smokeCheckDetail, summary} from '../src/self-evolution-v2-view.mjs';
import {findV2Root} from '../src/self-evolution-v2-server.mjs';
import {legacyArchiveOnly, archivedOversight} from '../src/self-evolution-v2-archive.mjs';

const require = createRequire(import.meta.url);
const bundle = await build({entryPoints: [new URL('../src/self-evolution-v2.jsx', import.meta.url).pathname], bundle: true,
  write: false, format: 'esm', platform: 'node', loader: {'.css': 'empty'},
  plugins: [{name: 'shared-react', setup(builder) {builder.onResolve({filter: /^react$/}, () => ({path: pathToFileURL(require.resolve('react')).href, external: true}));}}]});
const {EvolutionV2View} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const fixture = () => ({schema: 'self-evolution.v2', snapshot_id: 's-one', generated_at: '2026-09-21T03:00:00Z', run: {id: 'portable', status: 'running'},
  tasks: [{id: 't1', state: 'waiting_external', kind: 'evaluate', attempts: 2, max_attempts: 3, failure: {code: 'sensor_missing'}}, {id: 't2', state: 'done'}],
  candidates: [{id: 'root', scope: 'scene-a', status: 'evaluated', proposal: {hypothesis: 'test navigation'}}, {id: 'child', parent_id: 'root', proposal: {hypothesis: 'test navigation', validation: 'paired episodes'}, status: 'proposed'}],
  results: [{candidate_id: 'root', scope: 'scene-a', model: 'deepseek-v4.1-flash', planned: 8, valid: 2, successes: 1, sr: 0.5, infra_failures: 7, unrun: 4, pending: 2}],
  usage: [{provider: 'krill', model: 'gpt-6-astra', input_tokens: 50, cached_input_tokens: null, output_tokens: 20, unknown_requests: 1, cost_cny: null}],
  resources: {reserved_gpu_hours: 2, measured_gpu_hours: null, unknown_gpu_attempts: 1},
  warnings: [{task_id: 't1', code: 'external', message: 'sensor unavailable', action: 'repair renderer'}],
  search: {method: 'thompson_sampling', note: 'priority only'}, events: [{id: 1, at: '2026-09-21T02:59:00Z', type: 'task_failed', task_id: 't1', detail: {error: 'sensor_missing'}}]});

test('v2 presentation separates failure attempts, results, unknown cost and explicit unrun', () => {
  const html = ['overview', 'workers', 'metrics', 'evolution', 'usage'].map(initialTab => renderToStaticMarkup(React.createElement(EvolutionV2View, {snapshot: fixture(), initialTab}))).join('');
  for (const label of ['赛博机神指导下的光荣进化', '基础设施失败尝试', '有效失败', '未运行', 'repair renderer', '50.0%', '缓存输入', 'gpt-6-astra', 'krill', '未知', 'test navigation']) assert(html.includes(label), label);
  assert(!html.includes('72H')); assert(html.includes('Model Integrity')); assert(html.includes('监督与对话'));
  assert.deepEqual(summary(fixture()), {total: 2, finished: 1, blocked: 1, running: 0, knownCost: null, unknownCostRows: 1});
  const noData = renderToStaticMarkup(React.createElement(EvolutionV2View, {snapshot: {schema: 'self-evolution.v2'}, initialTab: 'evolution'}));
  assert(noData.includes('尚未创建候选')); assert(!noData.includes('0.0%')); assert(!noData.includes('NaN'));
});

test('candidate tree preserves orphan and cyclic candidates without recursive loops', () => {
  const forest = candidateForest([{id: 'a', parent_id: 'b'}, {id: 'b', parent_id: 'a'}, {id: 'orphan', parent_id: 'missing'}, {id: 'self', parent_id: 'self'}]);
  const all = [], visit = node => {all.push(node); node.children.forEach(visit);}; forest.forEach(visit);
  assert.deepEqual(all.map(node => node.item.id).sort(), ['a', 'b', 'orphan', 'self']);
  assert(all.some(node => node.cycle)); assert(all.find(node => node.item.id === 'orphan').orphan);
});

test('smoke stage lists each benchmark/model and separates Codex review from benchmark success', () => {
  const snapshot = {...fixture(), stage: {id: 'smoke', label: '基线前冒烟测试'}, smoke_checks: [
    {task_id: 'smoke-qwen', scope: 'r2r@qwen', benchmark: 'R2R', model: 'qwen3.8-flash', candidate_id: 'root',
      state: 'passed', verdict: 'pass', summary: 'Codex 观察到前后画面改变且已停止。', blocks_baseline: false,
      checks: {observation: {status: 'pass', summary: '前后画面已确认'}, model: 'pass', tools: true, action: 'pass', memory: 'pass', evaluator: 'pass', stop_release: 'pass'},
      reviewer: {provider: 'krill', model: 'gpt-6-astra', session_id: 'review-session'},
      evidence: {before: {id: 'before', path: '/private/evidence/before.png'}, after: {id: 'after', path: '/private/evidence/after.png'}, bundle_file: '/private/evidence/bundle.json', review_file: '/private/evidence/review.json'}},
    {task_id: 'smoke-deepseek', scope: 'r2r@deepseek', benchmark: 'R2R', model: 'deepseek-v4.1-flash', state: 'uncertain', verdict: 'uncertain', blocks_baseline: true, summary: '缺少动作回执，证据不足。'},
    {scope: 'ovon@qwen', benchmark: 'OVON', model: 'qwen3.8-flash', state: 'pending', verdict: null, blocks_baseline: true},
  ]};
  const html = renderToStaticMarkup(React.createElement(EvolutionV2View, {snapshot}));
  const panel = html.split('id="smoke"')[1].split('</section>')[0];
  assert(html.includes('v2-smoke-active')); assert(html.includes('当前阶段'));
  assert(html.indexOf('id="smoke"') < html.indexOf('id="tasks"'));
  assert(panel.includes('1 / 3 项通过')); assert.equal((panel.match(/data-smoke-state=/g) || []).length, 3);
  for (const label of ['R2R', 'OVON', 'qwen3.8-flash', 'deepseek-v4.1-flash', '已放行', '等待此项通过', '证据不足', '计划中 · 尚未入表', '前后画面已确认', '主模型接入', '工具调用', '动作执行', '空间记忆', '评测器接入', '停止 / 资源释放', 'review-session', 'gpt-6-astra / krill', '冒烟结果不计入导航成功率']) assert(panel.includes(label), label);
  assert(!panel.includes('50.0%'), 'benchmark score must not be the smoke verdict');
  for (const path of ['/private/evidence/before.png', '/private/evidence/after.png', '/private/evidence/bundle.json', '/private/evidence/review.json']) {
    assert(panel.includes(`<code>${path}</code>`)); assert(!panel.includes(`href="${path}"`)); assert(!panel.includes(`src="${path}"`));
  }
});

test('smoke status renders all lifecycle states, and unknown or missing verdicts never pass', () => {
  const states = ['pending', 'running', 'codex_check', 'passed', 'failed', 'uncertain', 'unavailable'];
  const snapshot = {...fixture(), smoke_checks: states.map((state, index) => ({task_id: 's' + index, benchmark: 'benchmark-' + index, model: 'qwen3.8-flash', state, verdict: state === 'passed' ? 'pass' : null, blocks_baseline: state !== 'passed'}))};
  const html = renderToStaticMarkup(React.createElement(EvolutionV2View, {snapshot}));
  const panel = html.split('id="smoke"')[1].split('</section>')[0];
  for (const state of states) assert(panel.includes(`data-smoke-state="${state}"`), state);
  for (const label of ['待运行', '执行中', 'Codex 正在检查', '通过', '失败', '证据不足', '暂不可用']) assert(panel.includes(label), label);
  const invalid = {smoke_checks: [{state: 'passed'}, {state: 'passed', verdict: 'fail'}, {state: 'future_state', verdict: 'pass'}, {state: 'running', verdict: 'pass'}, null]};
  assert.deepEqual(smokeChecks(invalid).map(item => item.state), ['uncertain', 'uncertain', 'uncertain', 'running']);
  const invalidHtml = renderToStaticMarkup(React.createElement(EvolutionV2View, {snapshot: invalid}));
  assert(invalidHtml.includes('0 / 4 项通过')); assert(!invalidHtml.includes('data-smoke-state="passed"')); assert(!invalidHtml.includes('已放行'));
  const oldHtml = renderToStaticMarkup(React.createElement(EvolutionV2View, {snapshot: fixture()}));
  assert(oldHtml.includes('当前投影尚无冒烟计划或记录；不代表已通过。'));
  assert.deepEqual(smokeCheckDetail({status: 'unknown', summary: 'missing receipt'}), {label: '未确认', summary: 'missing receipt'});
  assert.deepEqual(smokeCheckDetail(false), {label: '失败', summary: null});
  assert.deepEqual(smokeCheckDetail('not_applicable'), {label: '不适用', summary: null});
});

test('paired comparison displays differences only for completed fixed cohorts, with no inferred promotion', () => {
  const snapshot = {...fixture(), comparisons: [
    {scope:'r2r',model:'qwen3.8-flash',baseline_id:'b0',candidate_id:'c1',planned_pairs:8,valid_pairs:8,complete:true,baseline_sr:0.25,candidate_sr:0.5,delta_sr:0.25,promotion:false},
    {scope:'r2r',model:'deepseek-v4.1-flash',baseline_id:'b0',candidate_id:'c2',planned_pairs:8,valid_pairs:2,complete:false,baseline_sr:0.1,candidate_sr:0.99,delta_sr:0.89,promotion:false},
  ]};
  const html = renderToStaticMarkup(React.createElement(EvolutionV2View, {snapshot, initialTab: 'metrics'}));
  const table = html.split('id="comparisons"')[1].split('</section>')[0];
  assert(table.includes('25.0%')); assert(table.includes('50.0%')); assert(table.includes('+25.0'));
  assert(table.includes('配对未完成')); assert(table.includes('未测')); assert.equal((table.match(/未自动晋级/g)||[]).length,2);
  assert(!table.includes('+89.0')); assert(!table.includes('99.0%')); assert(!table.includes('投影已记录晋级'));
});

test('polling slows after completion; it is projection reading, not model monitoring', () => {
  assert.equal(pollDelay({run: {status: 'running'}}), 15000);
  assert.equal(pollDelay({run: {status: 'completed'}}), 60000);
  const source = fs.readFileSync(new URL('../src/self-evolution-v2.jsx', import.meta.url), 'utf8');
  assert.deepEqual([...source.matchAll(/fetch\(['"]([^'"]+)/g)].map(match => match[1]), ['/api/snapshot']);
  assert(source.includes('document.hidden')); assert(source.includes('abort.abort()'));
});

test('actual v2 server entry never imports legacy collectors or starts writers and serves one current projection', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evolution-v2-read-only-'));
  let child;
  try {
    fs.mkdirSync(path.join(root, 'reports'));
    fs.writeFileSync(path.join(root, 'evolution.json'), JSON.stringify({schema: 'self-evolution.v2'}));
    fs.writeFileSync(path.join(root, 'reports/evolution.json'), JSON.stringify(fixture()));
    // Fail the real entry if it imports legacy subsystems. Redirect only the fixture listener.
    const preload = path.join(root, 'test-preload.mjs');
    fs.writeFileSync(preload, `import {registerHooks} from 'node:module'; import net from 'node:net';
      registerHooks({resolve(specifier,context,next){if(/collector|integrity-scheduler|oversight-api|node:child_process/.test(specifier))throw Error('Legacy subsystem loaded: '+specifier);return next(specifier,context);}});
      const listen=net.Server.prototype.listen;net.Server.prototype.listen=function(port,host,callback){return listen.call(this,0,'127.0.0.1',callback);};`);
    const filesBefore = fs.readdirSync(root, {recursive: true}).sort();
    assert.equal(findV2Root({RUN_ROOT: root}), fs.realpathSync(root));
    child = spawn(process.execPath, ['--import', preload, new URL('../src/server.mjs', import.meta.url).pathname], {env: {...process.env, RUN_ROOT: root}, stdio: ['ignore', 'pipe', 'pipe']});
    let errors = ''; child.stderr.on('data', bytes => {errors += bytes;});
    const started = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Server did not start: ' + errors)), 10000);
      let buffer = ''; child.stdout.on('data', bytes => {buffer += bytes; if (buffer.includes('\n')) {clearTimeout(timer); resolve(JSON.parse(buffer.split('\n')[0]));}});
      child.once('exit', code => {clearTimeout(timer); reject(new Error('Server exited ' + code + ': ' + errors));});
    });
    const base = `http://127.0.0.1:${started.port}`;
    for (let i = 0; i < 3; i++) {
      const response = await fetch(base + '/api/snapshot'); assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), fixture()); assert.equal(response.headers.get('x-snapshot-id'), 's-one');
    }
    const health = await (await fetch(base + '/api/health')).json();
    assert.equal(health.read_only, false); assert.equal(health.experiment_data_read_only,true); assert.equal(health.background_model_calls, false); assert.equal(health.authentication, 'none'); assert.equal(health.source_allowlist, false);
    assert.equal((await fetch(base + '/api/oversight/messages', {method: 'POST', body: '{}'})).status, 403);
    assert.equal((await fetch(base + '/api/integrity')).status, 200);
    fs.writeFileSync(path.join(root, 'reports/evolution.json'), JSON.stringify({...fixture(), snapshot_id: 's-two'}));
    assert.equal((await (await fetch(base + '/api/snapshot')).json()).snapshot_id, 's-two');
    fs.writeFileSync(path.join(root, 'reports/evolution.json'), '{');
    assert.equal((await fetch(base + '/api/snapshot')).status, 503);
    assert.equal((await fetch(base + '/api/health')).status, 503);
    assert.deepEqual(fs.readdirSync(root, {recursive: true}).sort(), filesBefore);
    assert.equal(errors, '');
  } finally {
    if (child && child.exitCode == null) {child.kill('SIGTERM'); await once(child, 'exit');}
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('legacy defaults to archive; force archive wins over the explicit interactive compatibility switch', () => {
  assert.equal(legacyArchiveOnly({}), true);
  assert.equal(legacyArchiveOnly({SELF_EVOLUTION_LEGACY_INTERACTIVE: 'true'}), true);
  assert.equal(legacyArchiveOnly({SELF_EVOLUTION_LEGACY_INTERACTIVE: '1'}), false);
  assert.equal(legacyArchiveOnly({SELF_EVOLUTION_LEGACY_INTERACTIVE: '1', SELF_EVOLUTION_ARCHIVE_ONLY: '1'}), true);
});

test('legacy real entry reads saved facts and supervision archive without paid imports or any writes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evolution-legacy-archive-'));
  let child;
  try {
    fs.mkdirSync(path.join(root, 'reports'));
    fs.writeFileSync(path.join(root, 'run.json'), JSON.stringify({run_id: 'historic'}));
    const snapshot = {snapshot_id: 'historic-snapshot', run: {run_id: 'historic'}, generated_at: '2026-09-20T00:00:00Z', usage: {}};
    fs.writeFileSync(path.join(root, 'reports/report_snapshot.json'), JSON.stringify(snapshot));
    fs.writeFileSync(path.join(root, 'reports/oversight_snapshot.json'), JSON.stringify({status: 'running', csrf_token: 'old-token', messages: [{id: 'm1', role: 'assistant', text: 'saved conversation'}]}));
    const preload = path.join(root, 'test-preload.mjs');
    fs.writeFileSync(preload, `import {registerHooks} from 'node:module'; import net from 'node:net';
      registerHooks({resolve(specifier,context,next){if(/collector\\.mjs|integrity-scheduler|oversight-api|node:child_process|node:sqlite/.test(specifier))throw Error('Paid or writable legacy subsystem loaded: '+specifier);return next(specifier,context);}});
      const listen=net.Server.prototype.listen;net.Server.prototype.listen=function(port,host,callback){return listen.call(this,0,'127.0.0.1',()=>{console.log(JSON.stringify({fixture_port:this.address().port}));callback();});};
      net.createConnection=()=>{throw Error('No oversight RPC allowed');};`);
    const filesBefore = fs.readdirSync(root, {recursive: true}).sort();
    const env = {...process.env, RUN_ROOT: root}; delete env.SELF_EVOLUTION_LEGACY_INTERACTIVE; delete env.SELF_EVOLUTION_ARCHIVE_ONLY;
    child = spawn(process.execPath, ['--import', preload, new URL('../src/server.mjs', import.meta.url).pathname], {env, stdio: ['ignore', 'pipe', 'pipe']});
    let errors = ''; child.stderr.on('data', bytes => {errors += bytes;});
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Archive did not start: ' + errors)), 10000);
      let buffer = ''; child.stdout.on('data', bytes => {buffer += bytes; if (buffer.includes('\n')) {clearTimeout(timer); resolve(JSON.parse(buffer.split('\n')[0]).fixture_port);}});
      child.once('exit', code => {clearTimeout(timer); reject(new Error('Archive exited ' + code + ': ' + errors));});
    });
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 3; i++) assert.deepEqual(await (await fetch(base + '/api/snapshot')).json(), snapshot);
    const health = await (await fetch(base + '/api/health')).json();
    assert.equal(health.archive_only, true); assert.equal(health.read_only, true); assert.equal(health.background_model_calls, false); assert.deepEqual(health.interactive_routes, []);
    const oversight = await (await fetch(base + '/api/oversight')).json();
    assert.equal(oversight.read_only, true); assert.equal(oversight.status, 'archived'); assert.equal(oversight.csrf_token, undefined); assert.equal(oversight.messages[0].text, 'saved conversation');
    for (const route of ['/api/oversight/messages', '/api/oversight/control']) assert.equal((await fetch(base + route, {method: 'POST', body: '{}'})).status, 405);
    assert.deepEqual(fs.readdirSync(root, {recursive: true}).sort(), filesBefore);
    assert.equal(errors, '');
    fs.unlinkSync(path.join(root, 'reports/oversight_snapshot.json'));
    assert.deepEqual(archivedOversight(root).messages, []);
  } finally {
    if (child && child.exitCode == null) {child.kill('SIGTERM'); await once(child, 'exit');}
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('archived oversight presentation removes all message and patrol controls', async () => {
  const buildResult = await build({entryPoints: [new URL('../src/oversight-pane.jsx', import.meta.url).pathname], bundle: true,
    write: false, format: 'esm', platform: 'node', loader: {'.css': 'empty'},
    plugins: [{name: 'shared-react', setup(builder) {builder.onResolve({filter: /^react$/}, () => ({path: pathToFileURL(require.resolve('react')).href, external: true}));}}]});
  const {default: Pane} = await import(`data:text/javascript;base64,${Buffer.from(buildResult.outputFiles[0].text).toString('base64')}`);
  const html = renderToStaticMarkup(React.createElement(Pane, {readOnly: true}));
  assert(html.includes('历史监督记录')); assert(html.includes('不会自动调用模型'));
  for (const forbidden of ['<textarea', 'type="submit"', '立即巡检', '恢复自动巡检', '每 30 分钟']) assert(!html.includes(forbidden), forbidden);
});


test('restored navigation routes every familiar tab and old section hashes', () => {
  assert.equal(dashboardTabs.length, 12);
  for (const [id, , label] of dashboardTabs) {
    assert.equal(dashboardTab('#' + id), id);
    const html = renderToStaticMarkup(React.createElement(EvolutionV2View, {snapshot: fixture(), initialTab: id}));
    assert(html.includes(`data-tab="${id}"`));
    assert(html.includes(`aria-label="${label}" aria-current="page"`));
    if (id !== 'overview') assert(!html.includes('id="smoke"'));
    if (id !== 'metrics') assert(!html.includes('id="comparisons"'));
  }
  assert.equal(dashboardTab('#smoke'), 'overview');
  assert.equal(dashboardTab('#tasks'), 'workers');
  assert.equal(dashboardTab('#lineage'), 'evolution');
  assert.equal(dashboardTab('#results'), 'metrics');
  assert.equal(dashboardTab('#not-a-tab'), 'overview');
});

test('projected media, sessions, expense evidence and archive links render on their tabs', () => {
  const snapshot = {...fixture(), dashboard: {
    sessions: [{id:'session-real',task_id:'t1',model:'gpt-6-astra',provider:'krill',effort:'high',status:'running'}],
    media: [{id:'frame',type:'image',url:'/api/media/frame',label:'实际前画面',task_id:'t1'},{id:'video',type:'video',url:'/api/media/video',label:'实际执行视频'}],
    reports:[{id:'report',title:'实际实验报告',url:'/api/reports/report'}], archive_url:'/history/',
    usage_timeline:[{at:'2026-09-21T02:00:00Z',input_tokens:12,output_tokens:3,cost_cny:2}],
    expenses:{components:[{id:'provider',label:'真实 Provider',amount:2,currency:'CNY',basis:'已记录费率',selected:true},{id:'api-reference',label:'独立 API 参考',amount:999,currency:'CNY',selected:false},{id:'gpu',label:'GPU 未定价',amount:null,currency:'CNY'}],unknown_cost_requests:1}
  }};
  const render=initialTab=>renderToStaticMarkup(React.createElement(EvolutionV2View,{snapshot,initialTab}));
  const media=render('demos'); assert(media.includes('src="/api/media/frame"')); assert(media.includes('<video src="/api/media/video"')); assert(!media.includes('sample.mp4'));
  const sessions=render('codex'); assert(sessions.includes('session-real')); assert(sessions.includes('gpt-6-astra')); assert(sessions.includes('high'));
  const expenses=render('expenses'); for (const label of ['累计模型费用曲线','已知人民币费用组成','真实 Provider','已记录费率','GPU 未定价','未知']) assert(expenses.includes(label),label);
  assert(expenses.includes('资源参考 ≈¥2 ')); assert(!expenses.includes('资源参考 ≈¥1,001'));
  assert(render('usage').includes('累计 Token 消耗'));
  const reports=render('reports'); assert(reports.includes('href="/api/reports/report"')); assert(reports.includes('href="/history/"'));
});

test('history link uses the current hostname with the declared archive port', () => {
  assert.equal(archiveUrl({archive_port:8896}, 'http://100.2.3.4:8895'), 'http://100.2.3.4:8896/');
  assert.equal(archiveUrl({archive_url:'/saved-history/',archive_port:8896}, 'http://localhost:8895'), '/saved-history/');
});

test('smoke summary separates declared baselines, later candidates and historical failures', () => {
  const snapshot = {...fixture(), comparisons:[{baseline_id:'b0-current'}],
    candidates:[{id:'b0-current',status:'active'},{id:'next-candidate',status:'active'}],
    smoke_checks:[
      {task_id:'old',scope:'r2r',model:'m',candidate_id:'old-b0',state:'failed',updated_at:'2026-09-21T01:00:00Z'},
      {task_id:'current',scope:'r2r',model:'m',candidate_id:'b0-current',state:'passed',verdict:'pass',updated_at:'2026-09-21T02:00:00Z'},
      {task_id:'candidate',scope:'r2r',model:'m',candidate_id:'next-candidate',state:'unavailable',updated_at:'2026-09-21T03:00:00Z'},
    ]};
  const view=smokePresentation(snapshot);
  assert.deepEqual(view.current.map(x=>x.task_id),['current']);
  assert.deepEqual(view.candidateChecks.map(x=>x.task_id),['candidate']);
  assert.deepEqual(view.history.map(x=>x.task_id),['old']);
  const html=renderToStaticMarkup(React.createElement(EvolutionV2View,{snapshot}));
  for(const label of ['当前声明基线','1 / 1 项通过','其他当前候选的冒烟 · 0 / 1 项通过 · 暂不可用','历史冒烟记录 · 1 条','old','candidate']) assert(html.includes(label),label);
  const withoutBaselines=smokePresentation({...snapshot,comparisons:[]});
  assert.equal(withoutBaselines.current[0].state,'unavailable','latest failed candidate cannot be replaced by earlier passing receipt');
});
