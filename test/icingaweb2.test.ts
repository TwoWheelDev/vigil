import type http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findForm, formErrors, parseAttributes, parseForms } from '../src/core/html';
import { IcingaWeb2Server, toMs, truthy, webDateTime, webHostState, webServiceState } from '../src/core/servers/icingaweb2';
import type { ServerConfig } from '../src/shared/types';
import { problem, serverConfig } from './helpers/factories';
import { MockServer, RecordedRequest, startMockServer } from './helpers/http-server';

const NOW = new Date(2026, 0, 2, 10, 0, 0).getTime();
const BASE = '/icingaweb2';
const CSRF = 'csrf-123';

/* ------------------------------------------------------------ mock server */

interface MockOptions {
  basicAuth: boolean;
  forbidCommands: boolean;
  hideForms: boolean;
  rejectCommandWith?: string;
}

let opts: MockOptions;
let sessions: Set<string>;
let logins: number;
let posted: Array<{ path: string; query: URLSearchParams; form: URLSearchParams; headers: http.IncomingHttpHeaders }>;
let server: MockServer;

const idbHosts = [
  {
    name: 'db01',
    display_name: 'Database 01',
    max_check_attempts: '3',
    active_checks_enabled: 'y',
    passive_checks_enabled: 'y',
    notifications_enabled: 'n',
    state: {
      soft_state: '1',
      state_type: 'hard',
      last_update: String(NOW / 1000 - 30),
      check_attempt: '3',
      output: 'PING CRITICAL\nloss 100%',
      is_flapping: 'n',
      is_acknowledged: 'sticky',
      in_downtime: 'n',
      last_state_change: new Date(NOW - 3600_000).toISOString(),
      is_reachable: 'y',
    },
  },
  {
    name: 'edge',
    display_name: 'edge',
    max_check_attempts: 3,
    state: { soft_state: 1, state_type: 'soft', check_attempt: 1, output: 'x', is_reachable: false, last_state_change: NOW - 60_000 },
  },
];

const idbServices = [
  {
    name: 'http',
    display_name: 'HTTP',
    max_check_attempts: '5',
    active_checks_enabled: 'n',
    notifications_enabled: 'y',
    host: { name: 'web01', display_name: 'Web 01', state: { soft_state: '0', is_reachable: 'y', is_acknowledged: 'n', in_downtime: 'y' } },
    state: {
      soft_state: '2',
      state_type: 'soft',
      check_attempt: '2',
      output: 'Connection refused',
      is_flapping: 'y',
      is_acknowledged: 'n',
      in_downtime: 'n',
      last_state_change: String(NOW / 1000 - 120),
    },
  },
];

const monHosts = [
  {
    host_name: 'db01',
    host_display_name: 'Database 01',
    host_state: '2',
    host_state_type: '1',
    host_attempt: '3/3',
    host_output: 'unreachable',
    host_acknowledged: '1',
    host_in_downtime: '0',
    host_is_flapping: '0',
    host_notifications_enabled: '1',
    host_active_checks_enabled: '1',
    host_last_state_change: String(NOW / 1000 - 600),
    host_last_check: String(NOW / 1000 - 10),
  },
];

const monServices = [
  {
    host_name: 'web01',
    host_display_name: 'Web 01',
    host_state: '1',
    host_acknowledged: '1',
    host_in_downtime: '0',
    service_description: 'disk',
    service_display_name: 'Disk',
    service_state: '1',
    service_state_type: '0',
    service_attempt: '1/3',
    service_output: 'DISK WARNING',
    service_acknowledged: '0',
    service_in_downtime: '1',
    service_is_flapping: '0',
    service_notifications_enabled: '1',
    service_active_checks_enabled: '0',
    service_last_state_change: String(NOW / 1000 - 300),
    service_last_check: String(NOW / 1000 - 5),
  },
  { host_name: 'web01', service_description: 'new', service_state: '99', service_state_type: '1', service_attempt: '1/3' },
];

function html(res: http.ServerResponse, body: string, status = 200, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...headers });
  res.end(`<!DOCTYPE html><html><body>${body}</body></html>`);
}

function json(res: http.ServerResponse, body: unknown) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

const loginForm = (errors = '') => `
  <form id="form_login" name="form_login" method="post" action="/icingaweb2/authentication/login">
    ${errors}
    <input type="text" name="username" value="">
    <input type="password" name="password" value="">
    <input type="checkbox" name="rememberme" value="1">
    <input type="hidden" name="redirect" value="">
    <input type="hidden" name="formUID" value="form_login">
    <input type="hidden" name="CSRFToken" value="${CSRF}">
    <input type="submit" name="btn_submit" value="Login">
  </form>`;

