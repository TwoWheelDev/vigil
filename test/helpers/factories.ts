import type { Problem, ServerConfig } from '../../src/shared/types';

export function serverConfig(over: Partial<ServerConfig> = {}): ServerConfig {
  return {
    id: 's1',
    name: 'Test',
    type: 'icinga2',
    enabled: true,
    url: 'http://127.0.0.1:1',
    username: 'user',
    password: 'pass',
    insecureTls: false,
    timeoutMs: 3000,
    proxy: { enabled: false, host: '', port: 1080, remoteDns: true },
    ...over,
  };
}

export function problem(over: Partial<Problem> = {}): Problem {
  const host = over.host ?? 'web01';
  const service = over.kind === 'host' ? undefined : (over.service ?? 'HTTP');
  return {
    id: `s1|${host}|${service ?? ''}`,
    serverId: 's1',
    serverName: 'Test',
    kind: 'service',
    host,
    hostDisplayName: host,
    service,
    serviceDisplayName: service,
    state: 'CRITICAL',
    hostState: 'UP',
    hostAcknowledged: false,
    hostInDowntime: false,
    stateType: 'HARD',
    attempt: '3/3',
    output: 'CRITICAL - connection refused',
    durationSeconds: 600,
    acknowledged: false,
    inDowntime: false,
    flapping: false,
    notificationsEnabled: true,
    activeChecksEnabled: true,
    passiveChecksEnabled: true,
    groups: [],
    ...over,
  };
}
