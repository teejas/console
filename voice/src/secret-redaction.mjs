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
const compile = (source, global = false) => new RegExp(source.replace(/^\(\?i\)/, ''),
  `${source.startsWith('(?i)') ? 'i' : ''}${global ? 'g' : ''}`);
const matchers = SECRET_TOKEN_PATTERNS.map(source => compile(source));
export const containsSecret = value => matchers.some(regex => regex.test(value));

export function redactSecrets(value) {
  let text = String(value);
  for (const [index, source] of SECRET_TOKEN_PATTERNS.entries()) {
    const regex = compile(source, true);
    // Preserve delimiters consumed by the RE2-compatible AWS-secret pattern, and
    // repeat to catch adjacent secrets sharing the same delimiter.
    let previous;
    do {
      previous = text;
      text = text.replace(regex, match => index === 6
        ? `${/^[^A-Za-z0-9/+]/.test(match) ? match[0] : ''}[redacted]${/[^A-Za-z0-9/+=]$/.test(match) ? match.at(-1) : ''}`
        : '[redacted]');
    } while (text !== previous);
  }
  return text;
}