function commandForm(action: string, name: string, extra = ''): string {
  return `<form name="${name}" method="post" action="${action}">
    <input type="hidden" name="CSRFToken" value="${CSRF}">
    <input type="hidden" name="formUID" value="${name || 'f'}">
    <input type="hidden" name="sticky" value="n"><input type="checkbox" name="sticky" value="y">
    ${extra}
    <input type="submit" name="btn_submit" value="Submit &amp; go">
  </form>`;
}

function cookieSid(req: RecordedRequest): string | undefined {
  return /Icingaweb2=([^;]+)/.exec(String(req.headers.cookie ?? ''))?.[1];
}

function isAuthed(req: RecordedRequest): boolean {
  const sid = cookieSid(req);
  if (sid && sessions.has(sid)) return true;
  const basic = 'Basic ' + Buffer.from('alice:secret').toString('base64');
  return opts.basicAuth && req.headers.authorization === basic && String(req.headers.accept).includes('json');
}

async function handler(req: RecordedRequest, res: http.ServerResponse) {
  if (!req.path.startsWith(`${BASE}/`)) return html(res, 'Not Found', 404);
  const path = req.path.slice(BASE.length);
  if (path === '/authentication/login') {
    if (req.method === 'GET') return html(res, loginForm(), 200, { 'Set-Cookie': 'Icingaweb2=anon; Path=/icingaweb2' });
    const f = new URLSearchParams(req.body);
    if (f.get('CSRFToken') !== CSRF || f.get('username') !== 'alice' || f.get('password') !== 'secret' || f.get('formUID') !== 'form_login') {
      return html(res, loginForm('<ul class="errors"><li>Incorrect username or password</li></ul>'));
    }
    logins++;
    const sid = `s${logins}`;
    sessions.add(sid);
    res.writeHead(302, { Location: '/icingaweb2/dashboard', 'Set-Cookie': `Icingaweb2=${sid}; Path=/icingaweb2; HttpOnly` });
    return res.end();
  }
  if (!isAuthed(req)) {
    if (String(req.headers.accept).includes('json')) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Icinga Web 2"' });
      return res.end();
    }
    res.writeHead(302, { Location: `/icingaweb2/authentication/login?redirect=${encodeURIComponent(path)}` });
    return res.end();
  }
  if (path === '/icingadb/hosts') return json(res, idbHosts);
  if (path === '/icingadb/services') return json(res, idbServices);
  if (path === '/monitoring/list/hosts') return json(res, monHosts);
  if (path === '/monitoring/list/services') return json(res, monServices);

  const cmd = /^\/(icingadb|monitoring)\/(host|service)(?:\/([a-z-]+))?$/.exec(path);
  if (cmd) {
    const [, module, kind, action] = cmd;
    if (req.method === 'POST') {
      if (opts.forbidCommands) return html(res, 'Forbidden', 403);
      const form = new URLSearchParams(req.body);
      posted.push({ path, query: req.query, form, headers: req.headers });
      if (form.get('CSRFToken') !== CSRF) return html(res, '<ul class="errors"><li>CSRF token mismatch</li></ul>');
      if (opts.rejectCommandWith) return html(res, `<ul class="errors"><li>${opts.rejectCommandWith}</li></ul>`);
      res.writeHead(200, { 'X-Icinga-Redirect': '/icingaweb2/icingadb/host' });
      return res.end();
    }
    if (opts.hideForms) return html(res, '<p>No commands for you</p>');
    const self = `${BASE}${path}?${req.query.toString()}`;
    if (module === 'icingadb') {
      if (!action) return html(res, commandForm(`${BASE}/icingadb/${kind}/check-now?${req.query.toString()}`, ''));
      return html(res, commandForm(self, ''));
    }
    const names: Record<string, string> = {
      show: 'IcingaModuleMonitoringFormsCommandObjectCheckNowCommandForm',
      'acknowledge-problem': 'IcingaModuleMonitoringFormsCommandObjectAcknowledgeProblemCommandForm',
      'schedule-downtime': `IcingaModuleMonitoringFormsCommandObjectSchedule${kind === 'host' ? 'Host' : 'Service'}DowntimeCommandForm`,
    };
    // Include an unrelated form first, to check we pick the right one.
    return html(res, commandForm('/elsewhere', 'Other') + commandForm(self, names[action ?? ''] ?? 'x'));
  }
  html(res, 'not found', 404);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  opts = { basicAuth: false, forbidCommands: false, hideForms: false };
  sessions = new Set();
  logins = 0;
  posted = [];
  server = await startMockServer(handler);
});

