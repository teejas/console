export interface Diagnostic {
  file: string;
  rule: string;
  message: string;
}

export interface DiagnosticCount extends Diagnostic {
  count: number;
}

export function newDiagnostics(current: DiagnosticCount[], baseline: DiagnosticCount[]) {
  const key = ({ file, rule, message }: Diagnostic) => JSON.stringify([file, rule, message]);
  const allowed = new Map(baseline.map(entry => [key(entry), entry.count]));
  return current.map(entry => ({ ...entry, extra: entry.count - (allowed.get(key(entry)) ?? 0) }))
    .filter(entry => entry.extra > 0);
}
