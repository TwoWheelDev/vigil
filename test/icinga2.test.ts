import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VigilError } from '../src/core/errors';
import { Icinga2Server, mapHostState, mapServiceState } from '../src/core/servers/icinga2';
import { problem, serverConfig } from './helpers/factories';
import { MockServer, RecordedRequest, sendJson, startMockServer } from './helpers/http-server';

const NOW = new Date('2026-01-01T12:00:00Z').getTime();

const hostResults = [
  {
    name: 'db01',
    type: 'Host',
    attrs: {
      name: 'db01',
      display_name: 'Database 01',
      state: 1,
      state_type: 1,
      check_attempt: 3,
      max_check_attempts: 3,
      last_check: NOW / 1000 - 30,
      last_state_change: NOW / 1000 - 3600,
      last_check_result: { output: 'PING CRITICAL - Packet loss = 100%' },
      acknowledgement: 1,
      downtime_depth: 0,
      is_flapping: false,
      enable_notifications: true,
      enable_active_checks: true,
      enable_passive_checks: true,
      last_reachable: true,
      groups: ['linux'],
    },
  },
  {
    name: 'edge02',
    type: 'Host',
    attrs: { name: 'edge02', state: 1, state_type: 0, last_reachable: false, last_check_result: { output: 'x' } },
  },
  { name: 'new01', type: 'Host', attrs: { name: 'new01', state: 0, state_type: 1, last_check_result: null } },
];

const serviceResults = [
  {
    name: 'web01!HTTP',
    type: 'Service',
    attrs: {
      name: 'HTTP',
      host_name: 'web01',
      display_name: 'HTTP check',
      state: 2,
      state_type: 1,
      check_attempt: 1,
      max_check_attempts: 5,
      last_state_change: NOW / 1000 - 120,
      last_check_result: { output: 'Connection refused' },
      acknowledgement: 0,
      downtime_depth: 1,
      is_flapping: true,
      enable_notifications: false,
      enable_active_checks: false,
      groups: ['web'],
    },
    joins: {
      host: { name: 'web01', state: 1, last_reachable: true, acknowledgement: 2, downtime_depth: 0, last_check_result: {}, groups: ['linux'] },
    },
  },
  {
    name: 'web01!Disk',
    type: 'Service',
    attrs: { name: 'Disk', host_name: 'web01', state: 1, state_type: 0, last_check_result: { output: 'Disk 85%' } },
  },
];

let server: MockServer;
let handler: (req: RecordedRequest) => unknown;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  handler = (req) => {
    if (req.path === '/v1/objects/hosts') return { results: hostResults };
    if (req.path === '/v1/objects/services') return { results: serviceResults };
    if (req.path.startsWith('/v1/actions/')) return { results: [{ code: 200, status: 'ok' }] };
    return undefined;
  };
  server = await startMockServer((req, res) => {
    const body = handler(req);
    if (body === undefined) sendJson(res, { error: 404 }, 404);
    else if (typeof body === 'number') sendJson(res, { error: body }, body);
    else sendJson(res, body);
  });
});

afterEach(async () => {
  vi.useRealTimers();
  await server.close();
});

const make = () => new Icinga2Server(serverConfig({ url: server.url, name: 'Prod' }));

describe('state mapping', () => {
  it('maps host states', () => {
    expect(mapHostState(0, true, true)).toBe('UP');
    expect(mapHostState(1, true, true)).toBe('DOWN');
    expect(mapHostState(1, false, true)).toBe('UNREACHABLE');
    expect(mapHostState(0, true, false)).toBe('PENDING');
  });

  it('maps service states', () => {
    expect(mapServiceState(1, true)).toBe('WARNING');
    expect(mapServiceState(2, true)).toBe('CRITICAL');
    expect(mapServiceState(3, true)).toBe('UNKNOWN');
    expect(mapServiceState(9, true)).toBe('UNKNOWN');
    expect(mapServiceState(2, false)).toBe('PENDING');
  });
});

