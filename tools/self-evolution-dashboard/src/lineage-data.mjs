// View-only normalization. Never infer a paired experiment from a model name,
// fill missing measurements, or rewrite the event / usage records.
export const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const hasOwn = (value, key) => isRecord(value) && Object.hasOwn(value, key);

// Keep both map keys and values: keys often carry model or receipt identity.
export function entriesOf(value, recordKeys = []) {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.map((value, index) => ({key: String(index), value}));
  if (isRecord(value)) {
    if (recordKeys.some(key => hasOwn(value, key))) return [{key: '0', value}];
    return Object.entries(value).map(([key, value]) => ({key, value}));
  }
  return [{key: '0', value}];
}

export function modelRows(value) {
  return entriesOf(value, ['model', 'baseline', 'candidate']).map(({key, value: row}) => ({
    key,
    model: isRecord(row) && row.model != null ? row.model : (Array.isArray(value) || !isRecord(value) ? null : key),
    // A standalone observation remains a standalone observation, including nulls
    // and false values. Only explicit arm records identify a comparison.
    comparison: isRecord(row) && (hasOwn(row, 'baseline') || hasOwn(row, 'candidate')),
    value: row,
  }));
}

export function safeText(value, missing = '未知') {
  if (value === null || value === undefined) return missing;
  if (typeof value !== 'object') return String(value);
  try { return JSON.stringify(value); } catch { return '[无法序列化的记录]'; }
}

export function formatNumber(value) {
  if (value === null || value === undefined || value === '') return '未知';
  if (typeof value !== 'number' && typeof value !== 'string') return safeText(value);
  const number = Number(value);
  return Number.isFinite(number) ? number.toLocaleString('zh-CN', {maximumFractionDigits: 6}) : safeText(value);
}

export function formatPercent(value) {
  if (value === null || value === undefined || value === '') return '未知';
  return (typeof value === 'number' || typeof value === 'string') && Number.isFinite(Number(value))
    ? (Number(value) * 100).toFixed(2) + '%' : safeText(value);
}
