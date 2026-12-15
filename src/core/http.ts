import http from 'node:http';
import https from 'node:https';
import type { ServerConfig } from '../shared/types';
import { VigilError, toVigilError } from './errors';
import { createProxyAgent } from './proxy';

export interface HttpRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Path relative to the server base URL, may include a query string. */
  path: string;
  /**
   * Absolute URL to use instead of `path` (e.g. a form action). Must have the
   * same origin as the server URL so credentials never leak elsewhere.
   */
  absoluteUrl?: string;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  /** JSON body (sets Content-Type: application/json). */
  json?: unknown;
  /** Form body (sets Content-Type: application/x-www-form-urlencoded). */
  form?: Record<string, string | number | boolean | undefined>;
}

export interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

const MAX_BODY_BYTES = 64 * 1024 * 1024;

export type HttpClientOptions = Pick<
  ServerConfig,
  'url' | 'username' | 'password' | 'insecureTls' | 'caCert' | 'timeoutMs' | 'proxy'
>;

function encodeParams(params: Record<string, string | number | boolean | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) sp.append(k, String(v));
  }
  return sp.toString();
}

/** Joins a base URL and a relative path, keeping any path prefix of the base. */
export function joinUrl(base: string, path: string): URL {
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    throw new VigilError('CONFIG_INVALID', `Server URL "${base}" is not a valid URL`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new VigilError('CONFIG_INVALID', `Server URL must start with http:// or https:// (got ${u.protocol})`);
  }
  const basePath = u.pathname.replace(/\/+$/, '');
  const [p, q] = path.split('?', 2) as [string, string | undefined];
  u.pathname = `${basePath}/${p.replace(/^\/+/, '')}`;
  u.search = q ? `?${q}` : '';
  return u;
}

/**
 * Minimal HTTP client on top of node:http/https with basic auth, TLS options,
 * SOCKS5 proxy support, an overall timeout and error mapping.
 */
export class HttpClient {
  private readonly agent: http.Agent | undefined;

  constructor(private readonly opts: HttpClientOptions) {
    this.agent = createProxyAgent(opts.proxy, opts.timeoutMs);
  }

  async request(req: HttpRequest): Promise<HttpResponse> {
    const url = req.absoluteUrl ? this.sameOrigin(req.absoluteUrl) : joinUrl(this.opts.url, req.path);
    if (req.query) {
      const extra = encodeParams(req.query);
      if (extra) url.search = url.search ? `${url.search}&${extra}` : `?${extra}`;
    }

    const headers: Record<string, string> = { 'User-Agent': 'Vigil/0.1', ...req.headers };
    let body: string | undefined;
    if (req.json !== undefined) {
      body = JSON.stringify(req.json);
      headers['Content-Type'] = 'application/json';
    } else if (req.form) {
      body = encodeParams(req.form);
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    if (body !== undefined) headers['Content-Length'] = String(Buffer.byteLength(body));
    if (this.opts.username) {
      headers['Authorization'] =
        'Basic ' + Buffer.from(`${this.opts.username}:${this.opts.password ?? ''}`).toString('base64');
    }

    const isHttps = url.protocol === 'https:';
    const lib = isHttps ? https : http;
    const context = this.opts.proxy?.enabled
      ? `${url.host} (via SOCKS5 proxy ${this.opts.proxy.host}:${this.opts.proxy.port})`
      : url.host;

    return new Promise<HttpResponse>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };

      const options: https.RequestOptions = {
        method: req.method ?? 'GET',
        headers,
        agent: this.agent,
      };
      if (isHttps) {
        options.rejectUnauthorized = !this.opts.insecureTls;
        if (this.opts.caCert) options.ca = this.opts.caCert;
      }

      const r = lib.request(url, options, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_BODY_BYTES) {
            r.destroy();
            finish(() =>
              reject(new VigilError('HTTP', `${context}: response larger than ${MAX_BODY_BYTES} bytes`)),
            );
            return;
          }
          chunks.push(c);
        });
        res.on('end', () =>
          finish(() =>
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }),
          ),
        );
        res.on('error', (err) => finish(() => reject(this.mapError(err, context))));
      });

      const timer = setTimeout(() => {
        r.destroy();
        finish(() =>
          reject(new VigilError('TIMEOUT', `${context}: no response within ${Math.round(this.opts.timeoutMs / 1000)}s`)),
        );
      }, this.opts.timeoutMs);

      r.on('error', (err) => finish(() => reject(this.mapError(err, context))));
      if (body !== undefined) r.write(body);
      r.end();
    });
  }

  private sameOrigin(absolute: string): URL {
    const base = joinUrl(this.opts.url, '');
    let u: URL;
    try {
      u = new URL(absolute, base);
    } catch {
      throw new VigilError('HTTP', `Invalid URL "${absolute}"`);
    }
    if (u.origin !== base.origin) {
      throw new VigilError('HTTP', `Refusing to send credentials to ${u.origin}, which is not ${base.origin}`);
    }
    return u;
  }

  /** Distinguish "cannot reach the proxy" from "cannot reach the server". */
  private mapError(err: unknown, context: string): VigilError {
    const e = toVigilError(err, context);
    const proxy = this.opts.proxy;
    if (!proxy?.enabled || e.code === 'PROXY' || e.code === 'TLS') return e;
    const raw = String((err as Error)?.message ?? err);
    if (raw.includes(`${proxy.host}:${proxy.port}`)) {
      return new VigilError('PROXY', `Cannot reach SOCKS5 proxy ${proxy.host}:${proxy.port}: ${raw}`, { cause: err });
    }
    return e;
  }

  /** Performs a request and throws a VigilError on any non-2xx status. */
  async requestOk(req: HttpRequest): Promise<HttpResponse> {
    const res = await this.request(req);
    if (res.status >= 200 && res.status < 300) return res;
    throw statusError(res, this.opts.url);
  }

  /** Performs a request, checks the status and parses JSON. */
  async json<T = unknown>(req: HttpRequest): Promise<T> {
    const res = await this.requestOk({ ...req, headers: { Accept: 'application/json', ...req.headers } });
    return parseJson<T>(res.body, req.path);
  }

  destroy(): void {
    this.agent?.destroy();
  }
}

export function parseJson<T>(body: string, what: string): T {
  try {
    return JSON.parse(body) as T;
  } catch (err) {
    const snippet = body.trim().slice(0, 120).replace(/\s+/g, ' ');
    const hint = /^<!doctype|^<html/i.test(body.trim())
      ? ' The server returned HTML; check that the URL points at the right endpoint.'
      : '';
    throw new VigilError('PARSE', `Invalid JSON from ${what}.${hint}`, { cause: err, details: snippet });
  }
}

export function statusError(res: HttpResponse, base: string): VigilError {
  const snippet = res.body.trim().slice(0, 200);
  switch (res.status) {
    case 401:
      return new VigilError('AUTH', `Authentication failed for ${base}: check the user name and password`, {
        status: 401,
        details: snippet,
      });
    case 403:
      return new VigilError('FORBIDDEN', `Access denied by ${base}: the user lacks the required permissions`, {
        status: 403,
        details: snippet,
      });
    case 404:
      return new VigilError('NOT_FOUND', `Endpoint not found on ${base} (HTTP 404): check the server URL`, {
        status: 404,
        details: snippet,
      });
    default:
      return new VigilError('HTTP', `${base} answered HTTP ${res.status}`, { status: res.status, details: snippet });
  }
}
