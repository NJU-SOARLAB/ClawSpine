"""Summarize published phase facts. Never schedules work or chooses the next candidate."""
import argparse
from collections import Counter
import json
from pathlib import Path

from .worker import _atomic_json


def read(path, default=None):
    return json.loads(path.read_text()) if path.is_file() else default


def summarize(campaign):
    campaign = Path(campaign).resolve()
    plan = read(campaign / 'phase-plan.json', {})
    state = read(campaign / 'campaign.json', {})
    phases = []
    for definition in plan.get('phases', []):
        root = Path(definition['root'])
        facts = read(root / 'reports/evolution.json')
        if facts is None:
            phases.append({'id': definition['id'], 'root': str(root), 'status': 'not_started'})
            continue
        candidates = facts.get('candidates', [])
        summaries = []
        for candidate in candidates:
            artifact = Path(candidate['artifact'])
            prompt = artifact / 'prompt.md'
            summaries.append({**candidate, 'prompt_bytes': prompt.stat().st_size if prompt.is_file() else None})
        blocked = [t for t in facts.get('tasks', []) if t['state'] in {'waiting_external', 'unavailable', 'failed'}]
        phases.append({'id': definition['id'], 'root': str(root),
                       'status': facts.get('experiment_phase', {}).get('state', facts['run']['status']),
                       'controller_status': facts['run']['status'],
                       'snapshot_id': facts['snapshot_id'], 'phase': facts.get('experiment_phase'),
                       'results': facts.get('results', []), 'comparisons': facts.get('comparisons', []),
                       'candidates': summaries, 'usage': facts.get('usage', []), 'resources': facts.get('resources', {}),
                       'tasks_by_state': dict(Counter(t['state'] for t in facts.get('tasks', []))),
                       'blocked_tasks': blocked, 'smoke_checks': facts.get('smoke_checks', []),
                       'videos': sorted(str(p) for p in (root / 'reports/media').glob('*.mp4'))})
    clean = next((p for p in phases if p['id'] == 'clean'), {})
    complete = [c for c in clean.get('comparisons', []) if c['complete']]
    improvements = [c for c in complete if c.get('delta_sr', 0) > 0]
    result = {'schema': 'self-evolution.campaign-report.v1', 'campaign': state,
              'basis': 'Published phase facts; rehearsal excluded from clean comparisons',
              'clean_complete_comparisons': len(complete), 'clean_positive_comparisons': len(improvements),
              'positive_comparisons': improvements, 'phases': phases,
              'conclusion': 'observed_small_sample_gain' if improvements else 'no_measured_gain' if complete else 'no_complete_comparison'}
    reports = campaign / 'reports'
    reports.mkdir(exist_ok=True)
    _atomic_json(reports / 'campaign-summary.json', result)
    lines = ['# ' + plan.get('title', '八小时最小自进化报告'), '',
             f"状态：{state.get('status', 'preparing')}；开始：{state.get('started_at', '未开始')}；结束时间：{state.get('deadline', '未设定')}", '',
             f"干净阶段完整配对：{len(complete)}；观测到正向差值：{len(improvements)}。",
             {'observed_small_sample_gain': '仅为固定小样本上的观测改善，不证明泛化提升。',
              'no_measured_gain': '完整对照未发现成功率提高。',
              'no_complete_comparison': '尚无完整对照，不能宣称导航改善。'}[result['conclusion']], '',
             '试运行与干净阶段分开记录；以下成功率仅以有效结果计算，未运行和无效测量不改写为失败或成功。']
    for phase in phases:
        lines += ['', f"## {phase['id']} · {phase['status']}", '', f"记录：{phase['root']}", '']
        if phase['status'] == 'not_started':
            continue
        lines += ['| Scope | 候选 | Split | 有效/计划 | 成功 | SR | 未运行 | 无效尝试 |',
                  '|---|---|---|---:|---:|---:|---:|---:|']
        for row in phase['results']:
            sr = '未知' if row['sr'] is None else f"{row['sr']:.1%}"
            lines.append(f"| {row['scope']} | {row['candidate_id']} | {row['split']} | {row['valid']}/{row['planned']} | {row['successes']} | {sr} | {row['unrun']} | {row['infra_failures']} |")
        lines += ['', '| 候选 | 父版本 | 提示词字节 | 完整源码 |', '|---|---|---:|---|']
        for row in phase['candidates']:
            lines.append(f"| {row['id']} | {row.get('parent_id') or 'seed'} | {row['prompt_bytes']} | {row['artifact']} |")
        lines += ['', '| Provider | Model | 已知 input | 已知 output | 缺失计量记录 |', '|---|---|---:|---:|---:|']
        for row in phase['usage']:
            lines.append(f"| {row['provider']} | {row['model']} | {row['input_tokens']} | {row['output_tokens']} | {row['unknown_requests']} |")
        resources = phase['resources']
        lines += ['', 'GPU 事实：`' + json.dumps(resources, ensure_ascii=False) + '`。未知用量不按零收费。',
                  '任务终态：`' + json.dumps(phase['tasks_by_state'], ensure_ascii=False) + '`。']
        if phase['blocked_tasks']:
            lines += ['', '不可用或等待外部依赖的任务：', '']
            for task in phase['blocked_tasks']:
                failure = task.get('failure') or {}
                lines.append(f"- {task['scope']} / {task['id']}：{failure.get('code', 'UNKNOWN')} · {failure.get('message', task['state'])}")
        if phase['videos']:
            lines += ['', '观测帧回放（原生图像序列，不是连续渲染录像）：', '']
            lines.extend(f'- [{Path(p).name}]({p})' for p in phase['videos'][-8:])
    lines += ['', '完整费用换算与实时原生对话见 Dashboard；缓存 input 是 input 的子集，不重复累加。',
              '该报告不自动晋级候选，不改变任务表，不调用模型。', '']
    target = reports / 'campaign-summary.md'
    temporary = target.with_suffix('.tmp')
    temporary.write_text('\n'.join(lines))
    temporary.replace(target)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--campaign', required=True)
    args = parser.parse_args()
    result = summarize(args.campaign)
    print(json.dumps({'status': result['campaign'].get('status'), 'conclusion': result['conclusion'],
                      'report': str(Path(args.campaign) / 'reports/campaign-summary.md')}))


if __name__ == '__main__':
    main()
