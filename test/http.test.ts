import { afterEach, describe, expect, it } from 'vitest';
import { VigilError } from '../src/core/errors';
import { HttpClient, joinUrl, parseJson } from '../src/core/http';
import { serverConfig } from './helpers/factories';
import { MockServer, TEST_CERT, freePort, sendJson, startMockServer } from './helpers/http-server';

let server: MockServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function expectCode(p: Promise<unknown>, code: string): Promise<VigilError> {
  const err = await p.then(
    () => {
      throw new Error('expected rejection');
    },
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(VigilError);
  expect((err as VigilError).code).toBe(code);
  return err as VigilError;
}

describe('joinUrl', () => {
  it('keeps the base path and query', () => {
    expect(joinUrl('https://mon/icinga/cgi-bin/', '/status.cgi?x=1').toString()).toBe(
      'https://mon/icinga/cgi-bin/status.cgi?x=1',
    );
  });

  it('rejects invalid and non-http URLs', () => {
    expect(() => joinUrl('not a url', 'x')).toThrow(/not a valid URL/);
    expect(() => joinUrl('ftp://mon', 'x')).toThrow(/http:\/\/ or https:\/\//);
  });
});

describe('parseJson', () => {
  it('explains HTML responses', () => {
    try {
      parseJson('<html><body>Login</body></html>', 'status.cgi');
      expect.unreachable();
    } catch (e) {
      expect((e as VigilError).code).toBe('PARSE');
      expect((e as VigilError).message).toMatch(/returned HTML/);
      expect((e as VigilError).details).toContain('<html>');
    }
  });
});

describe('HttpClient', () => {
  it('sends basic auth, query and JSON body', async () => {
    server = await startMockServer((_req, res) => sendJson(res, { ok: true }));
    const c = new HttpClient(serverConfig({ url: `${server.url}/base`, username: 'u', password: 'p:w' }));
    const data = await c.json({ method: 'POST', path: 'x', query: { a: 1, b: undefined }, json: { k: 'v' } });
    expect(data).toEqual({ ok: true });
    const r = server.requests[0]!;
    expect(r.path).toBe('/base/x');
    expect(r.query.get('a')).toBe('1');
    expect(r.query.has('b')).toBe(false);
    expect(r.headers.authorization).toBe('Basic ' + Buffer.from('u:p:w').toString('base64'));
    expect(r.headers['content-type']).toBe('application/json');
    expect(r.headers.accept).toBe('application/json');
    expect(JSON.parse(r.body)).toEqual({ k: 'v' });
  });

  it('sends form bodies', async () => {
    server = await startMockServer((_req, res) => res.end('ok'));
    const c = new HttpClient(serverConfig({ url: server.url }));
    await c.request({ method: 'POST', path: 'cmd', form: { a: 'x y', b: undefined } });
    expect(server.requests[0]!.body).toBe('a=x+y');
  });

  it('omits auth when no user name is set', async () => {
    server = await startMockServer((_req, res) => res.end('ok'));
    await new HttpClient(serverConfig({ url: server.url, username: '' })).request({ path: '/' });
    expect(server.requests[0]!.headers.authorization).toBeUndefined();
  });

  it.each([
    [401, 'AUTH'],
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
    [500, 'HTTP'],
  ])('maps HTTP %i to %s', async (status, code) => {
    server = await startMockServer((_req, res) => sendJson(res, { error: 'x' }, status));
    const e = await expectCode(new HttpClient(serverConfig({ url: server.url })).json({ path: '/' }), code);
    expect(e.status).toBe(status);
  });

  it('reports invalid JSON as PARSE', async () => {
    server = await startMockServer((_req, res) => res.end('{not json'));
    await expectCode(new HttpClient(serverConfig({ url: server.url })).json({ path: '/' }), 'PARSE');
  });

  it('times out slow servers', async () => {
    server = await startMockServer(() => undefined /* never answers */);
    const c = new HttpClient(serverConfig({ url: server.url, timeoutMs: 200 }));
    const e = await expectCode(c.request({ path: '/' }), 'TIMEOUT');
    expect(e.retryable).toBe(true);
  });

  it('reports refused connections', async () => {
    const port = await freePort();
    await expectCode(
      new HttpClient(serverConfig({ url: `http://127.0.0.1:${port}` })).request({ path: '/' }),
      'CONNECTION_REFUSED',
    );
  });

  it('reports unresolvable host names', async () => {
    await expectCode(
      new HttpClient(serverConfig({ url: 'http://does-not-exist.invalid', timeoutMs: 5000 })).request({ path: '/' }),
      'DNS',
    );
  });

  describe('TLS', () => {
    it('rejects self-signed certificates by default', async () => {
      server = await startMockServer((_req, res) => sendJson(res, {}), { tls: true });
      await expectCode(new HttpClient(serverConfig({ url: server.url })).json({ path: '/' }), 'TLS');
    });

    it('accepts them when insecureTls is set', async () => {
      server = await startMockServer((_req, res) => sendJson(res, { ok: 1 }), { tls: true });
      await expect(new HttpClient(serverConfig({ url: server.url, insecureTls: true })).json({ path: '/' })).resolves.toEqual({ ok: 1 });
    });

    it('accepts them when the CA is configured', async () => {
      server = await startMockServer((_req, res) => sendJson(res, { ok: 2 }), { tls: true });
      await expect(new HttpClient(serverConfig({ url: server.url, caCert: TEST_CERT })).json({ path: '/' })).resolves.toEqual({ ok: 2 });
    });
  });
});
