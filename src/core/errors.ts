/**
 * Typed errors. Every failure that crosses a module boundary is turned into a
 * VigilError with a stable `code`, so the UI can show a helpful message and
 * the poller can decide whether to retry.
 */

export type ErrorCode =
  | 'CONFIG_INVALID'
  | 'NETWORK'
  | 'DNS'
  | 'CONNECTION_REFUSED'
  | 'TIMEOUT'
  | 'TLS'
  | 'PROXY'
  | 'AUTH'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'HTTP'
  | 'PARSE'
  | 'ACTION_FAILED'
  | 'UNSUPPORTED'
  | 'UNKNOWN';

const RETRYABLE: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'NETWORK',
  'DNS',
  'CONNECTION_REFUSED',
  'TIMEOUT',
  'PROXY',
  'HTTP',
]);

export class VigilError extends Error {
  readonly code: ErrorCode;
  readonly status?: number;
  readonly details?: string;

  constructor(code: ErrorCode, message: string, opts: { cause?: unknown; status?: number; details?: string } = {}) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'VigilError';
    this.code = code;
    this.status = opts.status;
    this.details = opts.details;
  }

  /** Whether trying again later might succeed without the user changing anything. */
  get retryable(): boolean {
    if (this.code === 'HTTP' && this.status !== undefined) {
      return this.status >= 500 || this.status === 429 || this.status === 408;
    }
    return RETRYABLE.has(this.code);
  }

  toJSON(): { code: ErrorCode; message: string; status?: number; details?: string } {
    return { code: this.code, message: this.message, status: this.status, details: this.details };
  }
}

const TLS_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_NOT_YET_VALID',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'EPROTO',
]);

/** Convert any thrown value into a VigilError, preserving VigilErrors as-is. */
export function toVigilError(err: unknown, context?: string): VigilError {
  if (err instanceof VigilError) return err;
  const prefix = context ? `${context}: ` : '';
  const e = err as { code?: string; message?: string } | undefined;
  const msg = e?.message ?? String(err);
  // Some libraries (e.g. the SOCKS client) re-wrap errors and drop `code`.
  const code = e?.code ?? /\b(E[A-Z]{3,}|ERR_[A-Z_]+|[A-Z_]+_CERT[A-Z_]*)\b/.exec(msg)?.[1];

  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new VigilError('DNS', `${prefix}host name could not be resolved (${msg})`, { cause: err });
  }
  if (code === 'ECONNREFUSED') {
    return new VigilError('CONNECTION_REFUSED', `${prefix}connection refused (${msg})`, { cause: err });
  }
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') {
    return new VigilError('TIMEOUT', `${prefix}timed out (${msg})`, { cause: err });
  }
  if (code && TLS_CODES.has(code)) {
    return new VigilError(
      'TLS',
      `${prefix}TLS error: ${msg}. If the server uses a self-signed certificate, add its CA or enable "Ignore certificate errors".`,
      { cause: err },
    );
  }
  if (/socks/i.test(msg) || /proxy/i.test(msg)) {
    return new VigilError('PROXY', `${prefix}proxy error: ${msg}`, { cause: err });
  }
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return new VigilError('NETWORK', `${prefix}network error (${msg})`, { cause: err });
  }
  return new VigilError('UNKNOWN', `${prefix}${msg}`, { cause: err });
}

/** Message suitable for showing to a user. */
export function describeError(err: unknown): string {
  return toVigilError(err).message;
}
