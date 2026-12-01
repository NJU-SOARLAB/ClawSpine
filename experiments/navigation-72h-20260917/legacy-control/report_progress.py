#!/usr/bin/env python3
"""Deterministic four-hour reporting. No LLM calls; user identity only."""
from pathlib import Path
from datetime import datetime, timezone, timedelta
from zoneinfo import ZoneInfo
import argparse, fcntl, hashlib, html, json, subprocess, time, re, sys

sys.path.insert(0,str(Path(__file__).resolve().parent))
from usage_report_projection import render_usage_pricing, render_expenses

ROOT=Path(__file__).resolve().parents[1]
DOC='OOuRdNbNKoMJjbxP6gOcWrvTnlc'
URL='https://example.feishu.cn/wiki/PJlywwEU3iya2YkIDBfcdd4QnXc'
CLI='/home/user/.local/bin/lark-cli'
OUT=ROOT/'reports/outbox'

def read(path,default):
    try:return json.loads(path.read_text())
    except FileNotFoundError:return default

def save(path,value):
    path.parent.mkdir(parents=True,exist_ok=True)
    temp=path.with_suffix(path.suffix+'.tmp')
    temp.write_text(json.dumps(value,ensure_ascii=False,indent=2)+'\n');temp.replace(path)

def call(args,body=None):
    p=subprocess.run([CLI,'docs',*args,'--profile','soarlab','--as','user','--doc',DOC],input=body,text=True,capture_output=True,timeout=90)
    if p.returncode:raise RuntimeError(f'lark-cli user-identity operation failed (exit {p.returncode})')
    d=json.loads(p.stdout)
    if not d.get('ok') or d.get('identity')!='user':raise RuntimeError('User-identity operation failed')
    return d

def e(v):return html.escape(str(v),quote=True)
def instant(v):
    """ISO instants on Python 3.10 too. Naive inputs are rejected, never host-local."""
    if not isinstance(v,str):raise ValueError('timestamp must be an ISO string with timezone')
    text=v.strip()
    if text.endswith('Z'):text=text[:-1]+'+00:00'
    parsed=datetime.fromisoformat(text)
    if parsed.tzinfo is None:raise ValueError('timestamp requires an explicit timezone')
    return parsed.astimezone(timezone.utc)

def local(v):return instant(v).astimezone(ZoneInfo('Asia/Shanghai')).strftime('%Y-%m-%d %H:%M:%S CST')
def shown(v):return '待测 / unavailable' if v is None else str(v)

def table(headers,rows):
    return '<table><thead><tr>'+''.join('<th>'+e(x)+'</th>' for x in headers)+'</tr></thead><tbody>'+''.join('<tr>'+''.join('<td>'+e(shown(x))+'</td>' for x in row)+'</tr>' for row in rows)+'</tbody></table>'

