import type { HostState, IcingaWebBackend, Problem, ServiceState, StateType } from '../../shared/types';
import { VigilError } from '../errors';
import { findForm, formErrors, parseForms, type HtmlForm } from '../html';
import { joinUrl, parseJson, statusError, type HttpRequest, type HttpResponse } from '../http';
import { AckOptions, BaseServer, DowntimeOptions, nowMs } from './base';

/* ------------------------------------------------------------------ helpers */

type Raw = Record<string, unknown>;

/** IcingaWeb2 returns booleans as true/false, 0/1, "0"/"1", "y"/"n" or "sticky". */
export function truthy(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return ['1', 'y', 'yes', 'true', 'sticky'].includes(v.toLowerCase());
  return false;
}

/** Epoch seconds, epoch milliseconds or an ISO string → epoch ms. */
export function toMs(v: unknown): number | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  const n = typeof v === 'number' ? v : /^\d+(\.\d+)?$/.test(String(v)) ? Number(v) : NaN;
  if (Number.isFinite(n)) return n <= 0 ? undefined : Math.round(n > 1e12 ? n : n * 1000);
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : undefined;
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function str(v: unknown): string {
  return v === null || v === undefined ? '' : String(v);
}

function obj(v: unknown): Raw {
  return v && typeof v === 'object' ? (v as Raw) : {};
}

export function webHostState(state: unknown, reachable: unknown = true): HostState {
  const s = num(state, 0);
  if (s === 99) return 'PENDING';
  if (s === 0) return 'UP';
  if (s === 2 || (reachable !== undefined && reachable !== null && !truthy(reachable))) return 'UNREACHABLE';
  return 'DOWN';
}

export function webServiceState(state: unknown): ServiceState {
  const s = num(state, 3);
  if (s === 99) return 'PENDING';
  return (['OK', 'WARNING', 'CRITICAL', 'UNKNOWN'] as const)[s] ?? 'UNKNOWN';
}

function stateType(v: unknown): StateType {
  return v === 'soft' || v === 0 || v === '0' ? 'SOFT' : 'HARD';
}

