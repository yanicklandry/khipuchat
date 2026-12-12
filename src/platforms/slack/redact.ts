/** Strips Slack secrets from any text before it reaches a log, error or record. */

const TOKEN_PATTERN = /xox[a-z]-[A-Za-z0-9-]+/g
export const REDACTED = '[redacted]'

/** Replaces every exact secret value and any xox?- token pattern with "[redacted]". */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text
  // Longest first, so a secret that contains another is masked whole.
  const values = [...secrets].filter((s) => s.length >= 4).sort((a, b) => b.length - a.length)
  for (const value of values) {
    out = out.split(value).join(REDACTED)
    // Cookies travel URL-encoded or decoded: mask both forms.
    let decoded = value
    try { decoded = decodeURIComponent(value) } catch { /* not encoded */ }
    if (decoded !== value && decoded.length >= 4) out = out.split(decoded).join(REDACTED)
    const encoded = encodeURIComponent(value)
    if (encoded !== value) out = out.split(encoded).join(REDACTED)
  }
  return out.replace(TOKEN_PATTERN, REDACTED)
}
