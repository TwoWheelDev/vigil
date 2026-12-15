import { afterEach, describe, expect, it } from 'vitest';
import { VigilError } from '../src/core/errors';
import { HttpClient } from '../src/core/http';
import { createProxyAgent, socksUrl } from '../src/core/proxy';
import { serverConfig } from './helpers/factories';
import { MockServer, TEST_CERT, freePort, sendJson, startMockServer } from './helpers/http-server';
import { SocksServer, startSocksServer } from './helpers/socks-server';

let web: MockServer | undefined;
let socks: SocksServer | undefined;
afterEach(async () => {
  await web?.close();
  await socks?.close();
  web = socks = undefined;
});

describe('socksUrl', () => {
  it('uses socks5h (remote DNS) by default', () => {
    expect(socksUrl({ enabled: true, host: 'proxy', port: 1080 })).toBe('socks5h://proxy:1080');
  });

  it('uses socks5 when remote DNS is off', () => {
    expect(socksUrl({ enabled: true, host: 'proxy', port: 1080, remoteDns: false })).toBe('socks5://proxy:1080');
  });

  it('encodes credentials', () => {
    expect(socksUrl({ enabled: true, host: 'p', port: 1, username: 'a@b', password: 'p:/w' })).toBe(
      'socks5h://a%40b:p%3A%2Fw@p:1',
    );
  });

  it('brackets IPv6 addresses', () => {
    expect(socksUrl({ enabled: true, host: '::1', port: 9050 })).toBe('socks5h://[::1]:9050');
  });

  it('rejects bad config', () => {
    expect(() => socksUrl({ enabled: true, host: '', port: 1080 })).toThrow(/host is empty/);
    expect(() => socksUrl({ enabled: true, host: 'p', port: 70000 })).toThrow(/port/);
  });

  it('creates no agent when disabled', () => {
    expect(createProxyAgent({ enabled: false, host: 'p', port: 1 }, 1000)).toBeUndefined();
    expect(createProxyAgent(undefined, 1000)).toBeUndefined();
  });
});

describe('HTTP through a SOCKS5 proxy', () => {
  it('tunnels plain HTTP requests', async () => {
    web = await startMockServer((_req, res) => sendJson(res, { via: 'proxy' }));
    socks = await startSocksServer();
    const c = new HttpClient(
      serverConfig({ url: web.url, proxy: { enabled: true, host: '127.0.0.1', port: socks.port } }),
    );
    await expect(c.json({ path: '/' })).resolves.toEqual({ via: 'proxy' });
    expect(socks.connections).toEqual([`127.0.0.1:${web.port}`]);
  });

  it('resolves names on the proxy with socks5h', async () => {
    web = await startMockServer((_req, res) => sendJson(res, {}));
    socks = await startSocksServer();
    const c = new HttpClient(
      serverConfig({ url: `http://localhost:${web.port}`, proxy: { enabled: true, host: '127.0.0.1', port: socks.port } }),
    );
    await c.json({ path: '/' });
    expect(socks.connections).toEqual([`localhost:${web.port}`]);
  });

  it('tunnels HTTPS and still verifies certificates', async () => {
    web = await startMockServer((_req, res) => sendJson(res, { tls: true }), { tls: true });
    socks = await startSocksServer();
    const proxy = { enabled: true, host: '127.0.0.1', port: socks.port };
    await expect(new HttpClient(serverConfig({ url: web.url, proxy })).json({ path: '/' })).rejects.toMatchObject({
      code: 'TLS',
    });
    await expect(new HttpClient(serverConfig({ url: web.url, proxy, caCert: TEST_CERT })).json({ path: '/' })).resolves.toEqual({
      tls: true,
    });
  });

  it('authenticates with user name and password', async () => {
    web = await startMockServer((_req, res) => sendJson(res, { ok: true }));
    socks = await startSocksServer({ username: 'alice', password: 's3cret' });
    const c = new HttpClient(
      serverConfig({
        url: web.url,
        proxy: { enabled: true, host: '127.0.0.1', port: socks.port, username: 'alice', password: 's3cret' },
      }),
    );
    await expect(c.json({ path: '/' })).resolves.toEqual({ ok: true });
  });

  it('reports wrong proxy credentials as a proxy error', async () => {
    web = await startMockServer((_req, res) => sendJson(res, {}));
    socks = await startSocksServer({ username: 'alice', password: 's3cret' });
    const c = new HttpClient(
      serverConfig({
        url: web.url,
        proxy: { enabled: true, host: '127.0.0.1', port: socks.port, username: 'alice', password: 'wrong' },
      }),
    );
    const err = (await c.json({ path: '/' }).catch((e: unknown) => e)) as VigilError;
    expect(err).toBeInstanceOf(VigilError);
    expect(err.code).toBe('PROXY');
    expect(err.message).toMatch(/via SOCKS5 proxy/);
    expect(socks.authFailures).toBe(1);
  });

  it('reports an unreachable proxy with the proxy in the message', async () => {
    const port = await freePort();
    const c = new HttpClient(
      serverConfig({ url: 'http://example.invalid', proxy: { enabled: true, host: '127.0.0.1', port } }),
    );
    const err = (await c.request({ path: '/' }).catch((e: unknown) => e)) as VigilError;
    expect(err).toBeInstanceOf(VigilError);
    expect(err.message).toContain(`SOCKS5 proxy 127.0.0.1:${port}`);
    expect(err.code).toBe('PROXY');
    expect(err.retryable).toBe(true);
  });

  it('reports a target the proxy cannot reach', async () => {
    const port = await freePort();
    socks = await startSocksServer();
    const c = new HttpClient(
      serverConfig({ url: `http://127.0.0.1:${port}`, proxy: { enabled: true, host: '127.0.0.1', port: socks.port } }),
    );
    const err = (await c.request({ path: '/' }).catch((e: unknown) => e)) as VigilError;
    expect(err).toBeInstanceOf(VigilError);
    expect(['PROXY', 'NETWORK', 'CONNECTION_REFUSED']).toContain(err.code);
  });
});