/** "YYYY-MM-DDTHH:MM:SS" in local time, as Icinga Web's date/time fields expect. */
export function webDateTime(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function flatten(output: unknown): string {
  return str(output).replace(/\s*\n\s*/g, ' ').trim();
}

function qs(params: Record<string, string>): string {
  return new URLSearchParams(params).toString();
}

const IDB_HOST_COLUMNS = [
  'host.name',
  'host.display_name',
  'host.state.soft_state',
  'host.state.state_type',
  'host.state.last_update',
  'host.state.check_attempt',
  'host.max_check_attempts',
  'host.state.output',
  'host.active_checks_enabled',
  'host.passive_checks_enabled',
  'host.notifications_enabled',
  'host.state.is_flapping',
  'host.state.is_acknowledged',
  'host.state.in_downtime',
  'host.state.last_state_change',
  'host.state.is_reachable',
];

const IDB_SERVICE_COLUMNS = [
  'service.name',
  'service.display_name',
  'service.host.name',
  'service.host.display_name',
  'service.host.state.soft_state',
  'service.host.state.is_reachable',
  'service.host.state.is_acknowledged',
  'service.host.state.in_downtime',
  'service.state.soft_state',
  'service.state.state_type',
  'service.state.last_update',
  'service.state.check_attempt',
  'service.max_check_attempts',
  'service.state.output',
  'service.active_checks_enabled',
  'service.passive_checks_enabled',
  'service.notifications_enabled',
  'service.state.is_flapping',
  'service.state.is_acknowledged',
  'service.state.in_downtime',
  'service.state.last_state_change',
  'service.state.is_reachable',
];

const MON_HOST_ADD = ['host_last_check', 'host_passive_checks_enabled'];
const MON_SERVICE_ADD = [
  'service_last_check',
  'service_is_reachable',
  'service_passive_checks_enabled',
  'host_acknowledged',
  'host_in_downtime',
  'host_state',
];

/* ------------------------------------------------------------------- server */

/**
 * IcingaWeb2, using either Icinga DB Web (`/icingadb`) or the legacy
 * monitoring module (`/monitoring`). Users and permissions are those managed
 * in IcingaWeb2. Logs in with the web form (session cookie), and also sends
 * HTTP Basic credentials so setups with external auth work too.
 */
export class IcingaWeb2Server extends BaseServer {
  private cookies = new Map<string, string>();
  private loggingIn?: Promise<void>;

  get backend(): IcingaWebBackend {
    return this.config.icingaWebBackend ?? 'icingadb';
  }

  /* ---------------- session ---------------- */

  private storeCookies(res: HttpResponse): void {
    const set = res.headers['set-cookie'];
    for (const c of Array.isArray(set) ? set : set ? [set] : []) {
      const [pair, ...attrs] = c.split(';');
      const eq = pair!.indexOf('=');
      if (eq < 1) continue;
      const name = pair!.slice(0, eq).trim();
      const value = pair!.slice(eq + 1).trim();
      const expired = attrs.some((a) => /^\s*max-age\s*=\s*0\s*$/i.test(a)) || value === 'deleted';
      if (expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  private async send(req: HttpRequest): Promise<HttpResponse> {
    const headers: Record<string, string> = { Referer: joinUrl(this.config.url, '').toString(), ...req.headers };
    if (this.cookies.size) headers['Cookie'] = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await this.http.request({ ...req, headers });
    this.storeCookies(res);
    return res;
  }

  /** True when IcingaWeb2 wants us to log in first. */
  static needsLogin(res: HttpResponse): boolean {
    if (res.status === 401) return true;
    const loc = String(res.headers.location ?? res.headers['x-icinga-redirect'] ?? '');
    if (res.status >= 300 && res.status < 400 && /authentication\/login/.test(decodeURIComponent(loc))) return true;
    if (res.status === 200 && /authentication\/login/.test(decodeURIComponent(String(res.headers['x-icinga-redirect'] ?? '')))) {
      return true;
    }
    const type = String(res.headers['content-type'] ?? '');
    return res.status === 200 && type.includes('html') && parseForms(res.body).some((f) => isLoginForm(f));
  }

  private login(): Promise<void> {
    this.loggingIn ??= this.doLogin().finally(() => (this.loggingIn = undefined));
    return this.loggingIn;
  }

  private async doLogin(): Promise<void> {
    this.cookies.clear();
    const page = await this.send({ path: 'authentication/login' });
    if (page.status >= 400) throw statusError(page, this.config.url);
    const form = parseForms(page.body).find(isLoginForm);
    if (!form) {
      // Already authenticated (e.g. external auth) or not an IcingaWeb2 URL.
      if (page.status >= 300 && page.status < 400) return;
      throw new VigilError('PARSE', `No IcingaWeb2 login form at ${this.config.url}/authentication/login: check the URL`);
    }
    const fields = new Map(form.fields);
    fields.set('username', this.config.username);
    fields.set('password', this.config.password);
    const res = await this.send({
      method: 'POST',
      path: 'authentication/login',
      form: Object.fromEntries(fields),
    });
    if (res.status >= 500) throw statusError(res, this.config.url);
    const stillLogin = res.status === 200 && parseForms(res.body).some(isLoginForm);
    if (stillLogin || res.status === 401 || res.status === 403) {
      const why = formErrors(res.body)[0];
      throw new VigilError('AUTH', `IcingaWeb2 login failed for "${this.config.username}"${why ? `: ${why}` : ''}`, {
        status: res.status,
      });
    }
  }

  /** Send a request, logging in and retrying once if the session is missing or expired. */
  private async authed(req: HttpRequest): Promise<HttpResponse> {
    let res = await this.send(req);
    if (IcingaWeb2Server.needsLogin(res)) {
      await this.login();
      res = await this.send(req);
      if (IcingaWeb2Server.needsLogin(res)) {
        throw new VigilError('AUTH', `IcingaWeb2 did not accept the session for "${this.config.username}"`, { status: res.status });
      }
    }
    return res;
  }

  private async getJson(path: string): Promise<Raw[]> {
    const res = await this.authed({ path, headers: { Accept: 'application/json' } });
    if (res.status < 200 || res.status >= 300) throw statusError(res, this.config.url);
    const data = parseJson<unknown>(res.body, `${this.config.url}/${path.split('?')[0]}`);
    // Icinga DB Web may wrap rows; the monitoring module returns a plain array.
    const rows = Array.isArray(data) ? data : (obj(data).data ?? obj(obj(data).data).rows);
    if (!Array.isArray(rows)) {
      throw new VigilError('PARSE', `Unexpected IcingaWeb2 response from ${path.split('?')[0]}: expected a list`);
    }
    return rows as Raw[];
  }

  /* ---------------- status ---------------- */

  async fetchProblems(): Promise<Problem[]> {
    return this.backend === 'monitoring' ? this.fetchMonitoring() : this.fetchIcingaDb();
  }

  private async fetchIcingaDb(): Promise<Problem[]> {
    // Hosts first: a fresh session is set up by the first call only.
    const hosts = await this.getJson(
      `icingadb/hosts?host.state.is_problem=y&columns=${IDB_HOST_COLUMNS.join(',')}&format=json`,
    );
    const services = await this.getJson(
      `icingadb/services?service.state.is_problem=y&columns=${IDB_SERVICE_COLUMNS.join(',')}&format=json`,
    );
    const now = nowMs();
    const out: Problem[] = hosts.map((h) => {
      const st = obj(h.state);
      const name = str(h.name);
      const lsc = toMs(st.last_state_change);
      return {
        id: this.problemId(name),
        serverId: this.config.id,
        serverName: this.config.name,
        kind: 'host',
        host: name,
        hostDisplayName: str(h.display_name) || name,
        state: webHostState(st.soft_state, st.is_reachable),
        stateType: stateType(st.state_type),
        attempt: `${num(st.check_attempt, 1)}/${num(h.max_check_attempts, 1)}`,
        output: flatten(st.output),
        lastCheck: toMs(st.last_update),
        lastStateChange: lsc,
        durationSeconds: lsc ? Math.max(0, Math.round((now - lsc) / 1000)) : 0,
        acknowledged: truthy(st.is_acknowledged),
        inDowntime: truthy(st.in_downtime),
        flapping: truthy(st.is_flapping),
        notificationsEnabled: h.notifications_enabled === undefined || truthy(h.notifications_enabled),
        activeChecksEnabled: h.active_checks_enabled === undefined || truthy(h.active_checks_enabled),
        passiveChecksEnabled: h.passive_checks_enabled === undefined || truthy(h.passive_checks_enabled),
      } satisfies Problem;
    });
    for (const s of services) {
      const st = obj(s.state);
      const host = obj(s.host);
      const hst = obj(host.state);
      const hostName = str(host.name);
      const svc = str(s.name);
      const lsc = toMs(st.last_state_change);
      out.push({
        id: this.problemId(hostName, svc),
        serverId: this.config.id,
        serverName: this.config.name,
        kind: 'service',
        host: hostName,
        hostDisplayName: str(host.display_name) || hostName,
        service: svc,
        serviceDisplayName: str(s.display_name) || svc,
        state: webServiceState(st.soft_state),
        hostState: host.state ? webHostState(hst.soft_state, hst.is_reachable) : undefined,
        hostAcknowledged: truthy(hst.is_acknowledged),
        hostInDowntime: truthy(hst.in_downtime),
        stateType: stateType(st.state_type),
        attempt: `${num(st.check_attempt, 1)}/${num(s.max_check_attempts, 1)}`,
        output: flatten(st.output),
        lastCheck: toMs(st.last_update),
        lastStateChange: lsc,
        durationSeconds: lsc ? Math.max(0, Math.round((now - lsc) / 1000)) : 0,
        acknowledged: truthy(st.is_acknowledged),
        inDowntime: truthy(st.in_downtime),
        flapping: truthy(st.is_flapping),
        notificationsEnabled: s.notifications_enabled === undefined || truthy(s.notifications_enabled),
        activeChecksEnabled: s.active_checks_enabled === undefined || truthy(s.active_checks_enabled),
        passiveChecksEnabled: s.passive_checks_enabled === undefined || truthy(s.passive_checks_enabled),
      });
    }
    return out;
  }

  private async fetchMonitoring(): Promise<Problem[]> {
    const hosts = await this.getJson(`monitoring/list/hosts?host_problem=1&addColumns=${MON_HOST_ADD.join(',')}&format=json`);
    const services = await this.getJson(
      `monitoring/list/services?service_problem=1&addColumns=${MON_SERVICE_ADD.join(',')}&format=json`,
    );
    const now = nowMs();
    const dur = (lsc: number | undefined) => (lsc ? Math.max(0, Math.round((now - lsc) / 1000)) : 0);
    const out: Problem[] = hosts.map((h) => {
      const name = str(h.host_name);
      const lsc = toMs(h.host_last_state_change);
      return {
        id: this.problemId(name),
        serverId: this.config.id,
        serverName: this.config.name,
        kind: 'host',
        host: name,
        hostDisplayName: str(h.host_display_name) || name,
        state: webHostState(h.host_state, undefined),
        stateType: stateType(h.host_state_type),
        attempt: str(h.host_attempt),
        output: flatten(h.host_output),
        lastCheck: toMs(h.host_last_check),
        lastStateChange: lsc,
        durationSeconds: dur(lsc),
        acknowledged: truthy(h.host_acknowledged),
        inDowntime: truthy(h.host_in_downtime),
        flapping: truthy(h.host_is_flapping),
        notificationsEnabled: h.host_notifications_enabled === undefined || truthy(h.host_notifications_enabled),
        activeChecksEnabled: h.host_active_checks_enabled === undefined || truthy(h.host_active_checks_enabled),
        passiveChecksEnabled: h.host_passive_checks_enabled === undefined || truthy(h.host_passive_checks_enabled),
      } satisfies Problem;
    });
    for (const s of services) {
      const host = str(s.host_name);
      const svc = str(s.service_description);
      const lsc = toMs(s.service_last_state_change);
      out.push({
        id: this.problemId(host, svc),
        serverId: this.config.id,
        serverName: this.config.name,
        kind: 'service',
        host,
        hostDisplayName: str(s.host_display_name) || host,
        service: svc,
        serviceDisplayName: str(s.service_display_name) || svc,
        state: webServiceState(s.service_state),
        hostState: s.host_state !== undefined ? webHostState(s.host_state, undefined) : undefined,
        hostAcknowledged: truthy(s.host_acknowledged),
        hostInDowntime: truthy(s.host_in_downtime),
        stateType: stateType(s.service_state_type),
        attempt: str(s.service_attempt),
        output: flatten(s.service_output),
        lastCheck: toMs(s.service_last_check),
        lastStateChange: lsc,
        durationSeconds: dur(lsc),
        acknowledged: truthy(s.service_acknowledged),
        inDowntime: truthy(s.service_in_downtime),
        flapping: truthy(s.service_is_flapping),
        notificationsEnabled: s.service_notifications_enabled === undefined || truthy(s.service_notifications_enabled),
        activeChecksEnabled: s.service_active_checks_enabled === undefined || truthy(s.service_active_checks_enabled),
        passiveChecksEnabled: s.service_passive_checks_enabled === undefined || truthy(s.service_passive_checks_enabled),
      });
    }
    return out;
  }

  /* ---------------- commands ---------------- */

  /** Query string identifying the object for each backend. */
  private objectQuery(p: Problem): string {
    if (this.backend === 'monitoring') {
      return qs(p.kind === 'service' ? { host: p.host, service: p.service ?? '' } : { host: p.host });
    }
    return qs(p.kind === 'service' ? { name: p.service ?? '', 'host.name': p.host } : { name: p.host });
  }

  private commandPath(p: Problem, command: string): string {
    const module = this.backend === 'monitoring' ? 'monitoring' : 'icingadb';
    return `${module}/${p.kind}/${command}?${this.objectQuery(p)}`;
  }

  /**
   * Load the page holding a command form, then submit that form with its
   * CSRF token and hidden fields plus our values.
   */
  private async submitForm(
    p: Problem,
    pagePath: string,
    match: { action?: string; name?: string },
    values: Record<string, string>,
    fallbackActionPath?: string,
  ): Promise<void> {
    const xhr = this.backend === 'icingadb' ? { 'X-Requested-With': 'XMLHttpRequest' } : undefined;
    const page = await this.authed({ path: pagePath, headers: xhr });
    if (page.status === 403) {
      throw new VigilError('FORBIDDEN', `IcingaWeb2 user "${this.config.username}" may not run this command on ${describe(p)}`, {
        status: 403,
      });
    }
    if (page.status < 200 || page.status >= 300) throw statusError(page, this.config.url);
    const form: HtmlForm | undefined = findForm(page.body, match);
    if (!form) {
      throw new VigilError(
        'ACTION_FAILED',
        `IcingaWeb2 did not offer this command for ${describe(p)}. The user may lack the permission, or the object no longer exists.`,
      );
    }
    const fields = new Map(form.fields);
    for (const [k, v] of Object.entries(values)) fields.set(k, v);
    const pageUrl = joinUrl(this.config.url, pagePath).toString();
    const target = form.action
      ? { path: '', absoluteUrl: new URL(form.action, pageUrl).toString() }
      : fallbackActionPath
        ? { path: fallbackActionPath }
        : { path: '', absoluteUrl: pageUrl };
    const res = await this.authed({ method: 'POST', ...target, form: Object.fromEntries(fields), headers: xhr });
    if (res.status === 403) {
      throw new VigilError('FORBIDDEN', `IcingaWeb2 refused the command for ${describe(p)}`, { status: 403 });
    }
    if (res.status >= 400) throw statusError(res, this.config.url);
    const errors = formErrors(res.body);
    if (errors.length) throw new VigilError('ACTION_FAILED', `IcingaWeb2 rejected the command: ${errors.join('; ')}`);
  }

  async acknowledge(p: Problem, o: AckOptions): Promise<void> {
    const mon = this.backend === 'monitoring';
    const yes = (b: boolean) => (mon ? (b ? '1' : '0') : b ? 'y' : 'n');
    await this.submitForm(
      p,
      this.commandPath(p, mon ? 'acknowledge-problem' : 'acknowledge'),
      mon ? { name: 'IcingaModuleMonitoringFormsCommandObjectAcknowledgeProblemCommandForm', action: 'acknowledge-problem' } : { action: 'acknowledge' },
      { comment: o.comment, persistent: yes(o.persistent), sticky: yes(o.sticky), notify: yes(o.notify), expire: yes(false) },
    );
  }

  async scheduleDowntime(p: Problem, o: DowntimeOptions): Promise<void> {
    if (o.end <= o.start) throw new VigilError('CONFIG_INVALID', 'Downtime end must be after its start');
    const mon = this.backend === 'monitoring';
    const dur = o.durationSeconds ?? Math.floor((o.end - o.start) / 1000);
    const values: Record<string, string> = {
      comment: o.comment,
      start: webDateTime(o.start),
      end: webDateTime(o.end),
      hours: String(Math.floor(dur / 3600)),
      minutes: String(Math.floor((dur % 3600) / 60)),
    };
    if (mon) values.type = o.fixed ? 'fixed' : 'flexible';
    else values.flexible = o.fixed ? 'n' : 'y';
    const formName =
      p.kind === 'service'
        ? 'IcingaModuleMonitoringFormsCommandObjectScheduleServiceDowntimeCommandForm'
        : 'IcingaModuleMonitoringFormsCommandObjectScheduleHostDowntimeCommandForm';
    await this.submitForm(
      p,
      this.commandPath(p, 'schedule-downtime'),
      mon ? { name: formName, action: 'schedule-downtime' } : { action: 'schedule-downtime' },
      values,
    );
  }

  async recheck(p: Problem): Promise<void> {
    if (this.backend === 'monitoring') {
      await this.submitForm(
        p,
        `monitoring/${p.kind}/show?${this.objectQuery(p)}`,
        { name: 'IcingaModuleMonitoringFormsCommandObjectCheckNowCommandForm' },
        {},
      );
    } else {
      await this.submitForm(
        p,
        `icingadb/${p.kind}?${this.objectQuery(p)}`,
        { action: 'check-now' },
        {},
        this.commandPath(p, 'check-now'),
      );
    }
  }
}

function isLoginForm(f: HtmlForm): boolean {
  return (f.action ?? '').includes('authentication/login') || f.fields.some(([k]) => k === 'password');
}

function describe(p: Problem): string {
  return p.service ? `${p.host}/${p.service}` : p.host;
}
