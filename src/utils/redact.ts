/**
 * Replace the value of every key that looks like a credential with
 * "[redacted]", recursively. Used before CLI commands print records as JSON.
 */
const SECRET_KEY_RE = /(token|secret|password|apikey|api_key)/i;

export function redactSecrets<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((v) => redactSecrets(v)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY_RE.test(k) ? "[redacted]" : redactSecrets(v);
    }
    return out as unknown as T;
  }
  return value;
}
