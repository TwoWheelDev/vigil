import type { Agent } from 'node:http';
// socks-proxy-agent 10+ is ESM-only. The main process is CommonJS and loads it
// through require(esm), which Node 22.12+ and Electron 45 (Node 24) support.
import { SocksProxyAgent } from 'socks-proxy-agent';
import type { ProxyConfig } from '../shared/types';
import { VigilError } from './errors';

/** Build the socks URL for a proxy config. Credentials are URL-encoded. */
export function socksUrl(proxy: ProxyConfig): string {
  if (!proxy.host) throw new VigilError('CONFIG_INVALID', 'SOCKS5 proxy host is empty');
  if (!Number.isInteger(proxy.port) || proxy.port < 1 || proxy.port > 65535) {
    throw new VigilError('CONFIG_INVALID', `SOCKS5 proxy port ${proxy.port} is not valid`);
  }
  const scheme = proxy.remoteDns === false ? 'socks5' : 'socks5h';
  const auth = proxy.username
    ? `${encodeURIComponent(proxy.username)}${proxy.password ? `:${encodeURIComponent(proxy.password)}` : ''}@`
    : '';
  const host = proxy.host.includes(':') && !proxy.host.startsWith('[') ? `[${proxy.host}]` : proxy.host;
  return `${scheme}://${auth}${host}:${proxy.port}`;
}

/** Returns an http(s) Agent that tunnels through the configured SOCKS5 proxy, or undefined. */
export function createProxyAgent(proxy: ProxyConfig | undefined, timeoutMs: number): Agent | undefined {
  if (!proxy?.enabled) return undefined;
  return new SocksProxyAgent(socksUrl(proxy), { timeout: timeoutMs });
}
