import { describe, expect, it } from 'vitest';
import {
  flagsOf,
  formatAgo,
  formatDurationShort,
  groupByServer,
  groupSummary,
  joinArgs,
  matchesSearch,
  sortBy,
  splitArgs,
  toLocalInput,
} from '../src/renderer/view';
import { problem } from './helpers/factories';

describe('formatting', () => {
  it('formats short durations', () => {
    expect(formatDurationShort(5)).toBe('5s');
    expect(formatDurationShort(65)).toBe('1m 5s');
    expect(formatDurationShort(3700)).toBe('1h 1m');
    expect(formatDurationShort(90000)).toBe('1d 1h 0m');
  });

  it('formats relative times', () => {
    expect(formatAgo(undefined, 0)).toBe('—');
    expect(formatAgo(1000, 61000)).toBe('1m 0s ago');
    expect(formatAgo(5000, 0)).toBe('just now');
  });

  it('formats datetime-local values', () => {
    expect(toLocalInput(new Date(2026, 4, 6, 7, 8).getTime())).toBe('2026-05-06T07:08');
  });
});

describe('flagsOf', () => {
  it('lists active flags', () => {
    expect(flagsOf(problem()).map((f) => f.label)).toEqual([]);
    expect(
      flagsOf(problem({ acknowledged: true, inDowntime: true, flapping: true, activeChecksEnabled: false, notificationsEnabled: false, stateType: 'SOFT' })).map(
        (f) => f.label,
      ),
    ).toEqual(['ACK', 'DT', 'FLAP', 'PASV', 'MUTE', 'SOFT']);
  });
});

describe('matchesSearch', () => {
  const p = problem({ host: 'web01', service: 'HTTP', output: 'Connection refused' });
  it('matches every term across fields, case-insensitively', () => {
    expect(matchesSearch(p, '')).toBe(true);
    expect(matchesSearch(p, 'WEB http')).toBe(true);
    expect(matchesSearch(p, 'refused')).toBe(true);
    expect(matchesSearch(p, 'web db')).toBe(false);
  });
});

describe('sortBy', () => {
  const a = problem({ host: 'b', state: 'WARNING', durationSeconds: 5 });
  const b = problem({ host: 'a', state: 'CRITICAL', durationSeconds: 50 });
  it('keeps the incoming order without a key', () => {
    expect(sortBy([a, b], undefined, true)).toEqual([a, b]);
  });
  it('sorts by column in both directions', () => {
    expect(sortBy([a, b], 'host', true)).toEqual([b, a]);
    expect(sortBy([a, b], 'duration', false)).toEqual([b, a]);
    expect(sortBy([a, b], 'state', true)).toEqual([b, a]);
  });
});

describe('splitArgs / joinArgs', () => {
  it('splits like a shell without running one', () => {
    expect(splitArgs(`-l admin "$HOST$" 'a b' x\\y ""`)).toEqual(['-l', 'admin', '$HOST$', 'a b', 'x\\y', '']);
    expect(splitArgs('"say \\"hi\\""')).toEqual(['say "hi"']);
    expect(splitArgs('   ')).toEqual([]);
  });
  it('round-trips', () => {
    const args = ['-e', 'a b', 'say "hi"', '', '$HOST$'];
    expect(splitArgs(joinArgs(args))).toEqual(args);
  });
});

describe('groupByServer', () => {
  const servers = [
    { serverId: 'b', serverName: 'B', health: 'ok' as const, problemCount: 2 },
    { serverId: 'a', serverName: 'A', health: 'error' as const, problemCount: 0 },
    { serverId: 'c', serverName: 'C', health: 'ok' as const, problemCount: 0 },
  ];
  const p1 = problem({ serverId: 'b', host: 'x', state: 'WARNING' });
  const p2 = problem({ serverId: 'b', host: 'y', state: 'CRITICAL' });
  const p3 = problem({ serverId: 'gone', host: 'z' });

  it('keeps server order, includes servers without problems and drops orphans', () => {
    const groups = groupByServer([p1, p2, p3], servers);
    expect(groups.map((g) => g.server.serverId)).toEqual(['b', 'a', 'c']);
    expect(groups[0]!.problems).toEqual([p1, p2]);
    expect(groups[1]!.problems).toEqual([]);
  });

  it('summarises each group, most severe first', () => {
    const [b, a] = groupByServer([p1, p2], servers);
    expect(groupSummary(b!)).toEqual([
      ['CRITICAL', 1],
      ['WARNING', 1],
    ]);
    expect(groupSummary(a!)).toEqual([]);
  });
});
