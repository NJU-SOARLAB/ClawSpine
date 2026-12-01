"""Render pricing only from the selected snapshot; no reads from live price catalog/API."""
from html import escape
from datetime import datetime
import json

def usage_pricing_projection(snapshot):
    usage=snapshot.get('usage',{})
    return {'snapshot_id':snapshot.get('snapshot_id'),'accounting_version':usage.get('accounting_version'),'pricing_version':usage.get('pricing',{}).get('version'),'as_of':usage.get('pricing',{}).get('as_of'),'catalog_sha256':usage.get('pricing',{}).get('catalog_sha256'),'by_model_provider':usage.get('by_model_provider',[]),'subscription_accounts':usage.get('subscription_accounts'),'pricing':usage.get('pricing',{})}

def render_usage_pricing(snapshot):
    projection=usage_pricing_projection(snapshot);p=projection['pricing']
    if not p:return []
    esc=lambda v:escape(str(v),quote=True)
    fmt=lambda v:'未知' if v is None else format(v,',.4f') if isinstance(v,float) else str(v)
    def table(headers,rows):
        return '<table><tr>'+''.join('<th>'+esc(h)+'</th>' for h in headers)+'</tr>'+''.join('<tr>'+''.join('<td>'+esc(fmt(v))+'</td>' for v in row)+'</tr>' for row in rows)+'</table>'
    def costs(value):
        return '；'.join(currency+' '+fmt(v.get('lower'))+'–'+fmt(v.get('upper'))+'（base '+fmt(v.get('base'))+'）' for currency,v in value.get('api',{}).items()) or '未知'
    parts=['<h3>Token：实际模型 × Provider 与版本化参考费用</h3>', '<p>价格版本 '+esc(p['version'])+'；核验日期 '+esc(p['as_of'])+'；来源目录 SHA256 '+esc(p['catalog_sha256'])+'。该版本属于所选快照 '+esc(projection['snapshot_id'])+'；不读取更新价格重写历史。</p>']
    rows=[]
    for r in projection['by_model_provider']:
        rows.append([r.get('model'),r.get('provider'),r.get('actual_calls_known'),r.get('input_tokens'),r.get('cached_tokens'),r.get('uncached_input_tokens'),r.get('output_tokens'),r.get('reasoning_tokens'),r.get('embedding_tokens'),r.get('known_total_tokens'),r.get('coverage'),costs(r.get('pricing',{}))])
    parts.append(table(['实际模型','Provider','已证实 calls','输入','缓存子集','未缓存输入','输出','推理子集','Embedding','总 tokens','usage覆盖','官方API替代参考费用（USD/CNY分开）'],rows))
    parts.append('<p>输入已包含缓存，输出已包含推理；两者不额外累加。Codex 累计量只分配增量，provider切换不重标历史。未知actual account、前台/未注册/在途用量不补零；已知calls不等于用户prompt或Credits。现金费用当前 '+esc(p.get('actual_cash'))+'。参考费用与订阅分摊均不是发票或实际扣款。</p>')
    accounts=projection.get('subscription_accounts')
    parts.extend(render_subscription_accounts(snapshot))
    plan=p.get('bailian_pro')
    if plan:
        parts.append('<p>未选中比较 / 已被修正取代的旧口径：Token Plan Pro 100/200/400 Credits/API-CNY 是旧人为平价假设，不是官方token权重或实际余额。以下情景仅保存历史比较，不参与当前费用小计。个人Pro每7天共40000 Credits，Qwen与DeepSeek共享，embedding独立。</p>')
        parts.append(table(['情景','假设Credits/API-CNY','估算Credits','等价单周份额（可>1）','常规分摊CNY','限时分摊CNY'],[[s.get(k) for k in ['id','credits_per_api_cny','credits','weekly_share','allocated_cost_cny','promotion_allocated_cost_cny']] for s in plan['scenarios']]))
    pro=p.get('chatgpt_pro')
    if pro:
        parts.append('<p>未选中比较 / 已被修正取代的旧口径：旧76→100%窗口混杂且存在饱和，拟合API美元容量不能迁移到当前窗口；以下容量情景不参与当前费用小计。当前用户已确认20x Pro200；Pro100只作反事实比较。API美元/月费是价值比，不是周额度百分比。</p>' if accounts else '<p>历史快照的旧Pro容量假设已于2026-09-18修正；保留以下原始比较，不将其背书为真实账号额度或消费。该历史快照不回填后续账户观测。</p>')
        parts.append(table(['情景','月费USD','假设周API等价值容量USD','等价周份额','分摊USD'],[[s.get(k) for k in ['id','tier_monthly_usd','capacity_api_usd','weekly_share','allocated_cost_usd']] for s in pro['scenarios']]))
    parts.append('<p>中文说明：'+esc('src/ClawSpine/docs/token_cost_accounting_2026_9_18.md')+'；私网Dashboard /docs/token-cost-accounting，导出 /api/usage.json 与 /api/usage.csv。API比较与当前账户窗口/历史窗口增量分列；账户用量不自动等于本实验独占消耗，不同币种不隐式换汇。</p>')
    ids={'astra_model','pro_tiers','codex_pricing','token_plan_personal','qwen38_model','deepseek41_bailian_model','embedding_exact_model','deepseek_native_cny'}
    sources=[s for s in p.get('source_catalog',[]) if s.get('id') in ids]
    parts.append('<p>核验来源：'+'；'.join('<a href="'+esc(s['url'])+'">'+esc(s.get('title',s['id']))+'</a>（'+esc(s.get('checked_at',''))+'）' for s in sources)+'。</p>')
    return parts

