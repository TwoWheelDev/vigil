import { describe, expect, it } from 'vitest';
import {
  actionApplies,
  buildActionUrl,
  expandTemplate,
  runCommandAction,
  templateValues,
  validateAction,
} from '../src/core/actions';
import type { CustomAction } from '../src/shared/types';
import { problem, serverConfig } from './helpers/factories';

const action = (over: Partial<CustomAction> = {}): CustomAction => ({
  id: 'a1',
  name: 'SSH',
  enabled: true,
  type: 'command',
  command: process.execPath,
  args: [],
  target: 'both',
  serverIds: [],
  timeoutMs: 5000,
  ...over,
});

const values = templateValues(problem({ host: 'web 01', service: 'HTTP', output: 'a & b' }), serverConfig());

describe('expandTemplate', () => {
  it('substitutes known variables', () => {
    expect(expandTemplate('ssh $HOST$ # $SERVICE$ on $SERVER$', values)).toBe('ssh web 01 # HTTP on Test');
  });

  it('leaves unknown variables and supports $$', () => {
    expect(expandTemplate('$NOPE$ costs $$5', values)).toBe('$NOPE$ costs $5');
  });

  it('encodes substituted values only', () => {
    expect(expandTemplate('https://x/?h=$HOST$&o=$OUTPUT$', values, encodeURIComponent)).toBe(
      'https://x/?h=web%2001&o=a%20%26%20b',
    );
  });

  it('exposes all documented variables', () => {
    expect(Object.keys(values)).toEqual(
      expect.arrayContaining(['HOST', 'SERVICE', 'STATE', 'OUTPUT', 'MONITOR', 'USERNAME', 'PASSWORD']),
    );
  });
});

describe('actionApplies', () => {
  const svc = problem({ host: 'web01', service: 'HTTP' });
  const host = problem({ kind: 'host', host: 'db01', state: 'DOWN' });

  it('respects enabled and target', () => {
    expect(actionApplies(action({ enabled: false }), svc)).toBe(false);
    expect(actionApplies(action({ target: 'host' }), svc)).toBe(false);
    expect(actionApplies(action({ target: 'host' }), host)).toBe(true);
    expect(actionApplies(action({ target: 'service' }), svc)).toBe(true);
  });

  it('restricts by server and patterns', () => {
    expect(actionApplies(action({ serverIds: ['other'] }), svc)).toBe(false);
    expect(actionApplies(action({ serverIds: ['s1'] }), svc)).toBe(true);
    expect(actionApplies(action({ hostPattern: '^db' }), svc)).toBe(false);
    expect(actionApplies(action({ servicePattern: 'http' }), svc)).toBe(true);
  });

  it('never matches with an invalid pattern', () => {
    expect(actionApplies(action({ hostPattern: '([' }), svc)).toBe(false);
  });
});

describe('validateAction', () => {
  it('accepts a good action', () => {
    expect(validateAction(action())).toEqual([]);
  });

  it('lists every problem', () => {
    const errs = validateAction(action({ name: ' ', command: '', hostPattern: '(', timeoutMs: 0 }));
    expect(errs).toHaveLength(4);
  });

  it('requires http(s) for URL actions', () => {
    expect(validateAction(action({ type: 'url', command: 'file:///etc/passwd' }))[0]).toMatch(/http/);
  });
});

describe('buildActionUrl', () => {
  it('builds an encoded URL', () => {
    expect(buildActionUrl(action({ type: 'url', command: 'https://grafana/d?var-host=$HOST$' }), values)).toBe(
      'https://grafana/d?var-host=web%2001',
    );
  });

  it('refuses non-http URLs even after expansion', () => {
    expect(() => buildActionUrl(action({ type: 'url', command: '$HOST$' }), { HOST: 'javascript:alert(1)' })).toThrow();
  });
});

describe('runCommandAction', () => {
  it('runs a program with expanded arguments and captures output', async () => {
    const r = await runCommandAction(
      action({ args: ['-e', 'process.stdout.write(process.argv.slice(1).join("|"))', '$HOST$', '$OUTPUT$'] }),
      values,
    );
    expect(r).toMatchObject({ ok: true, exitCode: 0, stdout: 'web 01|a & b' });
  });

  it('does not interpret shell syntax in values', async () => {
    const evil = { ...values, HOST: '$(echo pwned); `id`' };
    const r = await runCommandAction(
      action({ args: ['-e', 'process.stdout.write(process.argv[1])', '$HOST$'] }),
      evil,
    );
    expect(r.stdout).toBe('$(echo pwned); `id`');
  });

  it('reports non-zero exit codes and stderr', async () => {
    const r = await runCommandAction(action({ args: ['-e', 'console.error("bad"); process.exit(3)'] }), values);
    expect(r).toMatchObject({ ok: false, exitCode: 3, error: 'Exited with code 3' });
    expect(r.stderr).toContain('bad');
  });

  it('reports missing programs', async () => {
    const r = await runCommandAction(action({ command: '/definitely/not/here' }), values);
    expect(r).toMatchObject({ ok: false, error: 'Program not found: /definitely/not/here' });
  });

  it('kills programs that run too long', async () => {
    const r = await runCommandAction(action({ args: ['-e', 'setTimeout(()=>{}, 10000)'], timeoutMs: 200 }), values);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Timed out/);
  });
});

describe('webUiUrlFor', () => {
  it('uses the configured template', async () => {
    const { webUiUrlFor } = await import('../src/core/actions');
    const url = webUiUrlFor(
      problem({ host: 'web 01', service: 'HTTP' }),
      serverConfig({ webUiUrl: 'https://mon/icingaweb2/icingadb/service?name=$SERVICE$&host.name=$HOST$' }),
    );
    expect(url).toBe('https://mon/icingaweb2/icingadb/service?name=HTTP&host.name=web%2001');
  });

  it('falls back to extinfo.cgi for Icinga 1', async () => {
    const { webUiUrlFor } = await import('../src/core/actions');
    const s = serverConfig({ type: 'icinga1', url: 'https://mon/icinga/cgi-bin/' });
    expect(webUiUrlFor(problem({ host: 'h', service: 's s' }), s)).toBe(
      'https://mon/icinga/cgi-bin/extinfo.cgi?type=2&host=h&service=s+s',
    );
    expect(webUiUrlFor(problem({ kind: 'host', host: 'h' }), s)).toBe('https://mon/icinga/cgi-bin/extinfo.cgi?type=1&host=h');
  });

  it('has no default for Icinga 2', async () => {
    const { webUiUrlFor } = await import('../src/core/actions');
    expect(webUiUrlFor(problem(), serverConfig())).toBeUndefined();
  });
});

describe('webUiUrlFor IcingaWeb2', () => {
  it('links to Icinga DB Web by default and the monitoring module when chosen', async () => {
    const { webUiUrlFor } = await import('../src/core/actions');
    const p = problem({ host: 'web 01', service: 'HTTP' });
    expect(webUiUrlFor(p, serverConfig({ type: 'icingaweb2', url: 'https://mon/icingaweb2/' }))).toBe(
      'https://mon/icingaweb2/icingadb/service?name=HTTP&host.name=web+01',
    );
    expect(webUiUrlFor(p, serverConfig({ type: 'icingaweb2', url: 'https://mon/icingaweb2', icingaWebBackend: 'monitoring' }))).toBe(
      'https://mon/icingaweb2/monitoring/service/show?host=web+01&service=HTTP',
    );
  });
});
