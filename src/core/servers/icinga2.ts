import type { HostState, Problem, ServiceState, StateType } from '../../shared/types';
import { VigilError } from '../errors';
import { AckOptions, BaseServer, DowntimeOptions, nowMs } from './base';

/** Raw shapes returned by the Icinga 2 REST API (only the fields we use). */
interface I2CheckResult {
  output?: string;
}
interface I2HostAttrs {
  name: string;
  display_name?: string;
  state: number;
  state_type: number;
  check_attempt?: number;
  max_check_attempts?: number;
  last_check?: number;
  last_state_change?: number;
  last_check_result?: I2CheckResult | null;
  acknowledgement?: number;
  downtime_depth?: number;
  is_flapping?: boolean;
  enable_notifications?: boolean;
  enable_active_checks?: boolean;
  enable_passive_checks?: boolean;
  last_reachable?: boolean;
  groups?: string[];
}
interface I2ServiceAttrs extends Omit<I2HostAttrs, 'name'> {
  name: string;
  host_name: string;
}
interface I2Result<A, J = Record<string, unknown>> {
  name: string;
  type: string;
  attrs: A;
  joins?: J;
}
interface I2Response<A, J = Record<string, unknown>> {
  results: Array<I2Result<A, J>>;
}
interface I2ActionResponse {
  results: Array<{ code: number; status: string }>;
}

const COMMON_ATTRS = [
  'display_name',
  'state',
  'state_type',
  'check_attempt',
  'max_check_attempts',
  'last_check',
  'last_state_change',
  'last_check_result',
  'acknowledgement',
  'downtime_depth',
  'is_flapping',
  'enable_notifications',
  'enable_active_checks',
  'enable_passive_checks',
  'last_reachable',
  'groups',
];

const HOST_JOINS = [
  'host.name',
  'host.display_name',
  'host.state',
  'host.last_reachable',
  'host.acknowledgement',
  'host.downtime_depth',
  'host.last_check_result',
  'host.groups',
];

const SERVICE_STATES: ServiceState[] = ['OK', 'WARNING', 'CRITICAL', 'UNKNOWN'];

export function mapHostState(state: number, reachable: boolean | undefined, checked: boolean): HostState {
  if (!checked) return 'PENDING';
  if (state === 0) return 'UP';
  if (reachable === false) return 'UNREACHABLE';
  return 'DOWN';
}

export function mapServiceState(state: number, checked: boolean): ServiceState {
  if (!checked) return 'PENDING';
  return SERVICE_STATES[state] ?? 'UNKNOWN';
}

function stateType(t: number | undefined): StateType {
  return t === 0 ? 'SOFT' : 'HARD';
}

function secToMs(v: number | undefined): number | undefined {
  return typeof v === 'number' && v > 0 ? Math.round(v * 1000) : undefined;
}

function ensureResults<A, J>(data: unknown, what: string): Array<I2Result<A, J>> {
  const results = (data as I2Response<A, J> | null)?.results;
  if (!Array.isArray(results)) {
    throw new VigilError('PARSE', `Unexpected Icinga 2 response for ${what}: missing "results" array`);
  }
  return results;
}

/** Icinga 2 via its REST API (default port 5665). */
export class Icinga2Server extends BaseServer {
  async fetchProblems(): Promise<Problem[]> {
    const [hosts, services] = await Promise.all([this.fetchHosts(), this.fetchServices()]);
    return [...hosts, ...services];
  }

  private async query<A, J>(type: 'hosts' | 'services', body: Record<string, unknown>): Promise<Array<I2Result<A, J>>> {
    const data = await this.http.json<unknown>({
      method: 'POST',
      path: `v1/objects/${type}`,
      headers: { 'X-HTTP-Method-Override': 'GET' },
      json: body,
    });
    return ensureResults<A, J>(data, type);
  }

  private async fetchHosts(): Promise<Problem[]> {
    const results = await this.query<I2HostAttrs, never>('hosts', {
      attrs: ['name', ...COMMON_ATTRS],
      filter: 'host.state != 0 || !host.last_check_result',
    });
    const now = nowMs();
    return results.map((r) => {
      const a = r.attrs;
      const name = a.name ?? r.name;
      const lastStateChange = secToMs(a.last_state_change);
      return {
        id: this.problemId(name),
        serverId: this.config.id,
        serverName: this.config.name,
        kind: 'host',
        host: name,
        hostDisplayName: a.display_name || name,
        state: mapHostState(a.state, a.last_reachable, !!a.last_check_result),
        stateType: stateType(a.state_type),
        attempt: `${a.check_attempt ?? 1}/${a.max_check_attempts ?? 1}`,
        output: a.last_check_result?.output ?? '',
        lastCheck: secToMs(a.last_check),
        lastStateChange,
        durationSeconds: lastStateChange ? Math.max(0, Math.round((now - lastStateChange) / 1000)) : 0,
        acknowledged: (a.acknowledgement ?? 0) > 0,
        inDowntime: (a.downtime_depth ?? 0) > 0,
        flapping: !!a.is_flapping,
        notificationsEnabled: a.enable_notifications !== false,
        activeChecksEnabled: a.enable_active_checks !== false,
        passiveChecksEnabled: a.enable_passive_checks !== false,
        groups: a.groups ?? [],
      } satisfies Problem;
    });
  }

