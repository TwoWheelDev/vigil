import type { FilterConfig, Problem, RegexFilter } from '../shared/types';
import { VigilError } from './errors';

export function defaultFilters(): FilterConfig {
  const re = (): RegexFilter => ({ enabled: false, pattern: '', reverse: false });
  return {
    hideDownHosts: false,
    hideUnreachableHosts: false,
    hidePendingHosts: false,
    hideFlappingHosts: false,
    hideCriticalServices: false,
    hideWarningServices: false,
    hideUnknownServices: false,
    hidePendingServices: false,
    hideFlappingServices: false,
    hideAcknowledged: false,
    hideNotificationsDisabled: false,
    hideChecksDisabled: false,
    hideDowntime: false,
    hideServicesOnAcknowledgedHosts: false,
    hideServicesOnDownHosts: false,
    hideServicesOnUnreachableHosts: false,
    hideServicesOnDowntimeHosts: false,
    hideSoftStateHosts: false,
    hideSoftStateServices: false,
    minDurationSeconds: 0,
    regex: {
      host: re(),
      service: re(),
      statusInformation: re(),
      duration: re(),
      attempt: re(),
      groups: re(),
    },
  };
}

/** "1d 2h 3m 4s" — the same shape the classic UIs (and Nagstamon) show. */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${d}d ${h}h ${m}m ${s % 60}s`;
}

/** Compile a user regex, reporting syntax errors as CONFIG_INVALID. */
export function compileRegex(name: string, pattern: string): RegExp {
  try {
    return new RegExp(pattern, 'i');
  } catch (err) {
    throw new VigilError('CONFIG_INVALID', `The ${name} filter regex is invalid: ${(err as Error).message}`, {
      cause: err,
    });
  }
}

/** Validate every enabled regex; returns a list of human readable problems. */
export function validateFilters(f: FilterConfig): string[] {
  const errors: string[] = [];
  for (const [name, rf] of Object.entries(f.regex)) {
    if (!rf.enabled) continue;
    try {
      compileRegex(name, rf.pattern);
    } catch (err) {
      errors.push((err as Error).message);
    }
  }
  if (!(f.minDurationSeconds >= 0)) errors.push('Minimum duration must be zero or more');
  return errors;
}

type Predicate = (p: Problem) => boolean;

function regexPredicate(rf: RegexFilter, name: string, values: (p: Problem) => string[]): Predicate | undefined {
  if (!rf.enabled || rf.pattern === '') return undefined;
  const re = compileRegex(name, rf.pattern);
  // Hide when it matches; reverse hides when it does NOT match.
  return (p) => {
    const vals = values(p);
    const matches = vals.some((v) => re.test(v));
    return rf.reverse ? !matches : matches;
  };
}

/**
 * Build a function that returns the reason a problem is hidden, or undefined
 * when it should be shown. Compiling once keeps per-problem cost low.
 */
export function compileFilters(f: FilterConfig): (p: Problem) => string | undefined {
  const rules: Array<[string, Predicate]> = [];
  const add = (enabled: boolean, reason: string, pred: Predicate) => {
    if (enabled) rules.push([reason, pred]);
  };
  const isHost = (p: Problem) => p.kind === 'host';
  const isSvc = (p: Problem) => p.kind === 'service';

  add(f.hideDownHosts, 'down host', (p) => isHost(p) && p.state === 'DOWN');
  add(f.hideUnreachableHosts, 'unreachable host', (p) => isHost(p) && p.state === 'UNREACHABLE');
  add(f.hidePendingHosts, 'pending host', (p) => isHost(p) && p.state === 'PENDING');
  add(f.hideFlappingHosts, 'flapping host', (p) => isHost(p) && p.flapping);

  add(f.hideCriticalServices, 'critical service', (p) => isSvc(p) && p.state === 'CRITICAL');
  add(f.hideWarningServices, 'warning service', (p) => isSvc(p) && p.state === 'WARNING');
  add(f.hideUnknownServices, 'unknown service', (p) => isSvc(p) && p.state === 'UNKNOWN');
  add(f.hidePendingServices, 'pending service', (p) => isSvc(p) && p.state === 'PENDING');
  add(f.hideFlappingServices, 'flapping service', (p) => isSvc(p) && p.flapping);

  add(f.hideAcknowledged, 'acknowledged', (p) => p.acknowledged);
  add(f.hideNotificationsDisabled, 'notifications disabled', (p) => !p.notificationsEnabled);
  add(f.hideChecksDisabled, 'checks disabled', (p) => !p.activeChecksEnabled);
  add(f.hideDowntime, 'in downtime', (p) => p.inDowntime);

  add(f.hideServicesOnAcknowledgedHosts, 'host acknowledged', (p) => isSvc(p) && !!p.hostAcknowledged);
  add(f.hideServicesOnDownHosts, 'host down', (p) => isSvc(p) && p.hostState === 'DOWN');
  add(f.hideServicesOnUnreachableHosts, 'host unreachable', (p) => isSvc(p) && p.hostState === 'UNREACHABLE');
  add(f.hideServicesOnDowntimeHosts, 'host in downtime', (p) => isSvc(p) && !!p.hostInDowntime);

  add(f.hideSoftStateHosts, 'soft state', (p) => isHost(p) && p.stateType === 'SOFT');
  add(f.hideSoftStateServices, 'soft state', (p) => isSvc(p) && p.stateType === 'SOFT');

  add(f.minDurationSeconds > 0, 'too recent', (p) => p.durationSeconds < f.minDurationSeconds);

  const re = f.regex;
  const regexRules: Array<[string, Predicate | undefined]> = [
    ['host regex', regexPredicate(re.host, 'host', (p) => [p.host, p.hostDisplayName])],
    [
      'service regex',
      // Like Nagstamon, the service regex only applies to services.
      (() => {
        const pred = regexPredicate(re.service, 'service', (p) => [p.service ?? '', p.serviceDisplayName ?? '']);
        return pred && ((p: Problem) => isSvc(p) && pred(p));
      })(),
    ],
    ['status information regex', regexPredicate(re.statusInformation, 'status information', (p) => [p.output])],
    ['duration regex', regexPredicate(re.duration, 'duration', (p) => [formatDuration(p.durationSeconds)])],
    ['attempt regex', regexPredicate(re.attempt, 'attempt', (p) => [p.attempt])],
    ['groups regex', regexPredicate(re.groups, 'groups', (p) => p.groups ?? [])],
  ];
  for (const [reason, pred] of regexRules) if (pred) rules.push([reason, pred]);

  return (p) => {
    for (const [reason, pred] of rules) if (pred(p)) return reason;
    return undefined;
  };
}

export function applyFilters(problems: Problem[], f: FilterConfig): Problem[] {
  const hidden = compileFilters(f);
  return problems.filter((p) => hidden(p) === undefined);
}

const SEVERITY: Record<string, number> = {
  DOWN: 0,
  UNREACHABLE: 1,
  CRITICAL: 2,
  UNKNOWN: 3,
  WARNING: 4,
  PENDING: 5,
  UP: 6,
  OK: 6,
};

/** Most severe first, then longest-standing first, then by name. */
export function sortProblems(problems: Problem[]): Problem[] {
  return [...problems].sort(
    (a, b) =>
      (SEVERITY[a.state] ?? 9) - (SEVERITY[b.state] ?? 9) ||
      b.durationSeconds - a.durationSeconds ||
      a.host.localeCompare(b.host) ||
      (a.service ?? '').localeCompare(b.service ?? ''),
  );
}
