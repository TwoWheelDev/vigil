import type { HostState, Icinga1DateFormat, Problem, ServiceState, StateType } from '../../shared/types';
import { VigilError } from '../errors';
import { joinUrl, parseJson } from '../http';
import { AckOptions, BaseServer, DowntimeOptions, nowMs } from './base';

/** Raw Icinga 1.x classic CGI JSON shapes (status.cgi?jsonoutput). */
export interface I1HostStatus {
  host_name?: string;
  host?: string;
  host_display_name?: string;
  status: string;
  last_check?: string;
  duration?: string;
  attempts?: string;
  status_information?: string;
  is_flapping?: boolean;
  has_been_acknowledged?: boolean;
  in_scheduled_downtime?: boolean;
  notifications_enabled?: boolean;
  active_checks_enabled?: boolean;
  passive_checks_enabled?: boolean;
  state_type?: string;
}
export interface I1ServiceStatus extends I1HostStatus {
  service_description?: string;
  service?: string;
  service_display_name?: string;
}
interface I1StatusResponse {
  cgi_json_version?: string;
  status?: { host_status?: I1HostStatus[]; service_status?: I1ServiceStatus[] };
}

/** status.cgi bitmasks. */
const HOST_STATUS_TYPES = 1 | 4 | 8; // pending | down | unreachable
const SERVICE_STATUS_TYPES = 1 | 4 | 8 | 16; // pending | warning | unknown | critical
const PROPS_HARD = 262144;
const PROPS_SOFT = 524288;

/** Command numbers understood by cmd.cgi. */
export const CMD = {
  ACK_HOST: 33,
  ACK_SERVICE: 34,
  DOWNTIME_HOST: 55,
  DOWNTIME_SERVICE: 56,
  RECHECK_HOST: 96,
  RECHECK_SERVICE: 7,
} as const;

const HOST_STATES: ReadonlySet<string> = new Set(['UP', 'DOWN', 'UNREACHABLE', 'PENDING']);
const SERVICE_STATES: ReadonlySet<string> = new Set(['OK', 'WARNING', 'CRITICAL', 'UNKNOWN', 'PENDING']);

/** Parses "1d 2h 3m 4s" (Icinga 1 duration) into seconds. Unknown text yields 0. */
export function parseDuration(text: string | undefined): number {
  if (!text) return 0;
  let total = 0;
  let matched = false;
  const re = /(\d+)\s*([dhms])/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    matched = true;
    const n = Number(m[1]);
    switch (m[2]) {
      case 'd':
        total += n * 86400;
        break;
      case 'h':
        total += n * 3600;
        break;
      case 'm':
        total += n * 60;
        break;
      default:
        total += n;
    }
  }
  return matched ? total : 0;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** Formats a timestamp the way cmd.cgi expects for the configured date_format. */
export function formatIcinga1Date(ms: number, format: Icinga1DateFormat = 'us'): string {
  const d = new Date(ms);
  const Y = d.getFullYear();
  const M = pad(d.getMonth() + 1);
  const D = pad(d.getDate());
  const t = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  switch (format) {
    case 'euro':
      return `${D}-${M}-${Y} ${t}`;
    case 'iso8601':
      return `${Y}-${M}-${D} ${t}`;
    case 'strict-iso8601':
      return `${Y}-${M}-${D}T${t}`;
    default:
      return `${M}-${D}-${Y} ${t}`;
  }
}

/** Parses a last_check value in any of the known date formats. */
export function parseIcinga1Date(text: string | undefined, format: Icinga1DateFormat = 'us'): number | undefined {
  if (!text) return undefined;
  const iso = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(text);
  const other = /^(\d{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2}):(\d{2})/.exec(text);
  let parts: number[] | undefined;
  if (iso) {
    parts = iso.slice(1).map(Number);
  } else if (other) {
    const [a, b, y, h, mi, s] = other.slice(1).map(Number) as [number, number, number, number, number, number];
    parts = format === 'euro' ? [y, b, a, h, mi, s] : [y, a, b, h, mi, s];
  }
  if (!parts) return undefined;
  const [y, mo, d, h, mi, s] = parts as [number, number, number, number, number, number];
  if (y < 1980) return undefined; // "never checked" is reported as 1970/0
  return new Date(y, mo - 1, d, h, mi, s).getTime();
}

/**
 * The classic CGIs sometimes emit control characters inside JSON strings
 * (multi-line plugin output). Escape them so JSON.parse accepts the payload.
 */
export function sanitizeIcinga1Json(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f]/g, (c) => {
    if (c === '\n') return '\\n';
    if (c === '\r') return '\\r';
    if (c === '\t') return '\\t';
    return '';
  });
}