def render_development(dev):
    """Same public development snapshot as Dashboard; never score/reaggregate it."""
    if not dev or dev.get('cohort')!='development_authoring' or dev.get('scored') is not False:return []
    parts=['<h3>开发任务对照（未纳入正式基线）</h3>',
      f'<p>开发快照：{e(dev.get("snapshot_id"))}。{e(dev.get("counts",{}).get("terminal_task_trials",0))} 次实际开发任务运行已有终态回执，含重复情景和候选对照；不占用正式 B0 分母，不汇总异质任务的整体成功率。</p>']
    for group in dev.get('groups',[])[:12]:
        if not group.get('rows'):continue
        parts.append('<h4>'+e(group.get('title'))+'</h4><p>'+e(group.get('condition'))+'</p>')
        rows=[]
        for row in group['rows'][:64]:
            metrics=row.get('metrics',{});usage=row.get('usage',{})
            if group.get('kind')=='goat':outcome=f'{shown(metrics.get("successful_subgoals"))}/{shown(metrics.get("full_subgoal_denominator"))} 子目标成功；完整序列成功={shown(metrics.get("full_sequence_success"))}'
            elif group.get('kind')=='eqa':outcome='未回答' if metrics.get('answered') is False else '回答准确率='+shown(metrics.get('answer_accuracy'))
            else:outcome='到达目标' if metrics.get('success') is True else '未到达目标' if metrics.get('success') is False else '结果待核验'
            triplet=' / '.join(format(metrics[k],'.4g') if isinstance(metrics.get(k),(int,float)) else shown(None) for k in ['spl','ndtw','ne','path_length'])
            rows.append([f'{row.get("model")} / {row.get("arm")} / {row.get("suite")}',f'{row.get("status")}；{outcome}',triplet,row.get('primitive_steps'),usage.get('known_tokens'),f'{shown(usage.get("unknown_requests"))} / {shown(usage.get("requests"))}'])
        parts.append(table(['模型 / 提示词 / 任务','运行终态与结果','SPL / nDTW / NE(m) / 路径(m)','步数','已观测 native tokens','usage 缺失 / 请求'],rows))
        source=group.get('source',{})
        parts.append('<p>来源：<code>'+e(source.get('path'))+'</code>；SHA256：<code>'+e(source.get('sha256'))+'</code>。候选决策：'+e(group.get('decision') or '未晋级')+'。</p>')
    active=dev.get('in_progress',[])
    if active:parts.append(table(['开发任务线','计划','回执状态','调度状态（不代表任务成功）'],[[p.get('title'),p.get('planned'),p.get('status'),'；'.join(f'{j.get("job_id")}: {j.get("scheduler_status")}' for j in p.get('jobs',[]))] for p in active]))
    parts.append('<p>以上 tokens 为已观测 native 生成量；缺失 usage 不作零值，不含表外 memory/embedding，也不再次计入总台账。单开发情景结果不证明总体涨分或满足正式 H/E 门槛。</p>')
    return parts

def render_connections(snap):
    """Read the already-masked versioned public facts; never rescore source data."""
    parts=[];resources=snap.get('resources',{})
    if resources:
        parts.extend(['<h3>作业与资源</h3>',table(['登记作业','运行中','排队','终态','已观测 GPUh','GPUh 未知作业'],
          [[resources.get(k) for k in ['registered_jobs','running_jobs','queued_jobs','terminal_jobs','observed_gpu_hours','gpu_hours_unknown_jobs']]]),
          '<p>调度 SUCCEEDED 不代表任务成功；缺失运行时长与未知硬件保留为空。正式任务结果仅取准入评分回执。</p>'])
    candidates=snap.get('candidates',[])
    if candidates:
        parts.extend(['<h3>候选与决策</h3>',table(['候选','父候选','假设','决策','提示词 SHA256'],
          [[c.get('candidate_id'),c.get('parent_candidate_id'),c.get('hypothesis'),c.get('decision'),c.get('prompt_hash')] for c in candidates[:16]])])
    media=snap.get('media_status',{})
    if media:
        parts.append('<p>媒体：原始视频 '+e(shown(media.get('original_video_count')))+'；索引片段 '+e(shown(media.get('indexed_count')))+'。观察帧延时片段仅代表离散观测，不能作为连续录像或任务成功证据。详见同源看板媒体缺口。</p>')
    return parts

def reporting_counts(progress):
    """Use the authoritative baseline projection; never borrow aggregate counts."""
    baseline=progress.get('b0') or {}
    return {'b0_planned':baseline.get('planned',progress.get('planned_b0')),
            'b0_admitted':baseline.get('admitted'),'b0_completed':baseline.get('completed'),
            'b0_not_run':progress.get('not_run'),
            **{'aggregate_'+key:progress.get(key) for key in ('admitted','completed','valid','infra_failures')}}

def verify_reporting_counts(content,progress):
    # Previously published/frozen payloads retain their legacy key names. New
    # payloads explicitly separate baseline inventory and all-candidate activity.
    expected=reporting_counts(progress) if 'b0_admitted=' in content else {
        key:progress.get(key) for key in ('planned_b0','admitted','completed','valid','infra_failures','not_run')}
    for key,value in expected.items():
        pattern=r'(?<![A-Za-z0-9_])'+re.escape(f'{key}={value}')+r'(?=；|;|\s|[。<]|$)'
        if not re.search(pattern,content):
            raise RuntimeError('Readback count mismatch: '+key)

