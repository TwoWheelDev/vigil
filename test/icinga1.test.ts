import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CMD,
  Icinga1Server,
  cmdCgiError,
  detectDateFormat,
  formatIcinga1Date,
  parseDuration,
  parseIcinga1Date,
  sanitizeIcinga1Json,
} from '../src/core/servers/icinga1';
import { problem, serverConfig } from './helpers/factories';
import { MockServer, RecordedRequest, startMockServer } from './helpers/http-server';

const NOW = new Date(2026, 0, 2, 10, 0, 0).getTime();

const host = (over: Record<string, unknown>) => ({
  host_name: 'h',
  host_display_name: 'h',
  status: 'DOWN',
  last_check: '2026-01-02 09:59:00',
  duration: '0d 1h 0m 0s',
  attempts: '3/3',
  status_information: 'PING CRITICAL',
  is_flapping: false,
  has_been_acknowledged: false,
  in_scheduled_downtime: false,
  notifications_enabled: true,
  active_checks_enabled: true,
  passive_checks_enabled: true,
  ...over,
});

const svc = (over: Record<string, unknown>) => ({
  ...host({}),
  service_description: 'svc',
  service_display_name: 'svc',
  status: 'CRITICAL',
  ...over,
});

interface Payloads {
  hostsHard: unknown[];
  hostsSoft: unknown[];
  svcHard: unknown[];
  svcSoft: unknown[];
}

let payloads: Payloads;
let raw: ((req: RecordedRequest) => string | undefined) | undefined;
let cmdResponse: string;
let formStartTime: string | undefined;
let server: MockServer;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  raw = undefined;
  cmdResponse = "<html><div class='infoMessage'>Your command request was successfully submitted</div></html>";
  formStartTime = undefined;
  payloads = {
    hostsHard: [host({ host_name: 'db01', host_display_name: 'Database', has_been_acknowledged: true })],
    hostsSoft: [host({ host_name: 'edge', status: 'UNREACHABLE', attempts: '1/3' })],
    svcHard: [
      svc({ host_name: 'db01', service_description: 'MySQL', service_display_name: 'MySQL DB', duration: '2d 0h 0m 5s' }),
      svc({ host_name: 'web01', service_description: 'HTTP', status: 'WARNING', in_scheduled_downtime: true }),
    ],
    svcSoft: [svc({ host_name: 'web01', service_description: 'Disk', status: 'UNKNOWN', active_checks_enabled: false })],
  };
  server = await startMockServer((req, res) => {
    if (req.path === '/icinga/cgi-bin/status.cgi') {
      const r = raw?.(req);
      if (r !== undefined) return void res.end(r);
      const isHost = req.query.get('style') === 'hostdetail';
      const hard = (req.query.get(isHost ? 'hostprops' : 'serviceprops') ?? '') === '262144';
      const list = isHost ? (hard ? payloads.hostsHard : payloads.hostsSoft) : hard ? payloads.svcHard : payloads.svcSoft;
      res.end(JSON.stringify({ cgi_json_version: '1.11.0', status: { [isHost ? 'host_status' : 'service_status']: list } }));
      return;
    }
    if (req.path === '/icinga/cgi-bin/cmd.cgi') {
      if (req.method === 'GET') {
        if (formStartTime === undefined) {
          res.statusCode = 500;
          return void res.end('no form');
        }
        return void res.end(
          `<form method='post' action='cmd.cgi'><input type='text' class='timepicker' name='start_time' value='${formStartTime}' size='25'></form>`,
        );
      }
      return void res.end(cmdResponse);
    }
    res.statusCode = 404;
    res.end('not found');
  });
});

afterEach(async () => {
  vi.useRealTimers();
  await server.close();
});

const make = (over = {}) =>
  new Icinga1Server(serverConfig({ type: 'icinga1', url: `${server.url}/icinga/cgi-bin`, ...over }));