  private async fetchServices(): Promise<Problem[]> {
    type Joins = { host?: Partial<I2HostAttrs> };
    const results = await this.query<I2ServiceAttrs, Joins>('services', {
      attrs: ['name', 'host_name', ...COMMON_ATTRS],
      joins: HOST_JOINS,
      filter: 'service.state != 0 || !service.last_check_result',
    });
    const now = nowMs();
    return results.map((r) => {
      const a = r.attrs;
      const host = a.host_name ?? r.name.split('!')[0] ?? '';
      const svc = a.name ?? r.name.split('!')[1] ?? '';
      const h = r.joins?.host;
      const lastStateChange = secToMs(a.last_state_change);
      return {
        id: this.problemId(host, svc),
        serverId: this.config.id,
        serverName: this.config.name,
        kind: 'service',
        host,
        hostDisplayName: h?.display_name || host,
        service: svc,
        serviceDisplayName: a.display_name || svc,
        state: mapServiceState(a.state, !!a.last_check_result),
        hostState: h ? mapHostState(h.state ?? 0, h.last_reachable, h.last_check_result !== null) : undefined,
        stateType: stateType(a.state_type),
        attempt: `${a.check_attempt ?? 1}/${a.max_check_attempts ?? 1}`,
        output: a.last_check_result?.output ?? '',
        lastCheck: secToMs(a.last_check),
        lastStateChange,
        durationSeconds: lastStateChange ? Math.max(0, Math.round((now - lastStateChange) / 1000)) : 0,
        acknowledged: (a.acknowledgement ?? 0) > 0,
        inDowntime: (a.downtime_depth ?? 0) > 0,
        flapping: !!a.is_flapping,
        notificationsEnabled: a.enable_notifications !== false,
        activeChecksEnabled: a.enable_active_checks !== false,
        passiveChecksEnabled: a.enable_passive_checks !== false,
        hostAcknowledged: (h?.acknowledgement ?? 0) > 0,
        hostInDowntime: (h?.downtime_depth ?? 0) > 0,
        groups: [...(h?.groups ?? []), ...(a.groups ?? [])],
      } satisfies Problem;
    });
  }

  /** Filter selecting exactly one object, using filter_vars to avoid injection. */
  private target(p: Problem): Record<string, unknown> {
    if (p.kind === 'service') {
      return {
        type: 'Service',
        filter: 'host.name == vigil_host && service.name == vigil_service',
        filter_vars: { vigil_host: p.host, vigil_service: p.service },
      };
    }
    return { type: 'Host', filter: 'host.name == vigil_host', filter_vars: { vigil_host: p.host } };
  }

  private async action(name: string, p: Problem, body: Record<string, unknown>): Promise<void> {
    const data = await this.http.json<I2ActionResponse>({
      method: 'POST',
      path: `v1/actions/${name}`,
      json: { ...this.target(p), ...body },
    });
    const results = data?.results ?? [];
    if (results.length === 0) {
      throw new VigilError('ACTION_FAILED', `Icinga 2 ${name}: no matching object for ${describe(p)}`);
    }
    const failed = results.find((r) => r.code < 200 || r.code >= 300);
    if (failed) throw new VigilError('ACTION_FAILED', `Icinga 2 ${name} failed: ${failed.status}`);
  }

  async acknowledge(p: Problem, o: AckOptions): Promise<void> {
    await this.action('acknowledge-problem', p, {
      author: o.author,
      comment: o.comment,
      sticky: o.sticky,
      notify: o.notify,
      persistent: o.persistent,
    });
  }

  async scheduleDowntime(p: Problem, o: DowntimeOptions): Promise<void> {
    if (o.end <= o.start) throw new VigilError('CONFIG_INVALID', 'Downtime end must be after its start');
    await this.action('schedule-downtime', p, {
      author: o.author,
      comment: o.comment,
      start_time: Math.floor(o.start / 1000),
      end_time: Math.floor(o.end / 1000),
      fixed: o.fixed,
      ...(o.fixed ? {} : { duration: o.durationSeconds ?? Math.floor((o.end - o.start) / 1000) }),
    });
  }

  async recheck(p: Problem): Promise<void> {
    await this.action('reschedule-check', p, { next_check: Math.floor(nowMs() / 1000), force: true });
  }
}

function describe(p: Problem): string {
  return p.service ? `${p.host}/${p.service}` : p.host;
}
