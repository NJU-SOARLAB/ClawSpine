/** Build native list rows, including the main-view lease for a selected session. */
export function sessionList<T extends { current?: string | undefined; byId?: Record<string, object> }>(state: T) {
  const { current, byId = {}, ...rest } = state;
  const ids = new Set([...Object.keys(byId), ...(current ? [current] : [])]);
  return { ...rest, byId: Object.fromEntries([...ids].map(id => [id, {
    ...byId[id], id, retainedBy: id === current ? { mainView: 1 } : {},
  }])) };
}
