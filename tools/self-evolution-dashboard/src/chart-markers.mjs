/** Select visible hit targets, never alter the underlying line or exported facts. */
export function markerPoints(points, limit = 240) {
  if (points.length <= limit) return points;
  const selected = new Set([0, points.length - 1]);
  const buckets = Math.max(1, Math.floor((limit - 2) / 2));
  for (let b = 0; b < buckets; b++) {
    const start = Math.floor(b * points.length / buckets);
    const end = Math.floor((b + 1) * points.length / buckets);
    let min = start, max = start;
    for (let i = start + 1; i < end; i++) {
      if (Number(points[i].value) < Number(points[min].value)) min = i;
      if (Number(points[i].value) > Number(points[max].value)) max = i;
    }
    selected.add(min); selected.add(max);
  }
  return [...selected].sort((a,b) => a-b).map(index => points[index]);
}
