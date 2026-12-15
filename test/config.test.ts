import { describe, expect, it } from 'vitest';
import { defaultConfig, parseAction, parseConfig, parseServer } from '../src/core/config';
import { VigilError } from '../src/core/errors';
import { serverConfig } from './helpers/factories';

describe('parseConfig', () => {
  it('fills defaults for an empty object', () => {
    const cfg = parseConfig({});
    expect(cfg).toEqual(defaultConfig());
    expect(cfg.settings.pollIntervalSeconds).toBe(60);
    expect(cfg.filters.regex.host).toEqual({ enabled: false, pattern: '', reverse: false });
  });

  it('fills defaults inside partial servers', () => {
    const cfg = parseConfig({ servers: [{ id: 'a', name: 'A', type: 'icinga2', url: 'https://mon:5665' }] });
    expect(cfg.servers[0]).toMatchObject({ enabled: true, timeoutMs: 15000, proxy: { enabled: false, port: 1080 } });
  });

  it('keeps a valid full config', () => {
    const s = serverConfig();
    expect(parseConfig({ servers: [s] }).servers[0]).toEqual(s);
  });

  it('lists every validation problem with its path', () => {
    try {
      parseConfig({
        settings: { pollIntervalSeconds: 1 },
        servers: [{ id: 'a', name: '', type: 'nagios', url: 'ftp://x' }],
      });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(VigilError);
      const msg = (e as VigilError).message;
      expect((e as VigilError).code).toBe('CONFIG_INVALID');
      expect(msg).toMatch(/settings\.pollIntervalSeconds/);
      expect(msg).toMatch(/servers\.0\.name/);
      expect(msg).toMatch(/servers\.0\.type/);
      expect(msg).toMatch(/servers\.0\.url/);
    }
  });

  it('requires a proxy host when the proxy is on', () => {
    expect(() => parseConfig({ servers: [serverConfig({ proxy: { enabled: true, host: '', port: 1080 } })] })).toThrow(
      /Proxy host is required/,
    );
  });

  it('rejects duplicate server ids', () => {
    expect(() => parseConfig({ servers: [serverConfig(), serverConfig()] })).toThrow(/Duplicate server id/);
  });

  it('rejects invalid filter regexes', () => {
    expect(() => parseConfig({ filters: { regex: { host: { enabled: true, pattern: '(' } } } })).toThrow(/regex is invalid/);
  });

  it('rejects invalid actions', () => {
    expect(() =>
      parseConfig({ actions: [{ id: 'x', name: 'Bad', type: 'url', command: 'ftp://x' }] }),
    ).toThrow(/must start with http/);
  });
});

describe('parseServer / parseAction', () => {
  it('validates a single server', () => {
    expect(parseServer(serverConfig()).id).toBe('s1');
    expect(() => parseServer({ ...serverConfig(), timeoutMs: 5 })).toThrow(VigilError);
  });

  it('validates a single action with defaults', () => {
    const a = parseAction({ id: 'a', name: 'Ping', command: 'ping', args: ['$HOST$'] });
    expect(a).toMatchObject({ enabled: true, type: 'command', target: 'both', timeoutMs: 30000 });
    expect(() => parseAction({ id: 'a', name: 'X', command: 'x', hostPattern: '(' })).toThrow(/invalid/);
  });
});

describe('IcingaWeb2 servers', () => {
  it('accepts the icingaweb2 type and backend choice', () => {
    const s = parseServer({ ...serverConfig({ type: 'icingaweb2' }), icingaWebBackend: 'monitoring' });
    expect(s).toMatchObject({ type: 'icingaweb2', icingaWebBackend: 'monitoring' });
    expect(() => parseServer({ ...serverConfig({ type: 'icingaweb2' }), icingaWebBackend: 'ido' })).toThrow();
  });
});

describe('acknowledge and downtime defaults', () => {
  it('fills defaults for older config files', () => {
    const cfg = parseConfig({ settings: { pollIntervalSeconds: 30 } });
    expect(cfg.settings.acknowledge).toEqual({ comment: '', sticky: true, notify: true, persistent: false });
    expect(cfg.settings.downtime).toEqual({ comment: '', durationMinutes: 120, fixed: true });
  });

  it('keeps a configured default comment and validates the length', () => {
    const cfg = parseConfig({ settings: { acknowledge: { comment: 'Investigating', notify: false } } });
    expect(cfg.settings.acknowledge).toMatchObject({ comment: 'Investigating', notify: false, sticky: true });
    expect(() => parseConfig({ settings: { downtime: { durationMinutes: 0 } } })).toThrow(/durationMinutes/);
  });
});