describe('Icinga2Server.fetchProblems', () => {
  it('queries hosts and services with method override and filters', async () => {
    await make().fetchProblems();
    const hostReq = server.requests.find((r) => r.path === '/v1/objects/hosts')!;
    expect(hostReq.method).toBe('POST');
    expect(hostReq.headers['x-http-method-override']).toBe('GET');
    expect(hostReq.headers.accept).toBe('application/json');
    const body = JSON.parse(hostReq.body);
    expect(body.filter).toContain('host.state != 0');
    expect(body.attrs).toContain('acknowledgement');
    const svcBody = JSON.parse(server.requests.find((r) => r.path === '/v1/objects/services')!.body);
    expect(svcBody.joins).toContain('host.state');
  });

  it('maps hosts', async () => {
    const problems = await make().fetchProblems();
    const db = problems.find((p) => p.host === 'db01')!;
    expect(db).toMatchObject({
      id: 's1|db01|',
      kind: 'host',
      serverName: 'Prod',
      hostDisplayName: 'Database 01',
      state: 'DOWN',
      stateType: 'HARD',
      attempt: '3/3',
      output: 'PING CRITICAL - Packet loss = 100%',
      durationSeconds: 3600,
      lastCheck: NOW - 30000,
      acknowledged: true,
      inDowntime: false,
      groups: ['linux'],
    });
    expect(problems.find((p) => p.host === 'edge02')).toMatchObject({ state: 'UNREACHABLE', stateType: 'SOFT' });
    expect(problems.find((p) => p.host === 'new01')!.state).toBe('PENDING');
  });

  it('maps services including host joins', async () => {
    const problems = await make().fetchProblems();
    const http = problems.find((p) => p.service === 'HTTP')!;
    expect(http).toMatchObject({
      id: 's1|web01|HTTP',
      kind: 'service',
      serviceDisplayName: 'HTTP check',
      state: 'CRITICAL',
      hostState: 'DOWN',
      hostAcknowledged: true,
      hostInDowntime: false,
      attempt: '1/5',
      durationSeconds: 120,
      inDowntime: true,
      flapping: true,
      notificationsEnabled: false,
      activeChecksEnabled: false,
      groups: ['linux', 'web'],
    });
    const disk = problems.find((p) => p.service === 'Disk')!;
    expect(disk).toMatchObject({ state: 'WARNING', stateType: 'SOFT', hostState: undefined, durationSeconds: 0 });
  });

  it('throws PARSE when the payload has no results', async () => {
    handler = () => ({ nope: true });
    await expect(make().fetchProblems()).rejects.toMatchObject({ code: 'PARSE' });
  });

  it('throws AUTH on 401', async () => {
    handler = () => 401;
    const err = await make().fetchProblems().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VigilError);
    expect((err as VigilError).code).toBe('AUTH');
  });
});

describe('Icinga2Server actions', () => {
  const author = 'alice';

  it('acknowledges a service using filter_vars', async () => {
    await make().acknowledge(problem({ host: 'web01', service: 'HTTP' }), {
      author,
      comment: 'on it',
      sticky: true,
      notify: false,
      persistent: false,
    });
    const req = server.requests.at(-1)!;
    expect(req.path).toBe('/v1/actions/acknowledge-problem');
    expect(JSON.parse(req.body)).toEqual({
      type: 'Service',
      filter: 'host.name == vigil_host && service.name == vigil_service',
      filter_vars: { vigil_host: 'web01', vigil_service: 'HTTP' },
      author,
      comment: 'on it',
      sticky: true,
      notify: false,
      persistent: false,
    });
  });

  it('does not let a crafted host name change the filter', async () => {
    const evil = 'x" || true || "';
    await make().recheck(problem({ kind: 'host', host: evil }));
    const body = JSON.parse(server.requests.at(-1)!.body);
    expect(body.filter).toBe('host.name == vigil_host');
    expect(body.filter_vars.vigil_host).toBe(evil);
  });

  it('schedules a fixed downtime for a host', async () => {
    await make().scheduleDowntime(problem({ kind: 'host', host: 'db01' }), {
      author,
      comment: 'maint',
      start: NOW,
      end: NOW + 3600_000,
      fixed: true,
    });
    const body = JSON.parse(server.requests.at(-1)!.body);
    expect(body).toMatchObject({ type: 'Host', start_time: NOW / 1000, end_time: NOW / 1000 + 3600, fixed: true });
    expect(body.duration).toBeUndefined();
  });

  it('sends a duration for flexible downtimes', async () => {
    await make().scheduleDowntime(problem(), {
      author,
      comment: 'flex',
      start: NOW,
      end: NOW + 7200_000,
      fixed: false,
      durationSeconds: 600,
    });
    expect(JSON.parse(server.requests.at(-1)!.body)).toMatchObject({ fixed: false, duration: 600 });
  });

  it('rejects a downtime that ends before it starts', async () => {
    await expect(
      make().scheduleDowntime(problem(), { author, comment: '', start: NOW, end: NOW, fixed: true }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });

  it('forces a recheck now', async () => {
    await make().recheck(problem());
    const req = server.requests.at(-1)!;
    expect(req.path).toBe('/v1/actions/reschedule-check');
    expect(JSON.parse(req.body)).toMatchObject({ next_check: NOW / 1000, force: true });
  });

  it('fails when no object matched', async () => {
    handler = () => ({ results: [] });
    await expect(make().recheck(problem())).rejects.toMatchObject({ code: 'ACTION_FAILED' });
  });

  it('fails when Icinga reports an error for the object', async () => {
    handler = () => ({ results: [{ code: 409, status: 'Object is already acknowledged' }] });
    await expect(make().recheck(problem())).rejects.toThrow(/already acknowledged/);
  });
});
