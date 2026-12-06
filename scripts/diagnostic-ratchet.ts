export function newDiagnostics(current, baseline) {
  const key = ({ file, rule, message }) => JSON.stringify([file, rule, message]);
  const allowed = new Map(baseline.map(entry => [key(entry), entry.count]));
  return current.map(entry => ({ ...entry, extra: entry.count - (allowed.get(key(entry)) ?? 0) }))
    .filter(entry => entry.extra > 0);
}
