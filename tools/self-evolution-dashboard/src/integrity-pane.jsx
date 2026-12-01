import React, {useEffect, useState} from 'react';
import './integrity-pane.css';
import {currentIntegrityEpoch} from './integrity-summary.mjs';

const labels = {VERIFIED:'已验证', PROBATIONARY:'待复查', SUSPECT:'异常待复核', QUARANTINED:'已隔离', UNKNOWN:'证据不足', OBSERVING:'持续观测', WARNING:'计量提示', WAITING:'等待观测'};
const dimensions = {UNKNOWN:'证据不足', VERIFIED:'已验证', SUSPECT:'可疑', FAILED:'失败', STABLE:'稳定', CHANGED:'已变化', ANOMALOUS:'异常', WARNING:'计量提示', NOT_TESTED:'本次未覆盖', pass:'通过', fail:'未通过', unavailable:'未完成'};
const checkLabels = {NOT_RUN:'尚未执行', QUEUED:'已进入控制器队列', INCONCLUSIVE:'检测结束，证据不足', FAILED:'检测失败', RUNNING:'检测进行中', INTERRUPTED:'检测中断，可手动重试', RETRY_PENDING:'等待重试', COMPLETED:'检测已完成'};
const probeLabels = {models:'模型列表', liveness:'服务可用性', identity:'身份响应', glitch_fingerprint:'指纹一致性', token_delta:'Token 计量', echo_rewrite:'内容改写', stream_integrity:'流式响应', context_canary:'上下文完整性'};
const issueLabels = {INVALID_COUNTER:'用量字段包含无效值', CACHE_EXCEEDS_INPUT:'缓存量大于输入量', REASONING_EXCEEDS_OUTPUT:'推理量大于输出量', TOTAL_MISMATCH:'总量与输入、输出之和不一致'};
const capabilityLabels = {'code-trace':'代码执行推演', 'dependency-reasoning':'任务依赖推理', 'tool-contract':'工具调用协议'};
const diagnosticLabels = {CREDENTIAL_UNAVAILABLE:'当前检测凭据不可读取', CONTROLLER_PROFILE_NOT_PUBLISHED:'负责人尚未发布可用的模型配置', CHECK_WORKER_EXITED:'检测进程已退出，请重新提交检测', INTEGRITY_CONTROLLER_ENQUEUE_FAILED:'检测任务未能进入控制器队列', AIG_HTTP_503:'AIG 检测服务暂不可用', INTEGRITY_CHECK_FAILED:'检测未能完成，请检查检测服务与路由连接', INTEGRITY_MONITOR_CONFIG_INVALID:'定期检测配置无效', INTEGRITY_MONITOR_ENQUEUE_FAILED:'定期检测任务未能进入控制器队列', INTEGRITY_MONITOR_NOT_PUBLISHED:'控制器尚未发布定期检测状态', INTEGRITY_MONITOR_UNREADABLE:'定期检测状态暂不可读取'};
const enqueueReasonLabels = {CONTROLLER_COMMAND_TIMEOUT:'控制器未及时响应', CONTROLLER_COMMAND_UNAVAILABLE:'控制器启动程序不可用', CONTROLLER_COMMAND_DENIED:'控制器启动程序没有执行权限', CONTROLLER_MODULE_UNAVAILABLE:'控制器所在目录或模块配置失效', CONTROLLER_COMMAND_FAILED:'控制器命令执行失败'};
const monitorLabels = {DISABLED:'定期检测未开启', IDLE:'等待首次检测', SCHEDULED:'定期检测已启用', WAITING_ACTIVITY:'等待新的模型响应', QUEUED:'定期检测已排队', RUNNING:'定期检测进行中', WAITING_EXTERNAL:'等待检测返回', ERROR:'定期检测异常', STOPPED:'定期检测已停止', PAUSED_DEPLOYMENT:'等待部署完成', STALE:'控制器状态未更新', UNAVAILABLE:'尚无定期检测状态'};
const taskLabels = {queued:'已排队', running:'进行中', waiting_external:'等待返回', completed:'已完成', done:'已完成', failed:'失败', unavailable:'未完成', cancelled:'已取消'};
const number = value => typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('zh-CN') : '未报告';
const compactNumber = value => typeof value === 'number' && Number.isFinite(value) ? new Intl.NumberFormat('zh-CN', {notation:'compact', maximumFractionDigits:1}).format(value) : '未报告';
const date = value => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN', {hour12:false}) : '尚无记录';
const time = value => value ? new Date(value).toLocaleTimeString('zh-CN', {hour12:false, hour:'2-digit', minute:'2-digit'}) : '—';
const percent = value => typeof value === 'number' && Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : '未报告';
const diagnostic = value => diagnosticLabels[value] || value;
export function integritySubmissionError(value) {
  const message=diagnosticLabels[value?.error] ? diagnostic(value.error) : '提交检测失败';
  const reason=enqueueReasonLabels[value?.diagnostic?.reason];
  return reason ? `${message}：${reason}` : message;
}
function PeriodicMonitor({monitor:m, compact=false}) {
  if (!m) return null;
  const active=m.enabled && ['IDLE','SCHEDULED','WAITING_ACTIVITY','QUEUED','RUNNING','WAITING_EXTERNAL'].includes(m.status);
  const interval=Number.isFinite(m.interval_seconds) && m.interval_seconds > 0 ? m.interval_seconds % 60 === 0 ? `${number(m.interval_seconds / 60)} 分钟` : `${number(m.interval_seconds)} 秒` : '间隔未报告';
  const status=monitorLabels[m.status] || monitorLabels.UNAVAILABLE;
  if (compact) return <p className="integrity-live-summary"><i className={active ? 'active' : ''}/>{status}{m.enabled ? ` · Quick / AIG · ${interval}` : ''}</p>;
  return <section className="panel integrity-periodic" aria-label="持续模型检测">
    <div className="section-head"><div><div className="eyebrow">PERIODIC MODEL CHECKS</div><h3>持续模型检测</h3><p className="subtle">控制器按间隔执行 Quick：ModelTrace 指纹 + AIG 服务检查。</p></div><span className={'integrity-state '+(m.status === 'ERROR' ? 'FAILED' : active ? 'OBSERVING' : '')}>{status}</span></div>
    <div className="integrity-route-card">
      <div><span>检测周期</span><strong>{m.enabled ? `每 ${interval}` : '未开启'}</strong><small>Quick / AIG{m.profile ? ` · ${m.profile}` : ''}</small></div>
      <div><span>最近提交检测</span><strong className="integrity-date">{date(m.last_check_at)}</strong><small>{taskLabels[m.last_task_state] || '尚无任务记录'}</small></div>
      <div><span>下次检测时间</span><strong className="integrity-date">{m.enabled && m.next_due_at ? date(m.next_due_at) : '等待控制器安排'}</strong><small>{m.status === 'WAITING_ACTIVITY' ? '到期后等待新的模型响应' : m.status === 'STALE' ? '控制器恢复后更新' : '与手动检测共用队列'}</small></div>
      <div><span>最近调度更新</span><strong className="integrity-date">{date(m.checked_at)}</strong><small>{m.status === 'STALE' ? '暂不能确认持续检测运行中' : '页面每 5 秒读取状态'}</small></div>
    </div>
    {m.error && <p className="integrity-alert" role="status">{diagnosticLabels[m.error] ? diagnostic(m.error) : '控制器暂未能完成定期检测，请检查检测任务状态。'}</p>}
    <p className="footnote">独立探针会实际调用模型，费用单独记录。Token 计量不能证明模型能力正常；检测结论对应实际采样的路由与时点。</p>
  </section>;
}
function State({value}) { return <span className={'integrity-state ' + (value || 'UNKNOWN')}>{labels[value] || dimensions[value] || checkLabels[value] || value || '证据不足'}</span>; }
function displayEpoch(epoch, live) {
  if (!live || !epoch) return epoch;
  let value = epoch.display_policy ? {...epoch, integrity_state:epoch.display_policy.integrity_state, serving_integrity_status:epoch.display_policy.serving_integrity_status, aig_policy:epoch.display_policy} : epoch;
  if(epoch.modeltrace_match?.status==='VERIFIED')value={...value,identity_status:'VERIFIED',integrity_state:value.serving_integrity_status==='FAILED'?'QUARANTINED':value.serving_integrity_status==='VERIFIED'&&value.provenance_status!=='ANOMALOUS'?'VERIFIED':'PROBATIONARY'};
  if (epoch.check_status === 'INCONCLUSIVE' || epoch.last_verification?.verdict === 'MODELTRACE_INCONCLUSIVE') return {...value, identity_status:'UNKNOWN', integrity_state:['QUARANTINED','SUSPECT'].includes(value.integrity_state) ? value.integrity_state : 'PROBATIONARY'};
  return value;
}
function Freshness({epoch}) {
  if (!epoch || !['INCONCLUSIVE','RUNNING','INTERRUPTED','RETRY_PENDING'].includes(epoch.check_status) && epoch.verification_freshness !== 'STALE') return null;
  return <p className="subtle">{checkLabels[epoch.check_status] || '验证已过期，可手动复查'} · 结论保留原检测时间</p>;
}
function Metric({label, value, note, tone=''}) { return <div className={'integrity-metric '+tone}><span>{label}</span><strong>{value}</strong><small>{note}</small></div>; }
function OutputChart({buckets=[]}) {
  const max = Math.max(1, ...buckets.map(b => b.output_tokens || 0));
  return <div className="integrity-output-chart" role="img" aria-label="最近一小时输出 Token 观测，每五分钟一栏">
    <div className="integrity-chart-bars">{buckets.map(bucket => <div key={bucket.at} className="integrity-chart-column" title={`${time(bucket.at)} · ${number(bucket.output_tokens)} 输出 Token · ${bucket.observations} 条观测`}><span className="integrity-chart-value">{bucket.observations ? compactNumber(bucket.output_tokens) : ''}</span><div className="integrity-chart-track"><i style={{height:bucket.output_tokens ? `${Math.max(2, bucket.output_tokens / max * 100)}%` : '2px'}} className={bucket.observations ? 'observed' : ''}/></div><small>{time(bucket.at)}</small></div>)}</div>
  </div>;
}
function PassiveMonitor({monitor:m, compact=false}) {
  if (!m) return null;
  const live=m.live || {}, settled=m.settled || {}, age=live.age_seconds;
  const last = age == null ? '等待首条 Token 事件' : age < 60 ? `${age} 秒前收到观测` : age < 3600 ? `${Math.floor(age / 60)} 分钟前收到观测` : `最近观测 ${date(live.last_observed_at)}`;
  if (compact) return <p className="integrity-live-summary"><i className={age != null && age < 120 ? 'active' : ''}/>{last} · {number(live.connected_sessions)} 个会话已接入 · {m.anomaly_count ? `${m.anomaly_count} 项计量提示` : '未发现字段矛盾'}</p>;
  return <section className="panel integrity-passive" aria-label="实时 Token 质量观测">
    <div className="section-head"><div><div className="eyebrow">LIVE OBSERVATIONS</div><h3>实时 Token 观测</h3><p className="subtle">读取本轮已绑定会话，持续检查计量字段；每 5 秒刷新。</p></div><State value={m.status}/></div>
    <div className="integrity-metrics">
      <Metric label="实时接入" value={`${number(live.connected_sessions)} 个会话`} note={last}/>
      <Metric label="近一小时输出" value={compactNumber(live.output_tokens)} note={`${number(live.recent_observations)} 条 Token 事件，非 API 请求数`}/>
      <Metric label="已结算用量覆盖" value={percent(settled.coverage)} note={`${number(settled.complete_receipts)} / ${number(settled.receipts)} 条回执报告输入与输出`}/>
      <Metric label="计量字段矛盾" value={number(m.anomaly_count)} note={settled.missing_receipts ? `另有 ${settled.missing_receipts} 条回执未完整报告` : '检查缓存、推理和总量关系'} tone={m.anomaly_count ? 'warning' : ''}/>
    </div>
    <div className="integrity-chart-head"><strong>输出 Token · 最近一小时</strong><span>5 分钟汇总 · 已读取的会话尾部样本</span></div>
    <OutputChart buckets={live.buckets}/>
    <div className="table-wrap"><table className="integrity-model-table"><thead><tr><th>模型 / 服务商</th><th>已结算回执</th><th>用量覆盖</th><th>输入 Token</th><th>输出 Token</th><th>计量提示</th></tr></thead><tbody>{(settled.models || []).map(row => <tr key={row.provider+row.model}><td><strong>{row.model}</strong><small>{row.provider}</small></td><td>{number(row.receipts)}</td><td><div className="integrity-coverage"><progress value={row.complete_receipts} max={row.receipts || 1}/><span>{percent(row.receipts ? row.complete_receipts/row.receipts : null)}</span></div></td><td>{number(row.input_tokens)}</td><td>{number(row.output_tokens)}</td><td>{row.anomalies ? `${row.anomalies} 项` : '未发现字段矛盾'}</td></tr>)}</tbody></table></div>
    {!!m.anomalies?.length && <div className="integrity-alert" role="status">{m.anomalies.slice(-4).map((issue, index) => <p key={index}>{issue.model} · {issueLabels[issue.code] || issue.code} · {date(issue.at)}</p>)}</div>}
    <details className="integrity-disclosure"><summary>查看最近 Token 观测 · {number(live.sampled_observations)} 条已读取样本</summary><div className="table-wrap"><table><thead><tr><th>观测时间</th><th>模型</th><th>输入</th><th>缓存输入</th><th>输出</th><th>推理输出</th><th>字段检查</th></tr></thead><tbody>{(live.observations || []).slice(0, 20).map((row, index) => <tr key={row.session_id+row.at+index}><td>{time(row.at)}</td><td>{row.model}</td><td>{number(row.input_tokens)}</td><td>{number(row.cached_input_tokens)}</td><td>{number(row.output_tokens)}</td><td>{number(row.reasoning_tokens)}</td><td>{row.issues?.length ? row.issues.map(i => issueLabels[i.code]).join('；') : '无矛盾'}</td></tr>)}</tbody></table></div></details>
    <p className="footnote">实时样本与已结算回执分别展示，避免重复计费。{settled.correction?.corrected_receipts > 0 ? `已对 ${settled.correction.corrected_receipts} 条可核验的累计回执差分，原台账保留。` : ''}Token 数量及比例不能证明模型能力正常；身份与服务质量请看下方实际检测。{live.truncated ? '会话采用限量尾部读取，图表可能只覆盖一小时内的部分事件。' : ''}</p>
  </section>;
}
function CapabilityTable({canary, cost}) {
  if (!canary) return null;
  return <div className="integrity-evidence-section"><div className="section-head"><h4>能力回归样例</h4><span>{canary.passed != null ? `${canary.passed} / ${canary.total} 通过` : checkLabels[canary.status] || '尚未执行'}</span></div>
    <p className="subtle">固定代码、依赖推理和工具协议样例，用于相同配置下的持续对照。</p>
    {!!canary.results?.length && <div className="table-wrap"><table><thead><tr><th>样例</th><th>结果</th><th>返回模型</th><th>输入 / 输出 Token</th><th>诊断</th></tr></thead><tbody>{canary.results.map(result => <tr key={result.id}><td>{capabilityLabels[result.id] || result.id}</td><td><State value={result.status}/></td><td>{result.returned_model || '未报告'}</td><td>{number(result.input_tokens)} / {number(result.output_tokens)}</td><td>{result.error ? diagnostic(result.error) : result.status === 'pass' ? '符合固定预期' : '未满足固定预期'}</td></tr>)}</tbody></table></div>}
    {!!canary.history?.length && <details className="integrity-disclosure"><summary>历史能力记录</summary><div className="table-wrap"><table><thead><tr><th>时间</th><th>通过样例</th><th>可比性</th></tr></thead><tbody>{canary.history.map((record, index) => <tr key={index}><td>{date(record.finished_at)}</td><td>{record.passed} / {record.total}</td><td>{record.condition_id === canary.condition_id ? '相同配置条件' : '配置不同，不直接比较'}</td></tr>)}</tbody></table></div></details>}
    <p className="footnote">已报告 {number(cost?.requests || 0)} 次样例调用 · {canary.version}。单次通过不证明能力没有下降。</p>
  </div>;
}
function IntegrityBody({integrity:i, compact=false, onOpen, experimentTokens}) {
  const [include, setInclude] = useState(i?.presentation?.mode === 'archive'), [selected, setSelected] = useState(null);
  if (!i) return <section className="panel"><h3>Model Integrity</h3><p>正在读取本轮完整性证据。</p></section>;
  const archived=i.presentation?.mode === 'archive', live=i.presentation?.mode === 'live';
  const epochs=(i.epochs || []).map(epoch => displayEpoch(epoch, live));
  const bound=live?displayEpoch(currentIntegrityEpoch(i),true):epochs.find(epoch => epoch.epoch_id === i.route_discovery?.epoch_id) || epochs.find(epoch => !epoch.end_time) || epochs[0];
  const shown=epochs.filter(epoch => include || epoch.integrity_state !== 'QUARANTINED');
  const detail=epochs.find(epoch => epoch.epoch_id === selected) || bound;
  const cost=i.probe_cost || {}, aigCost=i.aig?.cost || {}, capabilityCost=i.capability_cost || {}, config=i.configuration;
  const input=(cost.integrity_input_tokens || 0)+(aigCost.aig_input_tokens || 0)+(capabilityCost.input_tokens || 0), output=(cost.integrity_output_tokens || 0)+(aigCost.aig_output_tokens || 0)+(capabilityCost.output_tokens || 0);
  if (compact) return <section className="panel integrity-overview" aria-label="GPT-6 检测摘要"><div className="section-head"><div><h3>模型与 Token 观测</h3><strong>{config?.model || bound?.requested_model || 'GPT-6'}</strong> <State value={bound?.integrity_state || 'UNKNOWN'}/>{live && <PeriodicMonitor monitor={i.periodic_monitor} compact/>}<PassiveMonitor monitor={i.passive_monitor} compact/><p className="subtle">ModelTrace / AIG · {checkLabels[i.manual_check?.status] || (bound?.last_verification ? '已有检测记录' : '本轮尚未执行')} · {date(bound?.last_verification?.timestamp)}</p></div><button onClick={onOpen}>查看检测详情 ↗</button></div></section>;
  return <section className="panel integrity-panel" aria-label="Model Integrity 实时降智检测">
    <div className="section-head"><div><div className="eyebrow">MODEL INTEGRITY</div><h3>{archived ? '历史模型检测证据' : '模型身份与服务质量'}</h3></div><State value={bound?.integrity_state || 'UNKNOWN'}/></div>
    <div className="integrity-route-card"><div><span>{archived ? '历史实验路由' : '当前负责人路由'}</span><strong>{config?.model || bound?.requested_model || '尚未绑定'}</strong><small>{config?.provider || bound?.provider || '服务商未报告'} · {config?.protocol || bound?.protocol || '协议未报告'}{config?.reasoning_effort ? ` · 推理强度 ${config.reasoning_effort}` : ''}</small></div><div><span>身份检测</span><strong>{dimensions[bound?.identity_status] || '证据不足'}</strong><small>ModelTrace 指纹</small></div><div><span>服务检测</span><strong>{dimensions[bound?.serving_integrity_status] || '证据不足'}</strong><small>AIG 服务探针</small></div><div><span>最近验证</span><strong className="integrity-date">{date(bound?.last_verification?.timestamp || bound?.last_verified_at)}</strong><small>{checkLabels[i.manual_check?.status] || '本轮尚未执行'}</small></div></div>
    {config && <div className="integrity-connection-strip" aria-label="当前模型检测能力"><span><i className={config.credential_available ? 'ready' : ''}/>路由配置 · {config.status === 'CONFIGURED' ? '已接入' : diagnostic(config.reason) || '正在读取'}</span><span><i className={config.modeltrace?.exact_reference_covered ? 'ready' : ''}/>ModelTrace · {config.modeltrace?.exact_reference_covered ? '有对应模型参考' : '无精确参考'}</span><span><i className={config.aig?.availability === 'AVAILABLE' ? 'ready' : ''}/>AIG · {config.aig?.availability === 'AVAILABLE' ? '服务可达' : config.aig?.configured ? '服务暂不可达' : '尚未配置'}</span></div>}
    {!archived && <Freshness epoch={bound}/>}
    {bound?.last_verification?.result?.probability != null && <p>{bound.check_status==='INCONCLUSIVE'?'此前 ModelTrace 样本':'ModelTrace 样本'}：{bound.last_verification.result.prediction} · 指纹匹配 {(bound.last_verification.result.probability * 100).toFixed(2)}% · {number(bound.last_verification.result.used_outputs)} 个有效输出</p>}
    {bound?.aig_policy?.warnings?.map(warning => <p className="integrity-alert" key={warning.code}>{warning.message}</p>)}
    <div className="integrity-evidence-grid"><div className="integrity-evidence-section"><h4>指纹匹配</h4>{detail?.last_verification?.result?.results?.length ? <><p className="subtle">Fingerprint match confidence · 候选库内匹配置信度</p>{detail.last_verification.result.results.slice(0, 4).map(row => <div className="integrity-fingerprint" key={row.model}><span>{row.model}</span><strong>{percent(row.probability)}</strong><progress value={row.probability} max="1"/></div>)}</> : <p className="integrity-pending">尚无本轮指纹检测结果。提交 Quick 即可采样当前路由。</p>}</div><div className="integrity-evidence-section"><h4>AIG 服务检测</h4>{detail?.last_aig ? <><p>AIG：{detail.last_aig.score ?? '未知'}/100 · {detail.last_aig.overall_verdict} · {detail.last_aig.risk_level}</p><div className="integrity-probe-grid">{Object.entries(detail.aig_policy?.effective_probes || detail.last_aig.probes || {}).map(([name, status]) => <div key={name}><span>{probeLabels[name] || name}</span><State value={status}/></div>)}</div>{detail.last_aig.detail?.findings?.filter(finding => !['Passed','passed'].includes(finding.severity)).map((finding, index) => <p className="subtle" key={index}>{probeLabels[finding.probe] || finding.probe} · {finding.title}</p>)}</> : <p className="integrity-pending">尚无 AIG 检测证据。Quick 检查流式响应、计量与内容；Full 增加深度检查。</p>}</div></div>
    <CapabilityTable canary={i.capability_canary} cost={capabilityCost}/>
    <div className="integrity-evidence-section"><h4>独立检测开销</h4><div className="table-wrap"><table><thead><tr><th>检测方式</th><th>调用</th><th>输入 Token</th><th>输出 Token</th><th>费用</th></tr></thead><tbody><tr><td>ModelTrace 请求</td><td>{number(cost.integrity_probe_requests || 0)}</td><td>{number(cost.integrity_input_tokens || 0)}</td><td>{number(cost.integrity_output_tokens || 0)}</td><td>{cost.integrity_cost_usd === 0 ? '$0' : Number.isFinite(cost.integrity_cost_usd) ? `$${cost.integrity_cost_usd.toFixed(4)}` : '未定价'}</td></tr><tr><td>AIG 检查</td><td>{number(aigCost.aig_checker_requests || 0)} 次检查 / {number(aigCost.aig_probe_requests)} 次上游请求</td><td>{number(aigCost.aig_input_tokens)}</td><td>{number(aigCost.aig_output_tokens)}</td><td>{aigCost.aig_cost === 0 ? '$0' : '未定价'}</td></tr><tr><td>能力回归样例</td><td>{number(capabilityCost.requests || 0)}</td><td>{number(capabilityCost.input_tokens || 0)}</td><td>{number(capabilityCost.output_tokens || 0)}</td><td>{capabilityCost.cost_usd === 0 ? '$0' : '未定价'}</td></tr></tbody></table></div><p className="footnote">探针费用独立核算{experimentTokens > 0 ? ` · 已报告 Token 相当于实验用量的 ${(100*(input+output)/experimentTokens).toFixed(3)}%` : ''}。AIG 上游 Token 可能只报告部分请求。</p></div>
    <details className="integrity-disclosure"><summary>路由历史与调用证据 · {epochs.length} 个观测路由</summary><div className="section-head"><h4>路由记录</h4><label><input type="checkbox" checked={include} onChange={event => setInclude(event.target.checked)}/>显示已隔离记录</label></div><div className="table-wrap"><table><thead><tr><th>路由 / 服务商</th><th>请求 → 返回模型</th><th>模型身份</th><th>服务链路</th><th>最近验证</th><th>观测记录</th></tr></thead><tbody>{shown.map(epoch => <tr key={epoch.epoch_id}><td><button onClick={() => setSelected(epoch.epoch_id)}>#{epoch.epoch_id.slice(0, 8)}</button><small>{epoch.provider}</small></td><td>{epoch.requested_model}<small>→ {epoch.returned_model || '未提供'}</small></td><td><State value={epoch.identity_status}/></td><td><State value={epoch.serving_integrity_status}/></td><td>{date(epoch.last_verified_at)}</td><td>{number(epoch.observed_usage_receipts ?? epoch.calls)} 条{epoch.binding_evidence ? '用量回执' : '观测'}</td></tr>)}</tbody></table></div>{detail?.binding_evidence && <div className="integrity-binding"><p>{detail.binding_evidence.session_ids.length} 个已绑定会话 · {number(detail.binding_evidence.usage_receipts)} 条用量回执 · 最近记录 {date(detail.binding_evidence.last_observed_at)}</p>{detail.binding_evidence.session_ids.map(sid => <small key={sid}>{sid}</small>)}</div>}<p className="footnote">独立响应共 {number(Object.values(i.counts || {}).reduce((a, b) => a+b, 0))} 条 · 已隔离 {number(i.quarantined_runs || 0)} 个运行。会话用量汇总不计作独立响应。</p></details>
    <details className="integrity-disclosure"><summary>决策审计 · 最近 {i.audit?.length || 0} 条</summary><div className="table-wrap"><table><thead><tr><th>时间</th><th>事件</th><th>状态</th><th>说明</th></tr></thead><tbody>{(i.audit || []).map((record, index) => <tr key={index}><td>{date(record.at)}</td><td>{record.action === 'PERSISTED_EXECUTION_BINDING' ? '发现执行绑定' : record.action}</td><td>{labels[record.verdict || record.state] || record.verdict || record.state || '已记录'}</td><td>{record.reason || '—'}</td></tr>)}</tbody></table></div></details>
    <details className="integrity-disclosure"><summary>配置与证据范围</summary><p>{config?.endpoint || i.route_discovery?.endpoint || '端点未记录'} · 配置 {config?.profile || i.route_discovery?.profile || '未报告'}</p><p>本页检测对应所标注路由与时点。模型名、会话绑定及 Token 计量不等于身份验证；历史记录不改变本轮实验结论。</p>{bound?.display_policy && <p>原始判定 {bound.display_policy.original.integrity_state} / {bound.display_policy.original.serving_integrity_status} 保留；展示依据已完成检测的覆盖范围。</p>}</details>
  </section>;
}

export default function IntegrityPane({integrity, historyEndpoint, referenceEndpoint, currentEndpoint='/api/integrity', checkEndpoint='/api/integrity/check', compact=false, ...props}) {
  const [scope,setScope]=useState('current'), [history,setHistory]=useState(null), [error,setError]=useState(null);
  const [live,setLive]=useState(null), [algorithm,setAlgorithm]=useState('quick'), [submitting,setSubmitting]=useState(false), [submission,setSubmission]=useState(null);
  useEffect(() => {
    if (!integrity?.manual_check?.enabled || integrity?.presentation?.mode === 'archive' || scope !== 'current') return;
    let disposed=false, loading=false;
    const controller=new AbortController();
    const refresh=async() => { if (loading) return; loading=true; try { const response=await fetch(currentEndpoint, {signal:controller.signal}); if (!response.ok) throw new Error('读取当前检测状态失败'); const value=await response.json(); if (!disposed) {setLive(value); setError(null);} } catch (failure) {if (!disposed && failure.name !== 'AbortError') setError(failure.message);} finally {loading=false;} };
    refresh(); const timer=setInterval(refresh, 5000);
    return () => {disposed=true; clearInterval(timer); controller.abort();};
  }, [currentEndpoint, scope, integrity?.manual_check?.enabled, integrity?.presentation?.mode]);
  const submit=async() => {setSubmitting(true); setError(null); try {const response=await fetch(checkEndpoint, {method:'POST', headers:{'Content-Type':'application/json', 'X-Oversight-Token':(live || integrity)?.csrf_token || ''}, body:JSON.stringify({algorithm})}); const value=await response.json(); if (!response.ok) throw new Error(integritySubmissionError(value)); setSubmission(value); const current=await fetch(currentEndpoint); if (!current.ok) throw new Error('检测已提交，状态读取暂不可用'); setLive(await current.json());} catch (failure) {setError(failure.message);} finally {setSubmitting(false);} };
  useEffect(() => {
    const endpoint=scope === 'reference' ? referenceEndpoint : scope === 'archive' ? historyEndpoint : null;
    if (compact || !endpoint) return;
    const controller=new AbortController(); setError(null); setHistory(null);
    fetch(endpoint, {signal:controller.signal}).then(response => {if (!response.ok) throw new Error('历史检测记录暂不可用'); return response.json();}).then(setHistory).catch(failure => {if (failure.name !== 'AbortError') setError(failure.message);});
    return () => controller.abort();
  }, [scope, historyEndpoint, referenceEndpoint, compact]);
  if (compact) return <IntegrityBody integrity={live || integrity} compact {...props}/>;
  const selected=scope !== 'current' ? history : live || integrity, meta=selected?.presentation, manual=selected?.manual_check;
  const checking=['QUEUED','RUNNING'].includes(manual?.status);
  const currentLive=scope === 'current' && meta?.mode !== 'archive';
  return <div className="integrity-page">
    {(historyEndpoint || referenceEndpoint) && <div className="integrity-scope"><span>Model Integrity <small>模型身份 · 服务质量 · Token 观测</small></span><label>检测记录<select aria-label="完整性检测运行" value={scope} onChange={event => setScope(event.target.value)}><option value="current">本轮执行与检测证据</option>{referenceEndpoint && <option value="reference">此前运行检测 · 历史参考</option>}{historyEndpoint && <option value="archive">72 小时历史 ModelTrace / AIG</option>}</select></label></div>}
    {currentLive && <PeriodicMonitor monitor={selected?.periodic_monitor}/>}
    {currentLive && <PassiveMonitor monitor={selected?.passive_monitor}/>}
    {currentLive && manual?.enabled && <section className="panel integrity-manual" aria-label="手动模型检测"><div className="section-head"><div><div className="eyebrow">ON-DEMAND CHECK</div><h3>检测当前模型路由</h3><p>ModelTrace 指纹与 AIG 服务探针</p></div><div className="integrity-check-controls"><label>检测算法<select aria-label="检测算法" value={algorithm} onChange={event => setAlgorithm(event.target.value)} disabled={checking || submitting}><option value="quick">Quick · 指纹快速检测 + 服务检查</option><option value="full">Full · 完整指纹 + AIG 深度检查</option><option value="canary">Canary · 3 项固定能力样例</option></select></label><button onClick={submit} disabled={checking || submitting}>{checking ? '检测进行中…' : submitting ? '正在提交…' : '立即检测'}</button></div></div><div className="integrity-check-status"><State value={manual.status || 'NOT_RUN'}/>{manual.started_at && <span>开始 {date(manual.started_at)}</span>}{manual.finished_at && <span>结束 {date(manual.finished_at)}</span>}{submission && checking && <span role="status">检测请求已提交</span>}</div>{manual.error && <p className="integrity-alert" role="alert">{diagnostic(manual.error)}{diagnosticLabels[manual.error] ? `（${manual.error}）` : ''}</p>}<p className="footnote">点击后调用模型，费用单独记录；刷新只读取观测。检测不恢复基准任务。Full 调用量高于 Quick。</p></section>}
    {error && <p className="integrity-alert" role="alert">{error}</p>}
    {scope !== 'current' && !history ? <section className="panel">{error || '正在读取历史检测记录…'}</section> : <IntegrityBody key={scope} integrity={selected} {...props} experimentTokens={scope === 'current' ? props.experimentTokens : undefined}/>}
    {meta && <p className="integrity-source-note">运行 {meta.run_id || '未报告'} · 检测记录截至 {date(meta.as_of)} · {scope === 'current' ? 'Token 观测独立刷新' : '历史只读证据'}</p>}
  </div>;
}
export function IntegrityUsageSummary({integrity:i,onOpen}) {
  const epoch=displayEpoch(i?.epochs?.find(e => e.epoch_id === i.route_discovery?.epoch_id), i?.presentation?.mode === 'live'), p=i?.probe_cost, a=i?.aig?.cost;
  const input=(p?.integrity_input_tokens || 0)+(a?.aig_input_tokens || 0)+(i?.capability_cost?.input_tokens || 0), output=(p?.integrity_output_tokens || 0)+(a?.aig_output_tokens || 0)+(i?.capability_cost?.output_tokens || 0);
  return <section className="panel integrity-usage-summary" aria-label="独立检测开销"><div className="section-head"><div><strong>模型检测</strong> <State value={epoch?.integrity_state || 'UNKNOWN'}/><Freshness epoch={epoch}/><p className="subtle">独立检测输入 {number(input)} / 输出 {number(output)} Token · 已计入模型费用</p></div><button onClick={onOpen}>检测详情 ↗</button></div></section>;
}
