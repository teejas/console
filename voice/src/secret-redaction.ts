// RE2-compatible patterns mirrored by the collector's blocked_values policy.
// validate_policy.mjs checks exact parity so producer and collector cannot drift.
export const SECRET_TOKEN_PATTERNS = Object.freeze([
  '(?i)bearer\\s+\\S+',
  '(?i)sk-[a-z0-9_-]{8,}',
  '(?i)gh[pousr]_[a-z0-9]{8,}',
  '(?i)github_pat_[a-z0-9_]{8,}',
  '(?i)xox[abprs]-[a-z0-9-]{8,}',
  '(?:AKIA|ASIA)[A-Z0-9]{16}',
  '(?:^|[^A-Za-z0-9/+])(?:[A-Za-z0-9/+]{40}|[A-Za-z0-9/+]{39}=|[A-Za-z0-9/+]{38}==)(?:$|[^A-Za-z0-9/+=])',
  'eyJ[a-zA-Z0-9_-]+\\.[a-zA-Z0-9_-]+\\.[a-zA-Z0-9_-]+',
]);
const compile = (source: string, global = false): RegExp => new RegExp(source.replace(/^\(\?i\)/, ''),
  `${source.startsWith('(?i)') ? 'i' : ''}${global ? 'g' : ''}`);
export const SECRET_ALLOWED_VALUES = Object.freeze(['^[0-9a-f]{40}$']);
const allowed = SECRET_ALLOWED_VALUES.map(source => new RegExp(source));
const matchers = SECRET_TOKEN_PATTERNS.map(source => compile(source));
const isGitSha = (value: string): boolean => allowed.some(regex => regex.test(value));

interface SecretMatch {
  start: number;
  end: number;
  value: string;
}

function awsSecretMatches(value: string): SecretMatch[] {
  const regex = compile(SECRET_TOKEN_PATTERNS[6], true);
  const matches: SecretMatch[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(value))) {
    const start = match.index + (/^[^A-Za-z0-9/+]/.test(match[0]) ? 1 : 0);
    const end = match.index + match[0].length - (/[^A-Za-z0-9/+=]$/.test(match[0]) ? 1 : 0);
    matches.push({ start, end, value: value.slice(start, end) });
    // Reuse the trailing delimiter for the next adjacent token, including when
    // the previous token was an exempt SHA and did not change the text.
    regex.lastIndex = end;
  }
  return matches;
}
export const containsSecret = (value: string): boolean => matchers.some((regex, index) => index === 6
  ? awsSecretMatches(value).some(match => !isGitSha(match.value)) : regex.test(value));

export function redactSecrets(value: unknown): string {
  let text = String(value);
  for (const [index, source] of SECRET_TOKEN_PATTERNS.entries()) {
    if (index !== 6) { text = text.replace(compile(source, true), '[redacted]'); continue; }
    const parts: string[] = []; let cursor = 0;
    for (const match of awsSecretMatches(text)) {
      if (isGitSha(match.value)) continue;
      parts.push(text.slice(cursor, match.start), '[redacted]'); cursor = match.end;
    }
    text = parts.join('') + text.slice(cursor);
  }
  return text;
}
