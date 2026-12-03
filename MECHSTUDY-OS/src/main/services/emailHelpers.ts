export function normalizeSmtpPassword(smtpHost: string | undefined, rawPass: string): string {
  const trimmed = String(rawPass ?? '').trim();
  const host = (smtpHost || 'smtp.gmail.com').toLowerCase();
  // Google displays 16-character App Passwords in four 4-char space-separated groups;
  // nodemailer requires the 16 characters without whitespace.
  if (host.includes('gmail')) {
    return trimmed.replace(/\s+/g, '');
  }
  return trimmed;
}

export function formatSmtpError(err: unknown, smtpHost?: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown SMTP error');
  const lower = raw.toLowerCase();
  const isGmail = (smtpHost || 'smtp.gmail.com').toLowerCase().includes('gmail');

  if (
    lower.includes('eauth') ||
    lower.includes('535') ||
    lower.includes('username and password not accepted') ||
    lower.includes('invalid login') ||
    lower.includes('application-specific password required')
  ) {
    return isGmail
      ? 'Gmail rejected the login. Turn on 2-Step Verification and paste a 16-character Google App Password (not your normal Gmail password).'
      : 'SMTP authentication failed. Double-check your SMTP username and password.';
  }

  if (
    lower.includes('econnrefused') ||
    lower.includes('etimedout') ||
    lower.includes('enotfound') ||
    lower.includes('eai_again') ||
    lower.includes('esocket')
  ) {
    return 'Could not reach the mail server. Check your internet connection, SMTP host, and port.';
  }

  return raw;
}