def fallback(run):
    return {'schema_version':1,'snapshot_id':'initial-'+run['plan_sha256'][:12], 'generated_at':datetime.now(timezone.utc).isoformat(),
      'run':run,'progress':{'planned_b0':228,'admitted':0,'completed':0,'valid':0,'infra_failures':0,'not_run':228,'b0':{'planned':228,'admitted':0,'completed':0}},
      'models':[{'model':x,'admitted':0,'completed':0,'success_rate':None,'total_tokens':None} for x in run['models']],
      'usage':{'known_total_tokens':None,'coverage':None,'outer_codex_usage':'unavailable'},
      'notes':read(ROOT/'reports/status_notes.json',[]),'suite_metrics':[],'candidates':[],'workers':[],'demos':[]}

def render_blocker_closeout(snap):
    """Render only the snapshot-bound shared projection; never read a current ledger into a historical report."""
    c=snap.get('baseline_family',{}).get('closeout')
    if not c:return '<p>此快照未包含阻塞项处置台账；历史未准入数不代表当前排队数。</p>'
    fields=[('原计划覆盖','original_planned'),('原始未执行','original_unexecuted'),('待处理','pending'),('正在修复','active_repair'),('已执行（处置）','resolved_executed'),('启动前失败（历史）','failed_before_admission'),('失败终止','failed_terminal'),('本轮跳过','skipped_this_round'),('活跃待处理','active_backlog')]
    return '<h3>原计划阻塞项处置</h3>'+table([x[0] for x in fields],[[c.get(x[1]) for x in fields]])+'<p>'+e('已核验处置 '+str(c.get('validated_dispositions'))+'/50；'+('已闭合' if c.get('closed') else '尚未证明全部闭合')+'。'+c.get('notice',''))+'</p><p>'+e('用户完整请求：'+('主线程记录完成' if c.get('request_complete') else '尚未记录完成')+'；'+str(c.get('remaining_acceptance') or ''))+'</p><p>'+e(str(c.get('source',{}).get('path'))+' · '+str(c.get('at'))+' · SHA256 '+str(c.get('source',{}).get('sha256')))+'</p>'+''.join('<p>'+e(str(o.get('status'))+' · '+str(o.get('at'))+' · '+o.get('source',{}).get('path','')+'；DEV证据，不证明正式基线完成或当前GPU活跃。')+'</p>' for o in c.get('operations',[]))+table(['原单元','模型','处置','原因','公开证据'],[[r.get('original_id'),r.get('model'),r.get('status'),r.get('reason'),'; '.join(str(v.get('path'))+' #'+str(v.get('sha256')) for v in r.get('evidence',[]))] for r in c.get('rows',[])])

def render_dashboard_connection(dashboard):
    """Describe selected public connection metadata; never dump arbitrary config."""
    listeners=dashboard.get('listeners') or [
        {'bind_ip':ip,'port':dashboard.get('port',8895)}
        for ip in dashboard.get('bind_ips', [dashboard.get('bind_ip')]) if ip]
    binds='；'.join(f"{x.get('bind_ip')}:{x.get('port',8895)}" for x in listeners)
    auth={'none':'免登录'}.get(dashboard.get('authentication'),'登录配置待核验')
    restriction=dashboard.get('source_restrictions')
    sources='无来源限制' if restriction is False else '启用来源限制' if restriction is True else '来源限制待核验'
    wildcard=any(x.get('bind_ip') in ('0.0.0.0','::') for x in listeners)
    scope='通配监听所有对应接口' if wildcard else '按列出的地址监听'
    links='；'.join(f'<a href="{e(u)}">{e(u)}</a>' for u in dashboard.get('urls',[]) if not wildcard)
    return '<p>只读看板（当前连接配置）：'+e(f'{binds or "监听地址待核验"}；{auth}；{sources}；{scope}')+('；'+links if links else '')+'。通配地址不是客户端访问地址；远程可达性须另行验证。</p>'


