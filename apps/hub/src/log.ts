/**
 * Structured JSON logs. Never pass secrets, emails, report contents or request bodies: only IDs, routes,
 * statuses and durations.
 */
export type LogFields = Record<string, string | number | boolean | null | undefined>;

export interface Logger {
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

export function jsonLogger(write: (line: string) => void = (l) => process.stdout.write(l)): Logger {
  const emit = (level: string, msg: string, fields: LogFields = {}) => write(`${JSON.stringify({ t: new Date().toISOString(), level, msg, ...fields })}\n`);
  return { info: (m, f) => emit('info', m, f), warn: (m, f) => emit('warn', m, f), error: (m, f) => emit('error', m, f) };
}

export const silentLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/**
 * Credential shapes that must never reach a log, whatever quoted them: Stripe keys and OAuth refresh tokens, webhook
 * signing secrets, the hub's own API tokens (bck_) and session secrets (bcs_), and bearer tokens. Kept here, next to
 * errorText, so a new credential type the hub handles is added in one place (docs/legal/DEVELOPMENT_SAFETY_RULES.md).
 */
const SECRET_SHAPES: RegExp[] = [
  /\b(?:sk|rk|pk)_(?:test|live)_[A-Za-z0-9]+/g,
  /\b(?:rt|whsec|bck|bcs)_[A-Za-z0-9_-]{8,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
];

/** Takes credential-shaped strings out of a text (see SECRET_SHAPES). */
export function redactSecrets(text: string): string {
  return SECRET_SHAPES.reduce((t, re) => t.replace(re, '[secret]'), text);
}

/**
 * An error's text for a log line. The mailer's own errors carry no address, but an error passed up from a library
 * can quote the recipient, a URL with a secret in it ("550 <someone@example.com> rejected") or a key, and logs must
 * hold none of them: anything shaped like a credential, an email address or a URL is taken out, and the text is cut
 * to 200 characters.
 */
export function errorText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return redactSecrets(message).replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]').replace(/[^\s<>()"',;:]+@[^\s<>()"',;:]+/g, '[address]').slice(0, 200);
}