describe('helpers', () => {
  it('parses durations', () => {
    expect(parseDuration('0d 0h 5m 3s')).toBe(303);
    expect(parseDuration('2d 1h 0m 0s+')).toBe(176400);
    expect(parseDuration('N/A')).toBe(0);
    expect(parseDuration(undefined)).toBe(0);
  });

  it('formats dates for each date_format', () => {
    const t = new Date(2026, 2, 4, 5, 6, 7).getTime();
    expect(formatIcinga1Date(t)).toBe('03-04-2026 05:06:07');
    expect(formatIcinga1Date(t, 'euro')).toBe('04-03-2026 05:06:07');
    expect(formatIcinga1Date(t, 'iso8601')).toBe('2026-03-04 05:06:07');
    expect(formatIcinga1Date(t, 'strict-iso8601')).toBe('2026-03-04T05:06:07');
  });

  it('parses dates round-trip and ignores "never"', () => {
    const t = new Date(2026, 2, 4, 5, 6, 7).getTime();
    for (const f of ['us', 'euro', 'iso8601', 'strict-iso8601'] as const) {
      expect(parseIcinga1Date(formatIcinga1Date(t, f), f)).toBe(t);
    }
    expect(parseIcinga1Date('1970-01-01 00:00:00')).toBeUndefined();
    expect(parseIcinga1Date('N/A')).toBeUndefined();
  });

  it('sanitizes control characters inside JSON', () => {
    const bad = '{"a":"line1\nline2\tx\u0001"}';
    expect(() => JSON.parse(bad)).toThrow();
    expect(JSON.parse(sanitizeIcinga1Json(bad))).toEqual({ a: 'line1\nline2\tx' });
  });

  it('detects the date format from a server-rendered date', () => {
    const now = new Date(2026, 2, 4, 12).getTime(); // 4 March
    expect(detectDateFormat('2026-03-04T10:00:00', now)).toBe('strict-iso8601');
    expect(detectDateFormat('2026-03-04 10:00:00', now)).toBe('iso8601');
    expect(detectDateFormat('25-03-2026 10:00:00', now)).toBe('euro');
    expect(detectDateFormat('03-25-2026 10:00:00', now)).toBe('us');
    expect(detectDateFormat('03-04-2026 10:00:00', now)).toBe('us');
    expect(detectDateFormat('04-03-2026 10:00:00', now)).toBe('euro');
    expect(detectDateFormat('garbage', now)).toBeUndefined();
  });

  it('extracts cmd.cgi errors', () => {
    expect(cmdCgiError("<div class='errorMessage'>Sorry, but you are not <b>authorized</b></div>")).toBe(
      'Sorry, but you are not authorized',
    );
    expect(cmdCgiError("<div class='infoMessage'>ok</div>")).toBeUndefined();
  });
});