def render_navigation_lessons():
    """Bounded public addendum, independent of rolling notes and private artifacts."""
    return ('<h3>现行操作补充：导航并行经验（2026-09-18，非历史成绩）</h3>'
            '<p>不同suite与G1 memory/render/observation组件独立推进；仅完整native G1 formal mission汇合真实memory工具、RGB及合法observation/evaluator证据。'
            '保留原48 G1/228 B0分母；外层krill/gpt-6-astra/medium；看板0.0.0.0:8895、免登录且无来源限制。'
            '无影本地可做纯unit/schema/docs检查，实际DSH/仿真/模型或机器人准入与评测计算经md-ak。</p>'
            '<p>可复用文档：<code>src/ClawSpine/docs/benchmarks/navigation-operations-lessons-20260918.md</code>；'
            '每轮操作入口：<code>control/operations-policy.md</code>。</p>')


def render_operations(snap):
    """Render saved snapshot only; no future status file or wall-clock backfill."""
    o=snap.get('operations') or {}
    try: stale=o.get('availability')!='available' or (instant(snap['generated_at'])-instant(o['updated_at'])).total_seconds()>o.get('stale_after_seconds',180)
    except (ValueError,TypeError,KeyError): stale=True
    parts=['<h3>运行状态（快照时点）</h3><p>'+e(o.get('summary',{}).get('headline') or '状态来源不可用')+(' · 待核验；保留最近异常' if stale else '')+'</p>']
    for i in o.get('incidents',[]):
        if i.get('active') and i.get('requires_external_action') and i.get('status')=='NEEDS_EXTERNAL' and i.get('requested_owner') and i.get('requested_action') and i.get('evidence'):
            parts.append('<p><strong>需要外部协助：'+e(i.get('title'))+'</strong> · '+e(i.get('impact'))+'；请 '+e(i['requested_owner'])+'：'+e(i['requested_action'])+'；最近观测 '+e(i.get('last_seen_at'))+(' · 待核验' if stale or i.get('retained_unverified') else '')+'</p>')
        elif i.get('active'):
            parts.append('<p>Codex 处理中：'+e(i.get('title'))+'；下一步 '+e(i.get('next_action'))+'</p>')
    for i in o.get('history',[])[-3:]:
        parts.append('<p>历史 '+e(i.get('status'))+'：'+e(i.get('title'))+' · '+e(i.get('last_seen_at'))+'</p>')
    parts.append('<p>来源：'+e(o.get('source','reports/operations-status.json'))+' · '+e(o.get('updated_at'))+'；作业终态或故障恢复不代表评分成功。</p>')
    return ''.join(parts)