def _detail(value):
    if value is None:return '未知'
    return json.dumps(value,ensure_ascii=False,sort_keys=True) if isinstance(value,(dict,list)) else str(value)


def _approximate(value):
    return any(word in _detail(value).lower() for word in ('approx','lower_anchor','just_over','约','略高'))


def _age_at_snapshot(observed_at,snapshot,stale_after_minutes=None):
    try:
        parse=lambda value:datetime.fromisoformat(value.replace('Z','+00:00'))
        hours=(parse(snapshot['generated_at'])-parse(observed_at)).total_seconds()/3600
        stale='；已陈旧（超过 '+str(stale_after_minutes)+' 分钟）' if isinstance(stale_after_minutes,(int,float)) and hours*60>stale_after_minutes else ''
        return '距快照 '+format(max(0,hours),'.2f')+' 小时'+stale+'；带日期观测，不是实时余额'
    except (KeyError,TypeError,ValueError,AttributeError):
        return '带日期观测；不是实时余额'


def render_subscription_accounts(snapshot):
    accounts=snapshot.get('usage',{}).get('subscription_accounts')
    if not accounts:return []
    esc=lambda value:escape(_detail(value),quote=True)
    fmt=lambda value:'未知' if value is None else format(value,',.4f') if isinstance(value,(float,int)) else _detail(value)
    def table(headers,rows):
        return '<table><tr>'+''.join('<th>'+esc(h)+'</th>' for h in headers)+'</tr>'+''.join('<tr>'+''.join('<td>'+esc(v)+'</td>' for v in row)+'</tr>' for row in rows)+'</table>'
    parts=['<h3>已选订阅口径：账户观测与会员费参考</h3>',
      '<p>核算版本 '+esc(accounts.get('version'))+'；as_of '+esc(accounts.get('as_of'))+'。当前窗口与T0以来历史窗口分开；账户共享池可能含实验前和其他活动，不能直接作为本实验独占费用。每个共享池只计入一次，模型/provider行不再叠加同一份额度。</p>']
    for key,title in [('openai','OpenAI · 用户确认20x Pro200'),('bailian','百炼 · 个人Pro共享池')]:
        account=accounts.get(key)
        if not account:continue
        current=account.get('current_window') or {};selected=account.get('selected_reference') or {}
        percent=current.get('used_percent');approx=_approximate(current.get('precision')) or percent is None and current.get('reference_percent') is not None
        percent_text=('略高于约 '+str(current.get('reference_percent'))+'%（近似下限参考；精确百分比未知）') if approx else ('未知' if percent is None else str(percent)+'%（按报告粒度）')
        parts.append('<h4>'+esc(title)+'</h4><p>当前窗口账户读数 '+esc(percent_text)+'；观测 '+esc(current.get('observed_at'))+'；'+esc(_age_at_snapshot(current.get('observed_at'),snapshot,current.get('stale_after_minutes')))+'；窗口分钟 '+esc(current.get('window_minutes'))+'；reset '+esc(current.get('resets_at'))+'；精度 '+esc(current.get('precision'))+'。</p>')
        parts.append('<p>账户范围 '+esc(account.get('account_scope',account.get('account_pool_id')))+'；项目归属 '+esc(account.get('project_attribution'))+'；选中依据 '+esc(selected.get('basis'))+'。月费参考 '+esc(selected.get('monthly_fee'))+' '+esc(selected.get('currency'))+'，周分配=月费×12/52，账户份额='+esc(selected.get('weekly_share'))+'。这不是本次新增现金支付。</p>')
        if key=='bailian':parts.append('<p>百炼常规600与当前推广499分别为参考，实际支付月费未知；40000 Credits为共享周池，不从加量包推导消费权重。近似锚点不是严格项目上界。'+esc(current.get('reported_text'))+'；'+esc(account.get('projection_policy'))+'。</p>')
        usd=selected.get('allocated_cost_usd');cny=selected.get('allocated_cost_cny')
        values=[]
        if usd is not None:values.append('USD '+fmt(usd))
        if cny is not None:values.append('CNY '+fmt(cny))
        promo=selected.get('promotion_allocated_cost_cny',account.get('promotion_allocated_cost_cny'))
        if promo is not None:values.append('推广价参考CNY '+fmt(promo))
        if values:parts.append('<p>'+('约 / 下限锚点 ' if approx else '')+esc('；'.join(values))+'；最终人民币组件与小计取上方snapshot.expenses同源值。</p>')
        if account.get('historical_windows'):
            parts.append('<p>历史窗口原始分组证据（reset别名不相加；不附加到当前选中组件；不明账户/权益边界不擅自合并）：</p>')
            rows=[]
            for window in account['historical_windows']:
                baseline=window.get('baseline') or {};latest=window.get('latest_observation') or {}
                rows.append([window.get('account_pool_id'),window.get('resets_at'),baseline.get('used_percent'),baseline.get('observed_at'),latest.get('used_percent'),latest.get('observed_at'),window.get('known_increase_percentage_points'),window.get('project_attribution')])
            parts.append(table(['账户/池','reset','基线%','基线时点','最后%','最后时点','已观察增加pp','项目归属'],rows))
        for name in ('history','reset_alias_basis','historical_boundary_note','sources','source','source_ids','limitations','account_boundary_status','history_scope','read_only_account_api_status'):
            if account.get(name) is not None:parts.append('<p>'+esc(name)+'：'+esc(account[name])+'。</p>')
    if accounts.get('source_catalog'):
        parts.append('<p>账户观测来源：'+esc(accounts['source_catalog'])+'。</p>')
    return parts


