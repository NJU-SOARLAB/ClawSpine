// Presentation-only helpers. Accounting, deduplication and bucket boundaries belong
// to expense-trends.mjs; the browser never reprices a selected expense component.
export const list = value => Array.isArray(value) ? value : [];
export const finite = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
export const number = (value, digits = 2) => finite(value) ? Number(value).toLocaleString('zh-CN', {maximumFractionDigits: digits}) : '未知';
export const money = value => finite(value) ? `¥${number(value)}` : '未定价';
export const axisNumber = value => !finite(value) ? '未知' : Math.abs(Number(value)) >= 1000000 ? `${number(Number(value)/1000000,2)}M` : Math.abs(Number(value)) >= 10000 ? `${number(Number(value)/1000,1)}k` : number(value,Number(value)>1000?0:2);
export const percent = value => finite(value) ? `${number(Number(value) * 100, 1)}%` : '未知';
export const instant = value => { const time = typeof value === 'number' ? value : Date.parse(value); return Number.isFinite(time) ? time : null; };
export const dateLabel = (value, full = false) => {
  const time = instant(value);
  if (time === null) return '时点未知';
  return new Intl.DateTimeFormat('zh-CN', {timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', ...(full ? {second: '2-digit'} : {}), hour12: false}).format(time);
};
export const palette = ['#278674', '#5084b2', '#b68435', '#8970ab', '#c06f62', '#43949d', '#60727f', '#b16b92'];
export const componentColor = (id, index = 0) => ({openai_subscription: palette[0], bailian_generation: palette[1], krill: palette[2], embedding: palette[3], gpu: palette[4]})[id] || palette[index % palette.length];

export function timeDomain(values, range = {}) {
  const times = values.map(instant).filter(value => value !== null);
  let low = times.length ? times.reduce((a,b)=>Math.min(a,b),Infinity) : instant(range.start_at);
  let high = times.length ? times.reduce((a,b)=>Math.max(a,b),-Infinity) : instant(range.end_at);
  if (low === null || high === null) return [0, 1];
  // One real observation stays one point. The x-axis padding is not extra data.
  if (low === high) return [low - 30000, high + 30000];
  return [low, high];
}

export function lineSegments(points) {
  const segments = []; let current = []; let previousSegment;
  for (const point of points) {
    if (!finite(point.value) || instant(point.at) === null) {
      if (current.length) segments.push(current);
      current = []; previousSegment = undefined; continue;
    }
    if (current.length && point.segment !== previousSegment) { segments.push(current); current = []; }
    current.push({...point, value: Number(point.value)}); previousSegment = point.segment;
  }
  if (current.length) segments.push(current);
  return segments;
}

export function knownDonutSegments(segments, subtotal) {
  // Unknown and zero amounts get no wedge. An explicit known subtotal is the
  // denominator: never renormalize an inconsistent API response into a fake 100%.
  const total = finite(subtotal) && Number(subtotal) > 0 ? Number(subtotal) : null;
  return list(segments).filter(row => finite(row.amount_cny) && Number(row.amount_cny) > 0).map((row, index) => ({...row, color: componentColor(row.id, index), fraction: total === null ? null : Number(row.amount_cny) / total}));
}

export function tokenPlotValue(bucket, key, mode, bucketMinutes = 15) {
  const value = bucket?.[key];
  if (!finite(value)) return null;
  if (mode !== 'rate') return Number(value);
  const start = instant(bucket.effective_start_at || bucket.start_at), end = instant(bucket.effective_end_at || bucket.end_at);
  const minutes = start !== null && end !== null ? (end - start) / 60000 : bucketMinutes;
  return Number.isFinite(minutes) && minutes > 0 ? Number(value) / minutes : null;
}

export function tokenDisplayBucket(bucket) {
  if (finite(bucket.unclassified_input_tokens)) return {...bucket, unsplit_input_tokens:Number(bucket.unclassified_input_tokens)};
  const splitKnown = ['ordinary_input_tokens', 'cached_read_tokens', 'cache_write_tokens'].every(key => finite(bucket[key]));
  if (splitKnown) return {...bucket, unsplit_input_tokens: 0};
  // Preserve all known input when cache subsets cannot be decomposed. Cache reads
  // remain available in tooltip/ratio, but are not stacked on top of full input.
  return {...bucket, ordinary_input_tokens:null, cached_read_tokens:null, cache_write_tokens:null, unsplit_input_tokens:finite(bucket.input_tokens)?Number(bucket.input_tokens):null};
}

export function trendsQuery({bucketMinutes = 15, window = 'all', provider = 'all', model = 'all'} = {}) {
  const query = new URLSearchParams({bucket_minutes: String(bucketMinutes), window});
  if (provider && provider !== 'all') query.set('provider', provider);
  if (model && model !== 'all') query.set('model', model);
  return query.toString();
}

export function pinnedToSnapshot(trends, snapshot) {
  if (!snapshot?.snapshot_id) return true;
  return trends?.pin?.snapshot_id === snapshot.snapshot_id;
}

export function matchesTrendQuery(trends, query) {
  const normalize = value => !value || value === 'all' ? 'all' : value;
  return trends?.range?.window === query.window
    && Number(trends.range.requested_bucket_minutes ?? trends.range.bucket_minutes) === Number(query.bucketMinutes)
    && normalize(trends.filters?.provider) === normalize(query.provider)
    && normalize(trends.filters?.model) === normalize(query.model);
}

export function readableBasis(value) {
  const text = Array.isArray(value) ? value.join(' · ') : String(value ?? '');
  const labels = {
    current_observed_account_weekly_membership_allocation:'按当前账户周配额观察分摊的订阅参考',
    current_observed_account_weekly_membership_allocation_account_reference:'按当前账户周配额观察分摊的订阅参考',
    dated_user_approximate_lower_anchor_regular_fee_reference:'用户日期观察的近似下沿，按常规月费折算',
    partial_or_unpriced:'部分单元缺少可核验价格',market_rate_hardware_or_duration_missing:'部分任务缺少参考价格、硬件或可靠时长',
    provider_account_attribution_missing:'尚未确认计入哪个服务商或账户',
    checkpoint_interval_without_request_time:'只有累计检查点，缺少请求发生时间',
    initial_cumulative_checkpoint_without_request_time:'初始累计读数缺少请求发生时间',
    ingestion_time_is_not_event_time:'入库时间不能作为实际用量发生时间',
    unknown:'未知',unobserved:'尚未观察',partial_observed:'部分已观察',partial_reference:'部分参考',account_reference:'账户参考',approximate_account_reference:'近似账户参考',not_running:'尚未运行',
  };
  if (labels[text]) return labels[text];
  if (/current_observed_account_weekly/.test(text)) return '按当前账户周配额观察分摊的订阅参考';
  if (/dated_user_approximate/.test(text)) return '用户日期观察的近似下沿，按常规月费折算';
  if (/[\u3400-\u9fff]/.test(text)) return text;
  return text ? '选定来源参考（原始依据见计量与数据来源）' : '依据尚未核实';
}

export function gpuDisplayLabel(row) {
  if (row.effective_gpu_model && row.effective_gpu_model !== 'unknown') return row.effective_gpu_model;
  const region = String(row.region || '');
  const place = /shanghai|aliyun_sh|(?:^|[-_])sh(?:$|[-_])/i.test(region) ? '上海' : /beijing|baidu_bd|(?:^|[-_])bj(?:$|[-_])/i.test(region) ? '北京' : /baoding|(?:^|[-_])bd(?:$|[-_])/i.test(region) ? '保定' : region === 'unknown' ? '' : region;
  const running = Number.isFinite(Number(row.running_jobs)) && Number(row.running_jobs) > 0 ? Number(row.running_jobs) : 0;
  if (running) return `${place ? `${place} · ` : ''}${running} 个运行中作业尚未回传硬件`;
  const jobs = Number.isFinite(Number(row.jobs)) && Number(row.jobs) > 0 ? Number(row.jobs) : 0;
  if (jobs) return `${place ? `${place} · ` : ''}${jobs} 个作业尚未回传硬件`;
  return `${place ? `${place} · ` : ''}硬件待确认`;
}

export function quotaPoolPresentation(pool) {
  if (/bailian/i.test(pool.provider || '')) return {title:'百炼个人 Pro · 最近观测',legacy:false,order:1};
  const legacy = !/current|当前/.test(`${pool.account_pool_id || ''} ${pool.window_id || ''}`);
  return legacy ? {title:'旧窗口 · 归属待核实',legacy:true,order:2} : {title:'OpenAI Pro · 当前周（20x）',legacy:false,order:0};
}

// Linear scan avoids engine argument-count limits without dropping observations.
export function maximumValue(values, floor=1) {
  let maximum=floor;for(const value of values)maximum=Math.max(maximum,Number(value));return maximum;
}