/** Extract the error text from a cmd.cgi HTML response, if any. */
export function cmdCgiError(html: string): string | undefined {
  const m = /class=['"]errorMessage['"][^>]*>([\s\S]*?)<\/(?:div|p|span)>/i.exec(html);
  if (!m) return undefined;
  return m[1]!.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() || 'cmd.cgi reported an error';
}

function stateFrom<T extends string>(raw: string, allowed: ReadonlySet<string>, fallback: T): T {
  const s = raw?.toUpperCase?.() ?? '';
  return (allowed.has(s) ? s : fallback) as T;
}

/** Icinga 1.x via the classic CGI JSON output (cgi-bin/status.cgi?jsonoutput). */
export class Icinga1Server extends BaseServer {
  async fetchProblems(): Promise<Problem[]> {
    const [hostsHard, hostsSoft, svcHard, svcSoft] = await Promise.all([
      this.status('host', PROPS_HARD),
      this.status('host', PROPS_SOFT),
      this.status('service', PROPS_HARD),
      this.status('service', PROPS_SOFT),
    ]);
    const hosts = [
      ...(hostsHard.status?.host_status ?? []).map((h) => this.mapHost(h, 'HARD')),
      ...(hostsSoft.status?.host_status ?? []).map((h) => this.mapHost(h, 'SOFT')),
    ];
    const hostIndex = new Map(hosts.map((h) => [h.host, h]));
    const services = [
      ...(svcHard.status?.service_status ?? []).map((s) => this.mapService(s, 'HARD', hostIndex)),
      ...(svcSoft.status?.service_status ?? []).map((s) => this.mapService(s, 'SOFT', hostIndex)),
    ];
    // De-duplicate in case an object changed between the hard and soft queries.
    const seen = new Set<string>();
    return [...hosts, ...services].filter((p) => (seen.has(p.id) ? false : (seen.add(p.id), true)));
  }

  private async status(kind: 'host' | 'service', props: number): Promise<I1StatusResponse> {
    const query =
      kind === 'host'
        ? { style: 'hostdetail', hoststatustypes: HOST_STATUS_TYPES, hostprops: props, jsonoutput: '' }
        : { host: 'all', servicestatustypes: SERVICE_STATUS_TYPES, serviceprops: props, jsonoutput: '' };
    const res = await this.http.requestOk({ path: 'status.cgi', query });
    let data: I1StatusResponse;
    try {
      data = JSON.parse(res.body) as I1StatusResponse;
    } catch {
      data = parseJson<I1StatusResponse>(sanitizeIcinga1Json(res.body), `${this.config.url}/status.cgi`);
    }
    if (!data || typeof data !== 'object' || !data.status || typeof data.status !== 'object') {
      throw new VigilError(
        'PARSE',
        `Unexpected response from ${this.config.url}/status.cgi: missing "status". Is this an Icinga 1 classic UI URL (…/cgi-bin)?`,
      );
    }
    return data;
  }

  private mapHost(h: I1HostStatus, stateType: StateType): Problem {
    const name = h.host_name ?? h.host ?? '';
    const durationSeconds = parseDuration(h.duration);
    return {
      id: this.problemId(name),
      serverId: this.config.id,
      serverName: this.config.name,
      kind: 'host',
      host: name,
      hostDisplayName: h.host_display_name || name,
      state: stateFrom<HostState>(h.status, HOST_STATES, 'DOWN'),
      stateType,
      attempt: h.attempts ?? '',
      output: (h.status_information ?? '').replace(/\s*\n\s*/g, ' ').trim(),
      lastCheck: parseIcinga1Date(h.last_check, this.config.dateFormat),
      lastStateChange: durationSeconds ? nowMs() - durationSeconds * 1000 : undefined,
      durationSeconds,
      acknowledged: !!h.has_been_acknowledged,
      inDowntime: !!h.in_scheduled_downtime,
      flapping: !!h.is_flapping,
      notificationsEnabled: h.notifications_enabled !== false,
      activeChecksEnabled: h.active_checks_enabled !== false,
      passiveChecksEnabled: h.passive_checks_enabled !== false,
    };
  }

  private mapService(s: I1ServiceStatus, stateType: StateType, hosts: Map<string, Problem>): Problem {
    const host = s.host_name ?? s.host ?? '';
    const svc = s.service_description ?? s.service ?? '';
    const h = hosts.get(host);
    const durationSeconds = parseDuration(s.duration);
    return {
      id: this.problemId(host, svc),
      serverId: this.config.id,
      serverName: this.config.name,
      kind: 'service',
      host,
      hostDisplayName: s.host_display_name || host,
      service: svc,
      serviceDisplayName: s.service_display_name || svc,
      state: stateFrom<ServiceState>(s.status, SERVICE_STATES, 'UNKNOWN'),
      // Hosts not in the problem list are UP.
      hostState: (h?.state as HostState | undefined) ?? 'UP',
      hostAcknowledged: h?.acknowledged ?? false,
      hostInDowntime: h?.inDowntime ?? false,
      stateType,
      attempt: s.attempts ?? '',
      output: (s.status_information ?? '').replace(/\s*\n\s*/g, ' ').trim(),
      lastCheck: parseIcinga1Date(s.last_check, this.config.dateFormat),
      lastStateChange: durationSeconds ? nowMs() - durationSeconds * 1000 : undefined,
      durationSeconds,
      acknowledged: !!s.has_been_acknowledged,
      inDowntime: !!s.in_scheduled_downtime,
      flapping: !!s.is_flapping,
      notificationsEnabled: s.notifications_enabled !== false,
      activeChecksEnabled: s.active_checks_enabled !== false,
      passiveChecksEnabled: s.passive_checks_enabled !== false,
    };
  }

  /** POSTs to cmd.cgi. Field order matters to Icinga 1, so callers pass fields in order. */
  private async command(fields: Array<[string, string | undefined]>): Promise<void> {
    const form: Record<string, string> = {};
    for (const [k, v] of fields) if (v !== undefined) form[k] = v;
    // Icinga 1.11+ rejects commands whose Referer is not its own cmd.cgi
    // ("not coming from Classic UI" / CSRF protection), so present as such.
    const referer = joinUrl(this.config.url, 'cmd.cgi').toString();
    const res = await this.http.requestOk({ method: 'POST', path: 'cmd.cgi', form, headers: { Referer: referer } });
    const err = cmdCgiError(res.body);
    if (err) {
      const hint = /csrf|referer|classic ui/i.test(err)
        ? ` (Vigil sent Referer ${referer}; if Icinga sits behind a reverse proxy, make sure the server URL is the public CGI URL users open in the browser)`
        : '';
      throw new VigilError('ACTION_FAILED', `Icinga 1 rejected the command: ${err}${hint}`);
    }
  }

  async acknowledge(p: Problem, o: AckOptions): Promise<void> {
    await this.command([
      ['cmd_typ', String(p.kind === 'service' ? CMD.ACK_SERVICE : CMD.ACK_HOST)],
      ['cmd_mod', '2'],
      ['host', p.host],
      ['service', p.kind === 'service' ? p.service : undefined],
      ['com_author', o.author],
      ['com_data', o.comment],
      ['btnSubmit', 'Commit'],
      // Icinga treats a present flag as "on" whatever its value, so omit disabled flags.
      ['send_notification', o.notify ? '1' : undefined],
      ['persistent', o.persistent ? 'on' : undefined],
      ['sticky_ack', o.sticky ? '1' : undefined],
    ]);
  }

  async scheduleDowntime(p: Problem, o: DowntimeOptions): Promise<void> {
    if (o.end <= o.start) throw new VigilError('CONFIG_INVALID', 'Downtime end must be after its start');
    const fmt = this.config.dateFormat;
    const dur = o.durationSeconds ?? Math.floor((o.end - o.start) / 1000);
    await this.command([
      ['cmd_typ', String(p.kind === 'service' ? CMD.DOWNTIME_SERVICE : CMD.DOWNTIME_HOST)],
      ['cmd_mod', '2'],
      ['trigger', '0'],
      ['host', p.host],
      ['service', p.kind === 'service' ? p.service : undefined],
      ['com_author', o.author],
      ['com_data', o.comment],
      ['fixed', o.fixed ? '1' : '0'],
      ['start_time', formatIcinga1Date(o.start, fmt)],
      ['end_time', formatIcinga1Date(o.end, fmt)],
      ['hours', String(Math.floor(dur / 3600))],
      ['minutes', String(Math.floor((dur % 3600) / 60))],
      ['btnSubmit', 'Commit'],
    ]);
  }

  async recheck(p: Problem): Promise<void> {
    await this.command([
      ['cmd_typ', String(p.kind === 'service' ? CMD.RECHECK_SERVICE : CMD.RECHECK_HOST)],
      ['cmd_mod', '2'],
      ['host', p.host],
      ['service', p.kind === 'service' ? p.service : undefined],
      ['start_time', formatIcinga1Date(nowMs(), this.config.dateFormat)],
      ['force_check', 'on'],
      ['btnSubmit', 'Commit'],
    ]);
  }
}