def expenses_projection(snapshot):
    return {'snapshot_id':snapshot.get('snapshot_id'),'expenses':snapshot.get('expenses')}

def render_expenses(snapshot):
    x=snapshot.get('expenses')
    if not x:return []
    esc=lambda v:escape(str(v),quote=True)
    fmt=lambda v:'未知' if v is None else f'{v:,.4f}' if isinstance(v,(float,int)) else str(v)
    approx=any(_approximate(c.get('precision')) or _approximate(((c.get('details') or {}).get('account_observation') or {}).get('current_window',{}).get('precision')) for c in x['components'])
    accounts=snapshot.get('usage',{}).get('subscription_accounts') or {}
    version=x.get('subscription_accounting_version') or x.get('accounting_version') or accounts.get('version')
    parts=['<h3>资源参考人民币小计 · 费用页同源</h3>', '<p>所选资源参考小计 '+('约 ' if approx else '')+'¥'+esc(fmt(x['selected_subtotal_cny']))+'；所选情景范围 ¥'+esc(fmt(x['selected_lower_cny']))+'–'+esc(fmt(x['selected_upper_cny']))+'；'+esc(x['status'])+'，未定价/部分缺失 '+esc(len(x['unpriced_components']))+' 项。不是实际已支付发票或完整实验账单。</p>','<p>费用版本 '+esc(x['version'])+'；as_of '+esc(x['as_of'])+'；catalog_sha256 '+esc(x['catalog_sha256'])+'；选中依据 '+esc(_detail(x.get('selected_basis')))+'；账户核算版本 '+esc(_detail(version))+'。</p>']
    parts.append('<table><tr>'+''.join('<th>'+h+'</th>' for h in ['组件','所选CNY','范围CNY','口径','公式','未定价计量单元','观测as_of / 精度 / 账户范围'])+'</tr>'+''.join('<tr>'+''.join('<td>'+esc(v)+'</td>' for v in [c['label'],fmt(c['amount_cny']),fmt(c['lower_cny'])+'–'+fmt(c['upper_cny']),c['basis'],c['formula'],fmt(c.get('unknown_units')),_detail({'observation_as_of':c.get('observation_as_of'),'precision':c.get('precision'),'account_scope':c.get('account_scope'),'selected_basis':c.get('selected_basis')})])+'</tr>' for c in x['components'])+'</table>')
    if not snapshot.get('usage',{}).get('subscription_accounts') and x.get('version')=='exclusive-resource-cost-2026-09-18.v1':
        parts.append('<p>历史口径已于2026-09-18被账户观测修正取代：此处保存原快照数值，不将旧API容量/200 Credits平价拟合视为真实订阅消费；不把未来账户观测回填历史报告。</p>')
    fx=x['fx'];parts.append('<p>USD/CNY='+esc(fmt(fx.get('USD_CNY')))+'；报价日期 '+esc(fx.get('rate_date'))+'；来源 <a href="'+esc(fx.get('url',''))+'">'+esc(fx.get('source_id'))+'</a>。此FX用于Pro美元分摊；Krill套餐按190CNY/840USDquota换算，不乘0.2，不再做FX。190CNY整卡支付独立列示，不重复加在消耗分摊上。</p>')
    parts.append('<p>未定价：'+esc('；'.join(c['label']+'：'+c['reason'] for c in x['unpriced_components']))+'。GPU保留reported L20Z与用户确认effective H100映射；按已验证同卡/用户授权类似卡市场参考计价；仍缺硬件或时长的保留未知。API比较值不重复计入；请求覆盖不是全实验费用完整度。</p>')
    return parts