def render(slot,run,snap,delivery=None):
    marker=f'{run["run_id"]} / T+{slot*4:02d}h'
    progress=snap.get('progress',{});usage=snap.get('usage',{});counts=reporting_counts(progress)
    # Operational connection details are current; experiment state is snapshot-as-of.
    run={**run,**snap.get('run',{})}
    source=read(ROOT/'capture/source-manifest.json',{})
    current_dashboard=read(ROOT/'reports/report_snapshot.json',{}).get('run',{}).get('dashboard') or run['dashboard']
    parts=[f'<h2>{e(marker)}</h2>',f'<p>快照：{e(snap["snapshot_id"])}。生成时间：{e(local(snap["generated_at"]))}。</p>',
      f'<p>实验开始：{e(local(run["t0"]))}；截止：{e(local(run["deadline"]))}。原阶段声明（可能早于当前运行记录）：{e(run["phase"])}。状态：{e(run["status"])}。</p>',
      '<p>方案：<a href="https://example.feishu.cn/wiki/XmNdw6RS6ihImmkgCy4cb08FnWh">已确认完整任务计划（含 Mermaid）</a>。',
      f'方案 SHA256：<code>{e(run["plan_sha256"])}</code>。</p>',
      render_dashboard_connection(current_dashboard),
      f'<p>独立 workspace：<code>{e(str(ROOT))}</code>。Foundation commit：<code>{e(source.get("base_commit","待记录"))}</code>；源码快照：<code>{e(source.get("archive_sha256","待封存"))}</code>。上限 8 张 GPU、576 GPUh、72 小时。</p>',
      render_operations(snap),
      render_blocker_closeout(snap),
      table(['正式B0计划','B0已准入','B0已完成','B0原始未准入（非活跃队列）'],[[counts[k] for k in ['b0_planned','b0_admitted','b0_completed','b0_not_run']]]),
      table(['所有候选已准入','所有候选已完成','所有候选有效结果','所有候选基础设施失败'],[[counts[k] for k in ['aggregate_admitted','aggregate_completed','aggregate_valid','aggregate_infra_failures']]]),
      table(['主模型','所有候选已准入','所有候选已完成','分项成功率','分项相对B0百分点','token'],[[m.get(k) for k in ['model','admitted','completed','success_rate','baseline_delta_pp','total_tokens']] for m in snap.get('models',[])]),
      f'<p>可计量 token 总量：{e(shown(usage.get("known_total_tokens")))}；usage 覆盖率：{e(shown(usage.get("coverage")))}；外层 Codex 用量：{e(shown(usage.get("outer_codex_usage")))}。未测、缺失与零值分开；开发试跑与正式成绩分开。</p>']
    if delivery:
        parts.insert(2,'<p>'+e(('延迟补发。' if delivery['delayed'] else '')+
          f"计划时点：{local(delivery['scheduled_cutoff'])}；事实截至：{local(snap['generated_at'])}；本次提交：{local(delivery['prepared_at'])}。"+
          '采用计划时点之前保存的最新快照；快照之后的结果不作为该时点事实。')+'</p>')
        count_text='；'.join(f'{k}={value}' for k,value in counts.items())
        parts.insert(3,'<p>核验计数（B0与所有候选分列）：'+e(count_text)+'；development_terminal='+e(snap.get('development',{}).get('counts',{}).get('terminal_task_trials','unknown'))+'。</p>')
    if not usage.get('accounting_version'):
        # Keep historical evidence immutable, but don't endorse a known-bad total.
        parts=[p.replace(e(shown(usage.get('known_total_tokens'))),'待校正（旧快照累计会话口径）') if p.startswith('<p>可计量 token 总量') else p for p in parts]
        parts.append('<p>用量说明：本历史快照早于会话累计用量修正；原始值保留在同名本地快照，仅作原始记录，不视为正确总量。实时看板使用版本化修正口径；前台用量仍为未知/部分。</p>')
    else:
        parts.append('<p>用量口径版本：'+e(usage['accounting_version'])+'。</p>')
    parts.extend(render_expenses(snap))
    parts.extend(render_usage_pricing(snap))
    condition=run.get('benchmark_condition',{})
    if condition:parts.append('<p>评价条件：'+e(condition.get('condition_id'))+'；official_equivalence='+e(condition.get('official_equivalence'))+'。</p>')
    parts.extend(render_development(snap.get('development')))
    parts.extend(render_connections(snap))
    for note in snap.get('notes',[])[-4:]:
        parts.append(f'<p><b>{e(note.get("title","进度"))}</b> {e(note.get("body",""))}</p>')
        if note.get('next_steps'):parts.append('<p>下一步：'+e('；'.join(note['next_steps']))+'。</p>')
    parts.append(render_navigation_lessons())
    active_rows=[r for r in snap.get('suite_metrics',[]) if r.get('admitted',0)>0 or slot==18]
    if active_rows:
        # Snapshot is the public, holdout-masked projection produced by collector.
        parts.append(table(['Benchmark','模型','候选','split','计划','有效','SR','SPL','NE','nDTW','EQA'],[[r.get(k) for k in ['suite','model','candidate_id','split','planned','valid','success_rate','spl','ne','ndtw','eqa_accuracy']] for r in active_rows]))
    if slot==18:parts.append('<p>已到 T72：本轮周期汇报结束。最终完整审计报表按同源数据发布；未完成项保留原分母，不能把预算截止解释为实验全部达标。</p>')
    return marker,''.join(parts)

def cutoff_for(slot,run):
    # User-specified nominal cutoffs for the two missed slots (T0 carries seconds).
    if slot in (1,2):return instant('2026-09-17T22:30:00Z' if slot==1 else '2026-09-18T02:30:00Z')
    return instant(run['t0'])+timedelta(hours=slot*4)


