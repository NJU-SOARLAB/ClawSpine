export const dashboardTabs = [
  ['overview', '◈', '实验总览'], ['oversight', '◎', '监督与对话'],
  ['development', '↗', '开发任务对照'], ['metrics', '▥', '指标与模型'],
  ['usage', '◉', 'Token 消耗及费用'], ['integrity', '◈', 'Model Integrity'],
  ['expenses', '¥', '费用'], ['evolution', '⤴', '进化谱系'],
  ['workers', '⌁', '任务与资源'], ['demos', '▷', '任务 Demo'],
  ['codex', '⌘', 'Codex执行记录'], ['reports', '▤', '报告与同步'],
];
const aliases = {smoke: 'overview', tasks: 'workers', lineage: 'evolution', results: 'metrics', comparisons: 'metrics', events: 'oversight'};
export function dashboardTab(hash) {
  const id = String(hash || '').replace(/^#/, '');
  return dashboardTabs.some(([key]) => key === id) ? id : aliases[id] || 'overview';
}
export const tabTitles = {
  overview: '赛博机神指导下的光荣进化', oversight: '运行监督与持续对话',
  development: '看见每次开发任务的结果', metrics: 'Benchmark 成绩是否在进步',
  usage: 'Token 消耗及费用', integrity: '模型完整性与降智检测', expenses: '资源消耗与费用口径',
  evolution: '把可验证假设变为进步', workers: '每个任务，都有据可查',
  demos: '看见真实的执行过程', codex: '看见外层 Codex 如何推进实验', reports: '同源快照，一致的记录',
};
export function archiveUrl(dashboard, origin) {
  if (dashboard?.archive_url) return dashboard.archive_url;
  if (origin && Number.isInteger(dashboard?.archive_port) && dashboard.archive_port > 0 && dashboard.archive_port <= 65535) {
    const url = new URL(origin); url.port = String(dashboard.archive_port); url.pathname = '/'; url.search = ''; url.hash = '';
    return url.href;
  }
  return '/history/';
}
