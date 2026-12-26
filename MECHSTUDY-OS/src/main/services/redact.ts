/**
 * Redact sensitive secrets from logs, error reports, and traces.
 * Deliberately removes API keys, session/bearer tokens, and passwords.
 */
export function redactSensitiveData(text: string): string {
  if (!text) return text;
  return text
    // Redact Google AI Studio / Gemini API keys
    .replace(/AIzaSy[A-Za-z0-9_-]{33}/g, 'AIzaSy[REDACTED_API_KEY]')
    // Redact OpenRouter API keys
    .replace(/sk-or-(?:v\d+-)?[A-Za-z0-9_-]{16,}/gi, 'sk-or-[REDACTED_OPENROUTER_KEY]')
    // Redact Bearer or Session tokens
    .replace(/(bearer\s+|token[:=]\s*["']?)[a-zA-Z0-9_-]{20,}/gi, '$1[REDACTED_TOKEN]')
    // Redact SMTP or user passwords in connection strings / payloads
    .replace(/(password["']?\s*[:=]\s*["']?)([^"',\s}]+)/gi, '$1[REDACTED_PASSWORD]');
}
