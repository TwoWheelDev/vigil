import { execFile } from 'node:child_process';
import type { ActionResult, CustomAction, Problem, ServerConfig } from '../shared/types';
import { VigilError } from './errors';
import { compileRegex } from './filters';

export const TEMPLATE_VARIABLES = [
  'HOST',
  'HOSTDISPLAYNAME',
  'SERVICE',
  'SERVICEDISPLAYNAME',
  'STATE',
  'OUTPUT',
  'KIND',
  'SERVER',
  'MONITOR',
  'USERNAME',
  'PASSWORD',
] as const;

export type TemplateVariable = (typeof TEMPLATE_VARIABLES)[number];

const MAX_OUTPUT = 64 * 1024;

export function templateValues(p: Problem, server: Pick<ServerConfig, 'name' | 'url' | 'username' | 'password'>): Record<TemplateVariable, string> {
  return {
    HOST: p.host,
    HOSTDISPLAYNAME: p.hostDisplayName,
    SERVICE: p.service ?? '',
    SERVICEDISPLAYNAME: p.serviceDisplayName ?? '',
    STATE: p.state,
    OUTPUT: p.output,
    KIND: p.kind,
    SERVER: server.name,
    MONITOR: server.url,
    USERNAME: server.username,
    PASSWORD: server.password,
  };
}

/**
 * Replace $VARIABLE$ placeholders. Unknown variables are left untouched and
 * "$$" yields a literal "$". `encode` is applied to substituted values only.
 */
export function expandTemplate(
  template: string,
  values: Record<string, string>,
  encode: (v: string) => string = (v) => v,
): string {
  return template.replace(/\$\$|\$([A-Z][A-Z0-9_-]*)\$/g, (whole, name: string | undefined) => {
    if (whole === '$$') return '$';
    return name !== undefined && Object.prototype.hasOwnProperty.call(values, name) ? encode(values[name]!) : whole;
  });
}

/** Whether an action applies to a problem on a given server. */
export function actionApplies(action: CustomAction, p: Problem): boolean {
  if (!action.enabled) return false;
  if (action.target !== 'both' && action.target !== p.kind) return false;
  if (action.serverIds.length > 0 && !action.serverIds.includes(p.serverId)) return false;
  try {
    if (action.hostPattern && !compileRegex('action host', action.hostPattern).test(p.host)) return false;
    if (action.servicePattern && !compileRegex('action service', action.servicePattern).test(p.service ?? '')) {
      return false;
    }
  } catch {
    // An invalid pattern never matches; validateAction reports it to the user.
    return false;
  }
  return true;
}

export function validateAction(a: CustomAction): string[] {
  const errors: string[] = [];
  if (!a.name.trim()) errors.push('Action name is empty');
  if (!a.command.trim()) errors.push(`Action "${a.name}": ${a.type === 'url' ? 'URL' : 'command'} is empty`);
  if (a.type === 'url' && !/^https?:\/\//i.test(a.command)) {
    errors.push(`Action "${a.name}": URL must start with http:// or https://`);
  }
  for (const [label, pattern] of [
    ['host', a.hostPattern],
    ['service', a.servicePattern],
  ] as const) {
    if (!pattern) continue;
    try {
      compileRegex(`action ${label}`, pattern);
    } catch (err) {
      errors.push(`Action "${a.name}": ${(err as Error).message}`);
    }
  }
  if (!(a.timeoutMs > 0)) errors.push(`Action "${a.name}": timeout must be positive`);
  return errors;
}

/** Build the URL for a 'url' action, percent-encoding substituted values. */
export function buildActionUrl(action: CustomAction, values: Record<string, string>): string {
  const url = expandTemplate(action.command, values, encodeURIComponent);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new VigilError('ACTION_FAILED', `Action "${action.name}" produced an invalid URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new VigilError('ACTION_FAILED', `Action "${action.name}" may only open http(s) URLs`);
  }
  return parsed.toString();
}

function truncate(s: string): string {
  return s.length > MAX_OUTPUT ? `${s.slice(0, MAX_OUTPUT)}\n… (truncated)` : s;
}

/**
 * Run a 'command' action. The program is started directly (no shell), with
 * each argument expanded separately, so plugin output or host names can
 * never inject shell syntax.
 */
export function runCommandAction(
  action: CustomAction,
  values: Record<string, string>,
  exec: typeof execFile = execFile,
): Promise<ActionResult> {
  const file = expandTemplate(action.command, values);
  const args = action.args.map((a) => expandTemplate(a, values));
  return new Promise((resolve) => {
    exec(
      file,
      args,
      { timeout: action.timeoutMs, windowsHide: true, maxBuffer: MAX_OUTPUT * 4, encoding: 'utf8' },
      (err, stdout, stderr) => {
        const out = truncate(String(stdout ?? ''));
        const errOut = truncate(String(stderr ?? ''));
        if (!err) {
          resolve({ ok: true, exitCode: 0, stdout: out, stderr: errOut });
          return;
        }
        const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string; code?: unknown };
        let message: string;
        if (e.code === 'ENOENT') message = `Program not found: ${file}`;
        else if (e.code === 'EACCES') message = `Permission denied running ${file}`;
        else if (e.killed || e.signal === 'SIGTERM') message = `Timed out after ${Math.round(action.timeoutMs / 1000)}s`;
        else if (typeof e.code === 'number') message = `Exited with code ${e.code}`;
        else message = e.message;
        resolve({
          ok: false,
          exitCode: typeof e.code === 'number' ? e.code : null,
          stdout: out,
          stderr: errOut,
          error: message,
        });
      },
    );
  });
}

/**
 * URL of the monitoring web UI for a problem. `webUiUrl` may contain the
 * usual $HOST$ / $SERVICE$ variables; Icinga 1 falls back to extinfo.cgi.
 */
export function webUiUrlFor(p: Problem, server: ServerConfig): string | undefined {
  const values = templateValues(p, server);
  if (server.webUiUrl) {
    return buildActionUrl(
      { id: 'web', name: 'Web UI', enabled: true, type: 'url', command: server.webUiUrl, args: [], target: 'both', serverIds: [], timeoutMs: 1 },
      values,
    );
  }
  if (server.type === 'icingaweb2') {
    const base = server.url.replace(/\/+$/, '');
    if (server.icingaWebBackend === 'monitoring') {
      const q = new URLSearchParams(p.kind === 'service' ? { host: p.host, service: p.service ?? '' } : { host: p.host });
      return `${base}/monitoring/${p.kind}/show?${q.toString()}`;
    }
    const q = new URLSearchParams(p.kind === 'service' ? { name: p.service ?? '', 'host.name': p.host } : { name: p.host });
    return `${base}/icingadb/${p.kind}?${q.toString()}`;
  }
  if (server.type === 'icinga1') {
    const base = server.url.replace(/\/+$/, '');
    const q = new URLSearchParams(
      p.kind === 'service' ? { type: '2', host: p.host, service: p.service ?? '' } : { type: '1', host: p.host },
    );
    return `${base}/extinfo.cgi?${q.toString()}`;
  }
  return undefined;
}
