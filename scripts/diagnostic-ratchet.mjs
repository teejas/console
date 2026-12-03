/** @typedef {{file: string, rule: string, message: string, count: number}} Entry */

/** Compare counts of each diagnostic independently; fixed errors cannot hide new errors.
 * @param {Entry[]} current
 * @param {Entry[]} baseline
 * @returns {(Entry & {extra: number})[]}
 */
export function newDiagnostics(current, baseline) {
  const key = ({ file, rule, message }) => JSON.stringify([file, rule, message]);
  const allowed = new Map(baseline.map(entry => [key(entry), entry.count]));
  return current.map(entry => ({ ...entry, extra: entry.count - (allowed.get(key(entry)) ?? 0) }))
    .filter(entry => entry.extra > 0);
}