afterEach(async () => {
  vi.useRealTimers();
  await server.close();
});

const make = (over: Partial<ServerConfig> = {}) =>
  new IcingaWeb2Server(
    serverConfig({ type: 'icingaweb2', url: `${server.url}${BASE}`, username: 'alice', password: 'secret', ...over }),
  );

/* ------------------------------------------------------------------ tests */

describe('value helpers', () => {
  it('reads IcingaWeb2 booleans', () => {
    for (const v of [true, 1, '1', 'y', 'sticky', 'true']) expect(truthy(v)).toBe(true);
    for (const v of [false, 0, '0', 'n', null, undefined, '']) expect(truthy(v)).toBe(false);
  });

  it('reads timestamps in seconds, milliseconds and ISO', () => {
    expect(toMs('1700000000')).toBe(1700000000000);
    expect(toMs(1700000000.5)).toBe(1700000000500);
    expect(toMs(1700000000123)).toBe(1700000000123);
    expect(toMs('2026-01-02T09:00:00.000Z')).toBe(Date.parse('2026-01-02T09:00:00Z'));
    expect(toMs(null)).toBeUndefined();
    expect(toMs('0')).toBeUndefined();
    expect(toMs('garbage')).toBeUndefined();
  });

  it('maps states', () => {
    expect(webHostState('0')).toBe('UP');
    expect(webHostState('1', 'y')).toBe('DOWN');
    expect(webHostState('1', 'n')).toBe('UNREACHABLE');
    expect(webHostState('2', undefined)).toBe('UNREACHABLE');
    expect(webHostState('99')).toBe('PENDING');
    expect(webServiceState('2')).toBe('CRITICAL');
    expect(webServiceState('99')).toBe('PENDING');
    expect(webServiceState('7')).toBe('UNKNOWN');
  });

  it('formats date/time fields', () => {
    expect(webDateTime(new Date(2026, 2, 4, 5, 6, 7).getTime())).toBe('2026-03-04T05:06:07');
  });
});

describe('HTML form helpers', () => {
  it('parses attributes with any quoting and entities', () => {
    expect(parseAttributes(`<input type=hidden name='a' value="x &amp; &#39;y&#x27;" disabled>`)).toEqual({
      type: 'hidden',
      name: 'a',
      value: "x & 'y'",
      disabled: '',
    });
  });

  it('collects named fields, skipping unchecked checkboxes', () => {
    const [f] = parseForms(
      '<form action="/a?x=1&amp;y=2"><input name="h" type="hidden" value="1"><input type="checkbox" name="c" value="y"><input type="checkbox" name="d" value="y" checked><button name="btn_submit" value="Go">Go</button></form>',
    );
    expect(f).toEqual({ action: '/a?x=1&y=2', name: undefined, fields: [['h', '1'], ['d', 'y'], ['btn_submit', 'Go']] });
  });

  it('finds forms by action or name', () => {
    const page = '<form name="One" action="/x/check-now"></form><form name="Two" action="/y"></form>';
    expect(findForm(page, { action: 'check-now' })?.name).toBe('One');
    expect(findForm(page, { name: 'Two' })?.action).toBe('/y');
    expect(findForm(page, { action: 'nope' })).toBeUndefined();
  });

  it('extracts form errors', () => {
    expect(formErrors('<ul class="errors foo"><li>Bad &amp; wrong</li><li> <b>x</b> </li></ul>')).toEqual(['Bad & wrong', 'x']);
    expect(formErrors('<ul class="list"><li>fine</li></ul>')).toEqual([]);
  });
});

