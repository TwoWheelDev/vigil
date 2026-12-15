import { describe, expect, it } from 'vitest';
import { VigilError, describeError, toVigilError } from '../src/core/errors';

describe('toVigilError', () => {
  it('keeps VigilErrors unchanged', () => {
    const e = new VigilError('AUTH', 'nope');
    expect(toVigilError(e)).toBe(e);
  });

  it.each([
    ['ENOTFOUND', 'DNS'],
    ['EAI_AGAIN', 'DNS'],
    ['ECONNREFUSED', 'CONNECTION_REFUSED'],
    ['ETIMEDOUT', 'TIMEOUT'],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', 'TLS'],
    ['CERT_HAS_EXPIRED', 'TLS'],
    ['ECONNRESET', 'NETWORK'],
    ['EHOSTUNREACH', 'NETWORK'],
  ])('maps %s to %s', (code, expected) => {
    const err = Object.assign(new Error('boom'), { code });
    expect(toVigilError(err).code).toBe(expected);
  });

  it('recognises proxy errors by message', () => {
    expect(toVigilError(new Error('Socks5 proxy rejected connection')).code).toBe('PROXY');
  });

  it('adds context and keeps the cause', () => {
    const cause = new Error('weird');
    const e = toVigilError(cause, 'mon01');
    expect(e.code).toBe('UNKNOWN');
    expect(e.message).toBe('mon01: weird');
    expect(e.cause).toBe(cause);
  });

  it('handles non-Error values', () => {
    expect(describeError('plain string')).toBe('plain string');
  });

  it('suggests a fix for TLS failures', () => {
    const e = toVigilError(Object.assign(new Error('self signed'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' }));
    expect(e.message).toMatch(/Ignore certificate errors/);
  });
});

describe('VigilError.retryable', () => {
  it('retries transient network failures', () => {
    expect(new VigilError('TIMEOUT', 'x').retryable).toBe(true);
    expect(new VigilError('CONNECTION_REFUSED', 'x').retryable).toBe(true);
  });

  it('does not retry problems that need the user', () => {
    expect(new VigilError('AUTH', 'x').retryable).toBe(false);
    expect(new VigilError('TLS', 'x').retryable).toBe(false);
    expect(new VigilError('CONFIG_INVALID', 'x').retryable).toBe(false);
  });

  it('retries 5xx and 429 but not other 4xx', () => {
    expect(new VigilError('HTTP', 'x', { status: 503 }).retryable).toBe(true);
    expect(new VigilError('HTTP', 'x', { status: 429 }).retryable).toBe(true);
    expect(new VigilError('HTTP', 'x', { status: 400 }).retryable).toBe(false);
  });

  it('serialises to JSON for IPC', () => {
    expect(new VigilError('HTTP', 'bad', { status: 500, details: 'd' }).toJSON()).toEqual({
      code: 'HTTP',
      message: 'bad',
      status: 500,
      details: 'd',
    });
  });
});