def select_snapshot(slot,run):
    cutoff=cutoff_for(slot,run)
    saved=OUT/f'slot-{slot:02d}.snapshot.json'
    candidates=[]
    for path in [saved,ROOT/'reports/report_snapshot.json',*sorted((ROOT/'reports/snapshots').glob('*.json'))]:
        try:
            snap=read(path,{})
            if not snap.get('snapshot_id') or snap.get('run',{}).get('run_id')!=run['run_id']:continue
            stamp=instant(snap['generated_at'])
            if stamp<=cutoff:candidates.append((stamp,path,snap))
        except (ValueError,KeyError,json.JSONDecodeError):continue
    if not candidates:raise RuntimeError('No saved snapshot at/before the reporting cutoff; current facts will not be backdated')
    _,path,snap=max(candidates,key=lambda row:(row[0],str(row[1])))
    delivery={'schema_version':2,'scheduled_cutoff':cutoff.isoformat(),'snapshot_as_of':snap['generated_at'],
      'snapshot_source':str(path.relative_to(ROOT)),'prepared_at':datetime.now(timezone.utc).isoformat(),
      'delayed':datetime.now(timezone.utc)>cutoff+timedelta(minutes=5)}
    return snap,delivery


def restore_sync():
    receipts=[]
    for path in OUT.glob('slot-*.receipt.json'):
        row=read(path,{})
        if row.get('status')=='synced' and row.get('identity')=='user':receipts.append(row)
    if not receipts:return
    latest=max(receipts,key=lambda row:row['slot'])
    value={'status':'synced','last_synced_at':latest['synced_at'],'last_snapshot_id':latest['snapshot_id'],
      'last_slot':latest['slot'],'document_url':URL,'error':None,
      'verified_slots':sorted(row['slot'] for row in receipts)}
    if read(ROOT/'reports/sync_status.json',{})!=value:save(ROOT/'reports/sync_status.json',value)


def fetch_slot(marker):
    result=call(['+fetch','--scope','keyword','--keyword',marker,'--context-after','2','--detail','full'])
    doc=result['data']['document']
    # Match heading text, not the fragment keyword attribute (which echoes input).
    headings=re.findall(r'<h[1-9]\b[^>]*>(.*?)</h[1-9]>',doc.get('content',''),flags=re.S)
    hits=[h for h in headings if html.unescape(re.sub('<[^>]*>','',h))==marker]
    if len(hits)>1:raise RuntimeError('Duplicate slot headings already exist; append refused')
    if hits:
        ident=re.search(r'<h[1-9]\b[^>]*\bid="([^"]+)"[^>]*>'+re.escape(hits[0]),doc['content'])
        if ident:
            result=call(['+fetch','--scope','section','--start-block-id',ident[1],'--detail','full'])
            doc=result['data']['document']
    return result,doc,bool(hits)


