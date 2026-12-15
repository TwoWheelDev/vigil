import { describe, expect, it } from 'vitest';
import {
  applyFilters,
  compileFilters,
  defaultFilters,
  formatDuration,
  sortProblems,
  validateFilters,
} from '../src/core/filters';
import type { FilterConfig, Problem } from '../src/shared/types';
import { problem } from './helpers/factories';

const hostDown = problem({ kind: 'host', host: 'db01', state: 'DOWN' });
const hostUnreach = problem({ kind: 'host', host: 'edge', state: 'UNREACHABLE' });
const hostPending = problem({ kind: 'host', host: 'new', state: 'PENDING' });
const crit = problem({ host: 'web01', service: 'HTTP', state: 'CRITICAL' });
const warn = problem({ host: 'web02', service: 'Disk', state: 'WARNING' });
const unknown = problem({ host: 'web03', service: 'NTP', state: 'UNKNOWN' });
const pendingSvc = problem({ host: 'web04', service: 'New', state: 'PENDING' });

function shown(over: Partial<FilterConfig>, problems: Problem[]): string[] {
  return applyFilters(problems, { ...defaultFilters(), ...over }).map((p) => p.id);
}

describe('defaults', () => {
  it('show everything', () => {
    const all = [hostDown, hostUnreach, hostPending, crit, warn, unknown, pendingSvc];
    expect(applyFilters(all, defaultFilters())).toHaveLength(all.length);
  });
});

describe('state filters', () => {
  const all = [hostDown, hostUnreach, hostPending, crit, warn, unknown, pendingSvc];
  it.each<[keyof FilterConfig, Problem]>([
    ['hideDownHosts', hostDown],
    ['hideUnreachableHosts', hostUnreach],
    ['hidePendingHosts', hostPending],
    ['hideCriticalServices', crit],
    ['hideWarningServices', warn],
    ['hideUnknownServices', unknown],
    ['hidePendingServices', pendingSvc],
  ])('%s hides only %s', (flag, target) => {
    const ids = shown({ [flag]: true }, all);
    expect(ids).not.toContain(target.id);
    expect(ids).toHaveLength(all.length - 1);
  });
});

describe('attribute filters', () => {
  const ack = problem({ host: 'a', acknowledged: true });
  const dt = problem({ host: 'b', inDowntime: true });
  const flapHost = problem({ kind: 'host', host: 'c', state: 'DOWN', flapping: true });
  const flapSvc = problem({ host: 'd', flapping: true });
  const noNotif = problem({ host: 'e', notificationsEnabled: false });
  const passive = problem({ host: 'f', activeChecksEnabled: false });
  const softHost = problem({ kind: 'host', host: 'g', state: 'DOWN', stateType: 'SOFT' });
  const softSvc = problem({ host: 'h', stateType: 'SOFT' });
  const plain = problem({ host: 'z' });
  const all = [ack, dt, flapHost, flapSvc, noNotif, passive, softHost, softSvc, plain];

  it.each<[keyof FilterConfig, Problem[]]>([
    ['hideAcknowledged', [ack]],
    ['hideDowntime', [dt]],
    ['hideFlappingHosts', [flapHost]],
    ['hideFlappingServices', [flapSvc]],
    ['hideNotificationsDisabled', [noNotif]],
    ['hideChecksDisabled', [passive]],
    ['hideSoftStateHosts', [softHost]],
    ['hideSoftStateServices', [softSvc]],
  ])('%s', (flag, hidden) => {
    const ids = shown({ [flag]: true }, all);
    for (const h of hidden) expect(ids).not.toContain(h.id);
    expect(ids).toHaveLength(all.length - hidden.length);
  });
});

describe('services depending on their host', () => {
  const onDown = problem({ host: 'a', hostState: 'DOWN' });
  const onUnreach = problem({ host: 'b', hostState: 'UNREACHABLE' });
  const onAck = problem({ host: 'c', hostAcknowledged: true });
  const onDt = problem({ host: 'd', hostInDowntime: true });
  const hostItself = problem({ kind: 'host', host: 'a', state: 'DOWN', acknowledged: true, inDowntime: false });
  const all = [onDown, onUnreach, onAck, onDt, hostItself];

  it.each<[keyof FilterConfig, Problem]>([
    ['hideServicesOnDownHosts', onDown],
    ['hideServicesOnUnreachableHosts', onUnreach],
    ['hideServicesOnAcknowledgedHosts', onAck],
    ['hideServicesOnDowntimeHosts', onDt],
  ])('%s hides the service but keeps the host', (flag, target) => {
    const ids = shown({ [flag]: true }, all);
    expect(ids).not.toContain(target.id);
    expect(ids).toContain(hostItself.id);
  });
});

