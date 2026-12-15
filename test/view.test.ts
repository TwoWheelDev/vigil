import { describe, expect, it } from 'vitest';
import {
  bulkSummary,
  clickSelect,
  flagsOf,
  formatAgo,
  formatDurationShort,
  groupByServer,
  groupSummary,
  joinArgs,
  matchesSearch,
  pruneSelection,
  runBulk,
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

describe('clickSelect', () => {
  const order = ['a', 'b', 'c', 'd', 'e'];
  const none = { toggle: false, range: false };
  const ctrl = { toggle: true, range: false };
  const shift = { toggle: false, range: true };
  const ids = (s: { ids: Set<string> }) => [...s.ids].sort();

  it('plain click selects only that row', () => {
    const s = clickSelect({ ids: new Set(['a', 'b']), anchor: 'a' }, 'c', order, none);
    expect(ids(s)).toEqual(['c']);
    expect(s.anchor).toBe('c');
  });

  it('ctrl toggles rows in and out', () => {
    let s = clickSelect({ ids: new Set() }, 'a', order, none);
    s = clickSelect(s, 'c', order, ctrl);
    expect(ids(s)).toEqual(['a', 'c']);
    s = clickSelect(s, 'a', order, ctrl);
    expect(ids(s)).toEqual(['c']);
  });

  it('shift selects a range from the anchor in either direction', () => {
    let s = clickSelect({ ids: new Set() }, 'b', order, none);
    s = clickSelect(s, 'd', order, shift);
    expect(ids(s)).toEqual(['b', 'c', 'd']);
    s = clickSelect(s, 'a', order, shift); // anchor stays at b
    expect(ids(s)).toEqual(['a', 'b']);
  });

  it('ctrl+shift adds a range to the existing selection', () => {
    let s = clickSelect({ ids: new Set() }, 'a', order, none);
    s = clickSelect(s, 'd', order, ctrl); // anchor d
    s = clickSelect(s, 'e', order, { toggle: true, range: true });
    expect(ids(s)).toEqual(['a', 'd', 'e']);
  });

  it('shift without a usable anchor behaves like a plain click', () => {
    expect(ids(clickSelect({ ids: new Set() }, 'c', order, shift))).toEqual(['c']);
    expect(ids(clickSelect({ ids: new Set(['x']), anchor: 'gone' }, 'c', order, shift))).toEqual(['c']);
  });
});

describe('pruneSelection', () => {
  it('drops rows that are no longer visible', () => {
    const s = pruneSelection({ ids: new Set(['a', 'b', 'z']), anchor: 'z' }, ['a', 'b', 'c']);
    expect([...s.ids]).toEqual(['a', 'b']);
    expect(s.anchor).toBeUndefined();
  });
});

describe('runBulk / bulkSummary', () => {
  it('runs everything, collects failures and limits concurrency', async () => {
    let active = 0;
    let peak = 0;
    const r = await runBulk(
      [1, 2, 3, 4, 5, 6, 7],
      async (n) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((res) => setTimeout(res, 5));
        active--;
        if (n === 3) throw new Error('boom');
        return n % 2 === 0 ? { ok: false as const, error: 'denied' } : { ok: true as const };
      },
      2,
    );
    expect(peak).toBe(2);
    expect(r.succeeded.sort()).toEqual([1, 5, 7]);
    expect(r.failed.map((f) => [f.item, f.error]).sort()).toEqual([
      [2, 'denied'],
      [3, 'boom'],
      [4, 'denied'],
      [6, 'denied'],
    ]);
  });

  it('handles an empty list', async () => {
    expect(await runBulk([], async () => ({ ok: true as const }))).toEqual({ succeeded: [], failed: [] });
  });

  it('summarises results', () => {
    const name = (s: string) => s;
    expect(bulkSummary('Acknowledged', { succeeded: ['a'], failed: [] }, name)).toBe('Acknowledged a');
    expect(bulkSummary('Acknowledged', { succeeded: ['a', 'b'], failed: [] }, name)).toBe('Acknowledged 2 items');
    expect(
      bulkSummary(
        'Acknowledged',
        { succeeded: ['a'], failed: ['b', 'c', 'd', 'e'].map((item) => ({ item, error: 'no' })) },
        name,
      ),
    ).toBe('Acknowledged 1 of 5. 4 failed: b: no; c: no; d: no (and 1 more)');
  });
});