describe('IcingaWeb2 login', () => {
  it('logs in with the web form, then reuses the session', async () => {
    const s = make();
    await s.fetchProblems();
    await s.fetchProblems();
    expect(logins).toBe(1);
    const loginPost = server.requests.find((r) => r.method === 'POST' && r.path.endsWith('/authentication/login'))!;
    const form = new URLSearchParams(loginPost.body);
    expect(form.get('CSRFToken')).toBe(CSRF);
    expect(form.get('formUID')).toBe('form_login');
    expect(form.get('btn_submit')).toBe('Login');
    expect(form.has('rememberme')).toBe(false);
    expect(server.requests.at(-1)!.headers.cookie).toBe('Icingaweb2=s1');
  });

  it('logs in again when the session expires', async () => {
    const s = make();
    await s.fetchProblems();
    sessions.clear();
    await s.fetchProblems();
    expect(logins).toBe(2);
  });

  it('works with HTTP basic auth without a form login', async () => {
    opts.basicAuth = true;
    const problems = await make().fetchProblems();
    expect(problems.length).toBeGreaterThan(0);
    expect(logins).toBe(0);
  });

  it('reports wrong credentials with IcingaWeb2’s message', async () => {
    await expect(make({ password: 'wrong' }).fetchProblems()).rejects.toMatchObject({
      code: 'AUTH',
      message: expect.stringMatching(/login failed for "alice": Incorrect username or password/),
    });
  });

  it('reports a URL that is not IcingaWeb2', async () => {
    await expect(make({ url: `${server.url}/nothing-here` }).fetchProblems()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('Icinga DB Web backend', () => {
  it('queries problems with the needed columns', async () => {
    await make().fetchProblems();
    const hostReq = server.requests.find((r) => r.path === `${BASE}/icingadb/hosts` && cookieSid(r))!;
    expect(hostReq.query.get('host.state.is_problem')).toBe('y');
    expect(hostReq.query.get('format')).toBe('json');
    expect(hostReq.query.get('columns')).toContain('host.state.is_acknowledged');
    expect(hostReq.headers.accept).toBe('application/json');
  });

  it('maps hosts and services', async () => {
    const problems = await make().fetchProblems();
    expect(problems.find((p) => p.host === 'db01')).toMatchObject({
      kind: 'host',
      hostDisplayName: 'Database 01',
      state: 'DOWN',
      stateType: 'HARD',
      attempt: '3/3',
      output: 'PING CRITICAL loss 100%',
      acknowledged: true,
      notificationsEnabled: false,
      lastCheck: NOW - 30_000,
      durationSeconds: 3600,
    });
    expect(problems.find((p) => p.host === 'edge')).toMatchObject({ state: 'UNREACHABLE', stateType: 'SOFT', durationSeconds: 60 });
    expect(problems.find((p) => p.service === 'http')).toMatchObject({
      id: 's1|web01|http',
      hostDisplayName: 'Web 01',
      serviceDisplayName: 'HTTP',
      state: 'CRITICAL',
      stateType: 'SOFT',
      hostState: 'UP',
      hostInDowntime: true,
      hostAcknowledged: false,
      attempt: '2/5',
      flapping: true,
      activeChecksEnabled: false,
      durationSeconds: 120,
    });
  });

  it('acknowledges through the form with the CSRF token', async () => {
    await make().acknowledge(problem({ host: 'web01', service: 'http' }), {
      author: 'alice',
      comment: 'on it',
      sticky: true,
      notify: false,
      persistent: false,
    });
    const p = posted.at(-1)!;
    expect(p.path).toBe('/icingadb/service/acknowledge');
    expect(p.query.get('name')).toBe('http');
    expect(p.query.get('host.name')).toBe('web01');
    expect(p.headers['x-requested-with']).toBe('XMLHttpRequest');
    expect(Object.fromEntries(p.form)).toMatchObject({
      CSRFToken: CSRF,
      btn_submit: 'Submit & go',
      comment: 'on it',
      sticky: 'y',
      notify: 'n',
      persistent: 'n',
      expire: 'n',
    });
  });

  it('schedules a flexible downtime', async () => {
    const start = new Date(2026, 0, 2, 10, 0, 0).getTime();
    await make().scheduleDowntime(problem({ kind: 'host', host: 'db01' }), {
      author: 'a',
      comment: 'patching',
      start,
      end: start + 4 * 3600_000,
      fixed: false,
      durationSeconds: 5400,
    });
    const p = posted.at(-1)!;
    expect(p.path).toBe('/icingadb/host/schedule-downtime');
    expect(Object.fromEntries(p.form)).toMatchObject({
      flexible: 'y',
      start: '2026-01-02T10:00:00',
      end: '2026-01-02T14:00:00',
      hours: '1',
      minutes: '30',
    });
  });

  it('rechecks via the check-now form on the object page', async () => {
    await make().recheck(problem({ kind: 'host', host: 'db 01' }));
    const p = posted.at(-1)!;
    expect(p.path).toBe('/icingadb/host/check-now');
    expect(p.query.get('name')).toBe('db 01');
    expect(p.form.get('CSRFToken')).toBe(CSRF);
  });

  it('logs in before a command when there is no session yet', async () => {
    await make().recheck(problem());
    expect(logins).toBe(1);
    expect(posted).toHaveLength(1);
  });

  it('explains a missing command form (no permission)', async () => {
    opts.hideForms = true;
    await expect(make().recheck(problem())).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringMatching(/may lack the permission/),
    });
  });

  it('reports 403 on submit as FORBIDDEN', async () => {
    opts.forbidCommands = true;
    await expect(make().recheck(problem())).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('surfaces form validation errors', async () => {
    opts.rejectCommandWith = 'The end time must be greater than the start time';
    await expect(
      make().acknowledge(problem(), { author: 'a', comment: 'x', sticky: false, notify: false, persistent: false }),
    ).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringMatching(/end time must be greater/) });
  });

  it('rejects downtimes that end before they start', async () => {
    await expect(
      make().scheduleDowntime(problem(), { author: 'a', comment: '', start: NOW, end: NOW, fixed: true }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });
});

describe('monitoring module backend', () => {
  const mon = () => make({ icingaWebBackend: 'monitoring' });

  it('maps hosts and services', async () => {
    const problems = await mon().fetchProblems();
    expect(problems.find((p) => p.kind === 'host')).toMatchObject({
      host: 'db01',
      state: 'UNREACHABLE',
      attempt: '3/3',
      acknowledged: true,
      durationSeconds: 600,
      lastCheck: NOW - 10_000,
    });
    expect(problems.find((p) => p.service === 'disk')).toMatchObject({
      serviceDisplayName: 'Disk',
      state: 'WARNING',
      stateType: 'SOFT',
      hostState: 'DOWN',
      hostAcknowledged: true,
      inDowntime: true,
      activeChecksEnabled: false,
    });
    expect(problems.find((p) => p.service === 'new')!.state).toBe('PENDING');
    const req = server.requests.find((r) => r.path === `${BASE}/monitoring/list/services` && cookieSid(r))!;
    expect(req.query.get('service_problem')).toBe('1');
  });

  it('acknowledges using the named monitoring form and 1/0 flags', async () => {
    await mon().acknowledge(problem({ host: 'web01', service: 'disk' }), {
      author: 'a',
      comment: 'ack',
      sticky: false,
      notify: true,
      persistent: true,
    });
    const p = posted.at(-1)!;
    expect(p.path).toBe('/monitoring/service/acknowledge-problem');
    expect(p.query.get('host')).toBe('web01');
    expect(p.query.get('service')).toBe('disk');
    expect(p.form.get('formUID')).toBe('IcingaModuleMonitoringFormsCommandObjectAcknowledgeProblemCommandForm');
    expect(Object.fromEntries(p.form)).toMatchObject({ sticky: '0', notify: '1', persistent: '1', expire: '0' });
  });

  it('schedules a fixed downtime with type=fixed', async () => {
    await mon().scheduleDowntime(problem({ kind: 'host', host: 'db01' }), {
      author: 'a',
      comment: 'x',
      start: NOW,
      end: NOW + 3600_000,
      fixed: true,
    });
    const p = posted.at(-1)!;
    expect(p.form.get('formUID')).toBe('IcingaModuleMonitoringFormsCommandObjectScheduleHostDowntimeCommandForm');
    expect(p.form.get('type')).toBe('fixed');
  });

  it('rechecks via the check-now form on the show page', async () => {
    await mon().recheck(problem({ host: 'web01', service: 'disk' }));
    const p = posted.at(-1)!;
    expect(p.path).toBe('/monitoring/service/show');
    expect(p.form.get('formUID')).toBe('IcingaModuleMonitoringFormsCommandObjectCheckNowCommandForm');
  });
});

describe('form actions on other origins', () => {
  it('refuses to post credentials to another host', async () => {
    const evil = await startMockServer((_req, res) =>
      html(res, `<form action="http://evil.example/check-now"><input type="hidden" name="CSRFToken" value="x"></form>`),
    );
    const s = new IcingaWeb2Server(
      serverConfig({ type: 'icingaweb2', url: `${evil.url}${BASE}`, username: 'alice', password: 'secret' }),
    );
    // The page has no login form, so the "session" is accepted; the form posts elsewhere.
    await expect(s.recheck(problem())).rejects.toThrow(/Refusing to send credentials/);
    await evil.close();
  });
});