describe('Icinga1Server.fetchProblems', () => {
  it('requests hard and soft hosts and services as JSON', async () => {
    await make().fetchProblems();
    expect(server.requests).toHaveLength(4);
    for (const r of server.requests) {
      expect(r.path).toBe('/icinga/cgi-bin/status.cgi');
      expect(r.query.has('jsonoutput')).toBe(true);
    }
    const hostReqs = server.requests.filter((r) => r.query.get('style') === 'hostdetail');
    expect(hostReqs.map((r) => r.query.get('hostprops')).sort()).toEqual(['262144', '524288']);
  });

  it('maps hosts and services', async () => {
    const problems = await make().fetchProblems();
    expect(problems).toHaveLength(5);
    expect(problems.find((p) => p.host === 'db01' && p.kind === 'host')).toMatchObject({
      hostDisplayName: 'Database',
      state: 'DOWN',
      stateType: 'HARD',
      acknowledged: true,
      durationSeconds: 3600,
      lastCheck: new Date(2026, 0, 2, 9, 59, 0).getTime(),
    });
    expect(problems.find((p) => p.host === 'edge')).toMatchObject({ state: 'UNREACHABLE', stateType: 'SOFT' });
    expect(problems.find((p) => p.service === 'MySQL')).toMatchObject({
      serviceDisplayName: 'MySQL DB',
      hostState: 'DOWN',
      hostAcknowledged: true,
      durationSeconds: 172805,
    });
    expect(problems.find((p) => p.service === 'HTTP')).toMatchObject({ state: 'WARNING', hostState: 'UP', inDowntime: true });
    expect(problems.find((p) => p.service === 'Disk')).toMatchObject({
      state: 'UNKNOWN',
      stateType: 'SOFT',
      activeChecksEnabled: false,
    });
  });

  it('flattens multi-line plugin output', async () => {
    payloads.svcHard = [svc({ status_information: 'line one\n  line two' })];
    const p = (await make().fetchProblems()).find((x) => x.kind === 'service')!;
    expect(p.output).toBe('line one line two');
  });

  it('recovers from unescaped control characters', async () => {
    raw = (req) =>
      req.query.get('serviceprops') === '262144'
        ? '{"status":{"service_status":[{"host_name":"a","service_description":"b","status":"CRITICAL","status_information":"x\ty\nz"}]}}'
        : undefined;
    const p = (await make().fetchProblems()).find((x) => x.service === 'b')!;
    expect(p.output).toBe('x\ty z');
  });

  it('de-duplicates objects that appear as both hard and soft', async () => {
    payloads.svcSoft = payloads.svcHard;
    const problems = await make().fetchProblems();
    expect(new Set(problems.map((p) => p.id)).size).toBe(problems.length);
  });

  it('reports a helpful PARSE error for non-Icinga responses', async () => {
    raw = () => '<html><title>Login</title></html>';
    await expect(make().fetchProblems()).rejects.toMatchObject({ code: 'PARSE', message: expect.stringMatching(/HTML/) });
    raw = () => '{"foo":1}';
    await expect(make().fetchProblems()).rejects.toThrow(/Icinga 1 classic UI URL/);
  });

  it('reports NOT_FOUND for a wrong base URL', async () => {
    const bad = new Icinga1Server(serverConfig({ type: 'icinga1', url: `${server.url}/wrong` }));
    await expect(bad.fetchProblems()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('Icinga1Server commands', () => {
  const formOf = (r: RecordedRequest) => [...new URLSearchParams(r.body).entries()];

  it('acknowledges a service with fields in the order Icinga expects', async () => {
    await make().acknowledge(problem({ host: 'web01', service: 'HTTP' }), {
      author: 'alice',
      comment: 'looking',
      sticky: true,
      notify: false,
      persistent: true,
    });
    const r = server.requests.at(-1)!;
    expect(r.method).toBe('POST');
    expect(r.path).toBe('/icinga/cgi-bin/cmd.cgi');
    expect(formOf(r)).toEqual([
      ['cmd_typ', String(CMD.ACK_SERVICE)],
      ['cmd_mod', '2'],
      ['host', 'web01'],
      ['service', 'HTTP'],
      ['com_author', 'alice'],
      ['com_data', 'looking'],
      ['btnSubmit', 'Commit'],
      ['persistent', 'on'],
      ['sticky_ack', '1'],
    ]);
  });

  it('acknowledges a host without a service field', async () => {
    await make().acknowledge(problem({ kind: 'host', host: 'db01' }), {
      author: 'a',
      comment: 'c',
      sticky: false,
      notify: true,
      persistent: false,
    });
    const form = new URLSearchParams(server.requests.at(-1)!.body);
    expect(form.get('cmd_typ')).toBe(String(CMD.ACK_HOST));
    expect(form.has('service')).toBe(false);
    expect(form.get('send_notification')).toBe('1');
  });

  it('schedules downtime using the configured date format', async () => {
    const start = new Date(2026, 0, 2, 10, 0, 0).getTime();
    await make({ dateFormat: 'euro' }).scheduleDowntime(problem(), {
      author: 'a',
      comment: 'maint',
      start,
      end: start + 90 * 60_000,
      fixed: false,
    });
    const form = new URLSearchParams(server.requests.at(-1)!.body);
    expect(form.get('cmd_typ')).toBe(String(CMD.DOWNTIME_SERVICE));
    expect(form.get('start_time')).toBe('02-01-2026 10:00:00');
    expect(form.get('end_time')).toBe('02-01-2026 11:30:00');
    expect(form.get('fixed')).toBe('0');
    expect(form.get('hours')).toBe('1');
    expect(form.get('minutes')).toBe('30');
  });

  it('forces a recheck', async () => {
    await make().recheck(problem({ kind: 'host', host: 'db01' }));
    const form = new URLSearchParams(server.requests.at(-1)!.body);
    expect(form.get('cmd_typ')).toBe(String(CMD.RECHECK_HOST));
    expect(form.get('force_check')).toBe('on');
    expect(form.get('start_time')).toBe('01-02-2026 10:00:00');
  });

  it('sends the cmd.cgi Referer that Icinga 1.11+ requires (CSRF check)', async () => {
    const server1 = make();
    await server1.recheck(problem());
    await server1.acknowledge(problem(), { author: 'a', comment: 'c', sticky: false, notify: false, persistent: false });
    await server1.scheduleDowntime(problem(), { author: 'a', comment: 'c', start: NOW, end: NOW + 60_000, fixed: true });
    const cmds = server.requests.filter((r) => r.path === '/icinga/cgi-bin/cmd.cgi' && r.method === 'POST');
    expect(cmds).toHaveLength(3);
    for (const r of cmds) expect(r.headers.referer).toBe(`${server.url}/icinga/cgi-bin/cmd.cgi`);
  });

  it('keeps the base path when the URL has a trailing slash', async () => {
    await make({ url: `${server.url}/icinga/cgi-bin/` }).recheck(problem());
    expect(server.requests.at(-1)!.headers.referer).toBe(`${server.url}/icinga/cgi-bin/cmd.cgi`);
  });

  it('explains CSRF rejections', async () => {
    cmdResponse =
      "<div class='errorMessage'>Error: Request not coming from Classic UI and therefore was dropped (CSRF check).</div>";
    await expect(make().recheck(problem())).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringMatching(/CSRF.*Vigil sent Referer http:\/\/127\.0\.0\.1:\d+\/icinga\/cgi-bin\/cmd\.cgi/),
    });
  });

  it('rechecks with the start_time the server itself rendered', async () => {
    formStartTime = '2026-01-02 09:59:58';
    await make().recheck(problem({ host: 'web01', service: 'HTTP' }));
    const get = server.requests.find((r) => r.method === 'GET' && r.path.endsWith('/cmd.cgi'))!;
    expect(get.query.get('cmd_typ')).toBe(String(CMD.RECHECK_SERVICE));
    expect(get.query.get('service')).toBe('HTTP');
    const form = new URLSearchParams(server.requests.at(-1)!.body);
    expect(form.get('start_time')).toBe('2026-01-02 09:59:58');
    expect(form.get('com_author')).toBe('user');
    expect(form.get('com_data')).toMatch(/Recheck/);
  });

  it('detects the server date_format for downtimes, overriding the setting', async () => {
    formStartTime = '2026-01-02 10:00:00';
    const start = new Date(2026, 0, 2, 10, 0, 0).getTime();
    await make({ dateFormat: 'us' }).scheduleDowntime(problem(), {
      author: 'a',
      comment: 'c',
      start,
      end: start + 3600_000,
      fixed: true,
    });
    const form = new URLSearchParams(server.requests.at(-1)!.body);
    expect(form.get('start_time')).toBe('2026-01-02 10:00:00');
    expect(form.get('end_time')).toBe('2026-01-02 11:00:00');
  });

  it('only asks the server for its date format once', async () => {
    formStartTime = '02-01-2026 10:00:00';
    const s = make();
    const opts = { author: 'a', comment: 'c', start: NOW, end: NOW + 60_000, fixed: true };
    await s.scheduleDowntime(problem(), opts);
    await s.scheduleDowntime(problem(), opts);
    expect(server.requests.filter((r) => r.method === 'GET' && r.path.endsWith('/cmd.cgi'))).toHaveLength(1);
    expect(new URLSearchParams(server.requests.at(-1)!.body).get('start_time')).toBe('02-01-2026 10:00:00');
  });

  it('shows the detailed reasons behind "Following errors occurred"', async () => {
    cmdResponse = `<div class='errorBox'>
<div class='errorMessage'><table cellspacing='0' cellpadding='0' border='0'><tr><td width='55'><img src="/icinga/images/stop.png" border='0'></td><td class='errorMessage'>Following errors occurred.</td></tr></table></div>
<table cellspacing='0' cellpadding='0' border='0' class='errorTable'>
<tr><td class='errorString'>ERROR:</td><td class='errorContent'>Start time must be non-zero or bad format has been submitted</td></tr>
<tr><td class='errorString'>ERROR:</td><td class='errorContent'>Author name was not entered</td></tr>
</table></div>`;
    await expect(make().recheck(problem())).rejects.toThrow(
      'Icinga 1 rejected the command: Start time must be non-zero or bad format has been submitted; Author name was not entered',
    );
  });

  it('turns cmd.cgi error pages into ACTION_FAILED', async () => {
    cmdResponse = "<div class='errorMessage'>Sorry, but you are not authorized to commit the specified command.</div>";
    await expect(make().recheck(problem())).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringMatching(/not authorized/),
    });
  });
});
