// Prompts and replies are saved whole, unlike workspace excerpts, which are
// dropped if they look like they hold a credential. Dropping a whole prompt
// would lose the task, so replace only the credential itself.
const REDACTED = "[redacted credential]";

const wholeMatch: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:nsec1|sk-(?:ant-)?)[A-Za-z0-9_-]{20,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\b(?:gh[opusr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,})/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\b(?:[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9+/=]{20,}|npm_[A-Za-z0-9]{30,}|AIza[A-Za-z0-9_-]{35})/g,
];
// Keep the first group, which says what was there, and replace the value after it.
const valueOnly: RegExp[] = [
  /(\bhooks\.slack\.com\/services\/)[A-Za-z0-9/]{20,}/gi,
  /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:)[^\s/@]+(?=@)/gi,
  /(\bauthorization["']?\s*[:=]\s*["']?(?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
  // A named secret with a long value mixing letters and digits. Ordinary code such
  // as `token = readToken(session)` has no such value and is left alone.
  /(\b[a-z0-9_-]*(?:secret|token|credential|password|passwd|api[_-]?key|private[_-]?key|access[_-]?key|_key|_sk|_sk_hex)["']?\s*[:=]\s*["']?)(?=[A-Za-z0-9_+/=-]*\d)(?=[A-Za-z0-9_+/=-]*[A-Za-z])[A-Za-z0-9_+/=-]{16,}/gi,
  /(\b(?:[A-Z0-9_]+_)?(?:PASS|PWD|PASSWORD)["']?\s*=\s*["']?)[^\s"'$<{(\[]{6,}/g,
];

export const redactCredentials = (value: string): string => {
  let text = value;
  for (const pattern of wholeMatch) text = text.replace(pattern, REDACTED);
  for (const pattern of valueOnly) text = text.replace(pattern, (_match, label: string) => `${label}${REDACTED}`);
  return text;
};

/** Redact every string inside a JSON-like value; keys and other types are unchanged. */
export const redactCredentialsDeep = <T>(value: T, depth = 0): T => {
  if (typeof value === "string") return redactCredentials(value) as T;
  if (!value || typeof value !== "object" || depth > 12) return value;
  if (Array.isArray(value)) return value.map(item => redactCredentialsDeep(item, depth + 1)) as T;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactCredentialsDeep(item, depth + 1)])) as T;
};