describe('minimum duration', () => {
  it('hides problems younger than the threshold', () => {
    const young = problem({ host: 'y', durationSeconds: 30 });
    const old = problem({ host: 'o', durationSeconds: 300 });
    expect(shown({ minDurationSeconds: 60 }, [young, old])).toEqual([old.id]);
  });
});

describe('regex filters', () => {
  const re = (pattern: string, reverse = false) => ({ enabled: true, pattern, reverse });
  const withRegex = (key: keyof FilterConfig['regex'], pattern: string, reverse = false): Partial<FilterConfig> => ({
    regex: { ...defaultFilters().regex, [key]: re(pattern, reverse) },
  });

  const a = problem({ host: 'web01', hostDisplayName: 'Frontend', service: 'HTTP', output: 'timeout', attempt: '1/3', durationSeconds: 90, groups: ['prod'] });
  const b = problem({ host: 'db01', service: 'MySQL', output: 'OK-ish', attempt: '3/3', durationSeconds: 7200, groups: ['staging'] });
  const h = problem({ kind: 'host', host: 'db02', state: 'DOWN' });

  it('host regex hides matches (case-insensitive) and checks display names', () => {
    expect(shown(withRegex('host', '^WEB'), [a, b])).toEqual([b.id]);
    expect(shown(withRegex('host', 'frontend'), [a, b])).toEqual([b.id]);
  });

  it('reverse shows only matches', () => {
    expect(shown(withRegex('host', '^web', true), [a, b])).toEqual([a.id]);
  });

  it('service regex never hides hosts', () => {
    expect(shown(withRegex('service', '.*'), [a, b, h])).toEqual([h.id]);
  });

  it('status information regex', () => {
    expect(shown(withRegex('statusInformation', 'timeout'), [a, b])).toEqual([b.id]);
  });

  it('duration regex matches the "Xd Xh Xm Xs" form', () => {
    expect(shown(withRegex('duration', '^0d 0h'), [a, b])).toEqual([b.id]);
  });

  it('attempt regex', () => {
    expect(shown(withRegex('attempt', '^1/'), [a, b])).toEqual([b.id]);
  });

  it('groups regex', () => {
    expect(shown(withRegex('groups', '^prod$', true), [a, b])).toEqual([a.id]);
  });

  it('ignores enabled filters with an empty pattern', () => {
    expect(shown(withRegex('host', ''), [a, b])).toHaveLength(2);
  });

  it('reports invalid regexes', () => {
    const f = { ...defaultFilters(), ...withRegex('host', '([') };
    expect(validateFilters(f)[0]).toMatch(/host filter regex is invalid/);
    expect(() => compileFilters(f)).toThrow(/invalid/);
  });

  it('tells why a problem is hidden', () => {
    const hidden = compileFilters({ ...defaultFilters(), hideAcknowledged: true });
    expect(hidden(problem({ acknowledged: true }))).toBe('acknowledged');
    expect(hidden(problem())).toBeUndefined();
  });
});

describe('formatDuration', () => {
  it('formats like the classic UI', () => {
    expect(formatDuration(0)).toBe('0d 0h 0m 0s');
    expect(formatDuration(90061)).toBe('1d 1h 1m 1s');
    expect(formatDuration(-5)).toBe('0d 0h 0m 0s');
  });
});

describe('sortProblems', () => {
  it('orders by severity, then age, then name', () => {
    const p1 = problem({ host: 'b', state: 'WARNING', durationSeconds: 10 });
    const p2 = problem({ host: 'a', state: 'CRITICAL', durationSeconds: 10 });
    const p3 = problem({ kind: 'host', host: 'z', state: 'DOWN' });
    const p4 = problem({ host: 'c', state: 'CRITICAL', durationSeconds: 999 });
    expect(sortProblems([p1, p2, p3, p4]).map((p) => p.host)).toEqual(['z', 'c', 'a', 'b']);
  });
});
