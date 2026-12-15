import { describe, expect, it } from 'vitest';
import { Icinga1Server, Icinga2Server, IcingaWeb2Server, createServer } from '../src/core/servers';
import { serverConfig } from './helpers/factories';

describe('createServer', () => {
  it('creates the right backend for each type', () => {
    expect(createServer(serverConfig({ type: 'icinga1' }))).toBeInstanceOf(Icinga1Server);
    expect(createServer(serverConfig({ type: 'icinga2' }))).toBeInstanceOf(Icinga2Server);
    expect(createServer(serverConfig({ type: 'icingaweb2' }))).toBeInstanceOf(IcingaWeb2Server);
  });

  it('rejects unknown types', () => {
    expect(() => createServer(serverConfig({ type: 'nagios' as never }))).toThrow(/Unsupported server type "nagios"/);
  });

  it('rejects an invalid proxy at creation time', () => {
    expect(() => createServer(serverConfig({ proxy: { enabled: true, host: '', port: 1080 } }))).toThrow(/proxy host is empty/);
  });
});