def publish(slot):
    run=read(ROOT/'run.json',{});OUT.mkdir(exist_ok=True)
    receipt_path=OUT/f'slot-{slot:02d}.receipt.json'
    old=read(receipt_path,{})
    if old.get('status')=='synced':restore_sync();return old
    marker=f'{run["run_id"]} / T+{slot*4:02d}h'
    fetched,doc,exists=fetch_slot(marker)
    save(OUT/f'slot-{slot:02d}.before.json',fetched)
    snapshot_path=OUT/f'slot-{slot:02d}.snapshot.json'
    payload_path=OUT/f'slot-{slot:02d}.xml'
    delivery_path=OUT/f'slot-{slot:02d}.delivery.json'
    if exists:
        # Reconcile the snapshot actually on the document, never a new retry snapshot.
        match=re.search(r'(?:snapshot-[a-f0-9]+|initial-[a-f0-9]+)',doc.get('content',''))
        if not match:raise RuntimeError('Existing slot has no recognizable snapshot ID; append refused')
        sid=match[0]
        snap=next((x for x in [read(snapshot_path,{}),read(ROOT/'reports/snapshots'/f'{sid}.json',{})] if x.get('snapshot_id')==sid),None)
        if not snap:raise RuntimeError('Existing slot snapshot is unavailable locally; append refused')
        body=payload_path.read_text() if payload_path.exists() else None
        delivery=read(delivery_path,{})
    else:
        snap,delivery=select_snapshot(slot,run)
        marker,body=render(slot,run,snap,delivery)
        # Freeze once across uncertain writes; no retry overwrite of provenance.
        if snapshot_path.exists() and payload_path.exists() and delivery_path.exists():
            snap=read(snapshot_path,{})
            delivery=read(delivery_path,{})
            if instant(snap['generated_at'])>cutoff_for(slot,run):raise RuntimeError('Frozen retry snapshot exceeds cutoff; manual reconciliation required')
            body=payload_path.read_text()
        else:
            save(snapshot_path,snap);save(delivery_path,delivery);payload_path.write_text(body)
        result=call(['+update','--command','append','--revision-id',str(doc['revision_id']),'--content','-'],body)
        save(OUT/f'slot-{slot:02d}.write.json',result)
        if result.get('data',{}).get('result')!='success':raise RuntimeError('Document import did not report full success')
        fetched,doc,exists=fetch_slot(marker)
    save(OUT/f'slot-{slot:02d}.readback.json',fetched)
    content=html.unescape(re.sub('<[^>]*>','',doc.get('content','')))
    if not exists or snap['snapshot_id'] not in content:raise RuntimeError('Readback slot/snapshot mismatch')
    if delivery:
        verify_reporting_counts(content,snap.get('progress',{}))
    receipt={'schema_version':2,'status':'synced','run_id':run['run_id'],'slot':slot,'snapshot_id':snap['snapshot_id'],
      'snapshot_as_of':snap['generated_at'],'scheduled_cutoff':cutoff_for(slot,run).isoformat(),
      'payload_sha256':hashlib.sha256(body.encode()).hexdigest() if body else None,'revision_id':doc['revision_id'],
      'identity':'user','synced_at':datetime.now(timezone.utc).isoformat(),'document_url':URL,
      'readback_verified':True,'readback_sha256':hashlib.sha256(doc['content'].encode()).hexdigest(),
      'counts':snap.get('progress'),'recovered_existing':bool(exists and not body)}
    save(receipt_path,receipt);restore_sync()
    return receipt

def main():
    parser=argparse.ArgumentParser();parser.add_argument('--slot',type=int);parser.add_argument('--due',action='store_true');args=parser.parse_args()
    lock=(ROOT/'control/report.lock').open('a')
    try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    except BlockingIOError:return
    run=read(ROOT/'run.json',{});elapsed=(datetime.now(timezone.utc)-instant(run['t0'])).total_seconds()
    due=min(18,max(0,int(elapsed//14400)))
    slots=[args.slot] if args.slot is not None else range(due+1)
    for slot in slots:
        if slot not in range(19):raise ValueError('slot out of range')
        if read(OUT/f'slot-{slot:02d}.receipt.json',{}).get('status')=='synced':
            restore_sync();continue
        state=read(OUT/f'slot-{slot:02d}.retry.json',{})
        if args.due and time.time()<state.get('next_attempt_epoch',0):continue
        try:
            receipt=publish(slot);print(json.dumps(receipt,ensure_ascii=False))
        except Exception as ex:
            count=state.get('attempts',0)+1
            save(OUT/f'slot-{slot:02d}.retry.json',{'attempts':count,'next_attempt_epoch':time.time()+min(3600,60*2**min(count,6)),'error':str(ex)[:300]})
            save(ROOT/'reports/sync_status.json',{'status':'pending_retry','document_url':URL,'slot':slot,'error':str(ex)[:300]})
            print(json.dumps({'status':'pending_retry','slot':slot,'attempts':count,'error':str(ex)[:300]}),file=sys.stderr)
            return 1
    restore_sync()
    if due==18 and read(OUT/'slot-18.receipt.json',{}).get('status')=='synced':
        unit=read(ROOT/'control/report-unit.json',{}).get('timer')
        if unit:subprocess.run(['systemctl','--user','disable','--now',unit],capture_output=True,timeout=20)

if __name__=='__main__':sys.exit(main() or 0)
