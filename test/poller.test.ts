import { describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../src/core/config';
import { VigilError } from '../src/core/errors';
import { Poller } from '../src/core/poller';
import type { MonitorServer } from '../src/core/servers';
import type { AppConfig, Problem, ServerConfig, Snapshot } from '../src/shared/types';
import { problem, serverConfig } from './helpers/factories';

/** Deterministic timers: nothing runs until the test calls `fire`. */
function manualTimers() {
  let now = 1_000_000;
  const timers = new Map<number, { at: number; fn: () => void; ms: number }>();
  let seq = 0;
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => {
      const id = ++seq;
      timers.set(id, { at: now + ms, fn, ms });
      return id;
    },
    clearTimer: (h: unknown) => void timers.delete(h as number),
    pending: () => [...timers.values()].map((t) => t.ms),
    /** Advance to the next timer and run it. */
    async fire() {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) throw new Error('no timers');
      timers.delete(next[0]);
      now = next[1].at;
      next[1].fn();
      await flush();
    },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

class FakeServer implements MonitorServer {
  results: Array<Problem[] | Error> = [];
  calls = 0;
  destroyed = false;
  constructor(readonly config: ServerConfig) {}
  async fetchProblems(): Promise<Problem[]> {
    this.calls++;
    const r = this.results.length > 1 ? this.results.shift()! : this.results[0] ?? [];
    if (r instanceof Error) throw r;
    return r;
  }
  acknowledge = vi.fn(async () => undefined);
  scheduleDowntime = vi.fn(async () => undefined);
  recheck = vi.fn(async () => undefined);
  destroy() {
    this.destroyed = true;
  }
}

function setup(servers: ServerConfig[] = [serverConfig()], over: Partial<AppConfig> = {}) {
  const t = manualTimers();
  const fakes = new Map<string, FakeServer>();
  const cfg: AppConfig = { ...defaultConfig(), servers, ...over };
  cfg.settings = { ...cfg.settings, pollIntervalSeconds: 60 };
  const poller = new Poller(cfg, {
    ...t,
    maxBackoffMs: 8 * 60_000,
    createServer: (c) => {
      const f = new FakeServer(c);
      fakes.set(c.id, f);
      return f;
    },
  });
  const snapshots: Snapshot[] = [];
  const news: Problem[][] = [];
  poller.on('snapshot', (s) => snapshots.push(s));
  poller.on('new-problems', (p) => news.push(p));
  return { t, poller, fakes, cfg, snapshots, news, last: () => snapshots.at(-1)! };
}

describe('Poller', () => {
  it('polls on start and on every interval', async () => {
    const { t, poller, fakes, last } = setup();
    fakes.get('s1')!.results = [[problem()]];
    poller.start();
    await flush();
    expect(fakes.get('s1')!.calls).toBe(1);
    expect(last().problems).toHaveLength(1);
    expect(last().servers[0]).toMatchObject({ health: 'ok', problemCount: 1, nextPollInSeconds: 60 });
    expect(t.pending()).toEqual([60_000]);
    await t.fire();
    expect(fakes.get('s1')!.calls).toBe(2);
    poller.stop();
    expect(t.pending()).toEqual([]);
  });

  it('does not poll disabled servers', async () => {
    const { poller, fakes, last } = setup([serverConfig({ enabled: false })]);
    poller.start();
    await poller.refresh();
    expect(fakes.get('s1')!.calls).toBe(0);
    expect(poller.snapshot().servers[0]!.health).toBe('disabled');
    expect(last).toBeDefined();
  });

  it('isolates failing servers from healthy ones', async () => {
    const { poller, fakes, last } = setup([serverConfig({ id: 'a' }), serverConfig({ id: 'b', name: 'B' })]);
    fakes.get('a')!.results = [new VigilError('AUTH', 'bad password')];
    fakes.get('b')!.results = [[problem({ serverId: 'b', id: 'b|x|' })]];
    poller.start();
    await flush();
    const snap = last();
    expect(snap.problems.map((p) => p.serverId)).toEqual(['b']);
    expect(snap.servers.find((s) => s.serverId === 'a')).toMatchObject({
      health: 'error',
      errorCode: 'AUTH',
      error: 'bad password',
    });
  });

  it('wraps unexpected errors with the server name', async () => {
    const { poller, fakes } = setup();
    fakes.get('s1')!.results = [new Error('kaboom')];
    await poller.refresh();
    expect(poller.snapshot().servers[0]).toMatchObject({ errorCode: 'UNKNOWN', error: 'Test: kaboom' });
  });

  it('backs off exponentially on retryable errors and resets on success', async () => {
    const { t, poller, fakes } = setup();
    const f = fakes.get('s1')!;
    f.results = [
      new VigilError('TIMEOUT', 't'),
      new VigilError('TIMEOUT', 't'),
      new VigilError('TIMEOUT', 't'),
      new VigilError('TIMEOUT', 't'),
      new VigilError('TIMEOUT', 't'),
      [],
    ];
    poller.start();
    await flush();
    const delays: number[] = [t.pending()[0]!];
    for (let i = 0; i < 5; i++) {
      await t.fire();
      delays.push(t.pending()[0]!);
    }
    expect(delays).toEqual([60_000, 120_000, 240_000, 480_000, 480_000, 60_000]);
  });

  it('keeps the normal interval for errors that need the user', async () => {
    const { t, poller, fakes } = setup();
    fakes.get('s1')!.results = [new VigilError('AUTH', 'no')];
    poller.start();
    await flush();
    await t.fire();
    expect(t.pending()).toEqual([60_000]);
  });

  it('drops stale problems when a server starts failing', async () => {
    const { t, poller, fakes, last } = setup();
    fakes.get('s1')!.results = [[problem()], new VigilError('TIMEOUT', 'x')];
    poller.start();
    await flush();
    expect(last().problems).toHaveLength(1);
    await t.fire();
    expect(last().problems).toHaveLength(0);
  });

  it('does not run overlapping polls for one server', async () => {
    const { poller, fakes } = setup();
    let release!: () => void;
    const f = fakes.get('s1')!;
    f.fetchProblems = vi.fn(() => new Promise<Problem[]>((r) => (release = () => r([]))));
    const a = poller.refresh();
    const b = poller.refresh();
    release();
    await Promise.all([a, b]);
    expect(f.fetchProblems).toHaveBeenCalledTimes(1);
  });

  it('applies filters, sorts and counts', async () => {
    const { poller, fakes, cfg } = setup();
    fakes.get('s1')!.results = [
      [
        problem({ host: 'a', state: 'WARNING' }),
        problem({ host: 'b', state: 'CRITICAL' }),
        problem({ host: 'c', state: 'CRITICAL', acknowledged: true }),
      ],
    ];
    await poller.refresh();
    expect(poller.snapshot().problems.map((p) => p.host)).toEqual(['b', 'c', 'a']);
    poller.updateConfig({ ...cfg, filters: { ...cfg.filters, hideAcknowledged: true } });
    const snap = poller.snapshot();
    expect(snap.problems.map((p) => p.host)).toEqual(['b', 'a']);
    expect(snap.counts.CRITICAL).toBe(1);
    expect(snap.counts.WARNING).toBe(1);
  });

  it('announces only problems that are new and visible', async () => {
    const { t, poller, fakes, news, cfg } = setup();
    poller.updateConfig({ ...cfg, filters: { ...cfg.filters, hideAcknowledged: true } });
    const f = fakes.get('s1')!;
    const p1 = problem({ host: 'a' });
    const p2 = problem({ host: 'b' });
    const p3 = problem({ host: 'c', acknowledged: true });
    f.results = [[p1], [p1, p2, p3], new VigilError('TIMEOUT', 'x'), [p1, p2]];
    poller.start();
    await flush();
    expect(news).toEqual([]); // first poll is the baseline
    await t.fire();
    expect(news).toEqual([[p2]]);
    await t.fire(); // failure
    await t.fire(); // recovery: p1 and p2 were already announced
    expect(news).toHaveLength(1);
  });

  it('recreates only servers whose config changed', async () => {
    const { poller, fakes, cfg } = setup([serverConfig({ id: 'a' }), serverConfig({ id: 'b' })]);
    const oldA = fakes.get('a')!;
    const oldB = fakes.get('b')!;
    poller.updateConfig({ ...cfg, servers: [serverConfig({ id: 'a' }), serverConfig({ id: 'b', timeoutMs: 9999 })] });
    expect(fakes.get('a')).toBe(oldA);
    expect(fakes.get('b')).not.toBe(oldB);
    expect(oldB.destroyed).toBe(true);
    poller.updateConfig({ ...cfg, servers: [serverConfig({ id: 'a' })] });
    expect(poller.snapshot().servers.map((s) => s.serverId)).toEqual(['a']);
  });

  it('ignores results from a server replaced mid-poll', async () => {
    const { poller, fakes, cfg } = setup();
    let release!: (p: Problem[]) => void;
    fakes.get('s1')!.fetchProblems = () => new Promise((r) => (release = r));
    const pending = poller.refresh();
    poller.updateConfig({ ...cfg, servers: [serverConfig({ name: 'Renamed' })] });
    release([problem()]);
    await pending;
    expect(poller.snapshot().problems).toEqual([]);
  });

  it('shows a server whose client cannot be created as an error', () => {
    const t = manualTimers();
    const poller = new Poller(
      { ...defaultConfig(), servers: [serverConfig()] },
      {
        ...t,
        createServer: () => {
          throw new VigilError('CONFIG_INVALID', 'bad proxy');
        },
      },
    );
    expect(poller.snapshot().servers[0]).toMatchObject({ health: 'error', errorCode: 'CONFIG_INVALID' });
  });

  it('finds problems and servers by id', async () => {
    const { poller, fakes } = setup();
    const p = problem();
    fakes.get('s1')!.results = [[p]];
    await poller.refresh();
    expect(poller.findProblem(p.id)).toEqual(p);
    expect(poller.findProblem('nope')).toBeUndefined();
    expect(poller.getServer('s1')).toBe(fakes.get('s1'));
  });

  it('clears everything on dispose', async () => {
    const { poller, fakes, t } = setup();
    poller.start();
    await flush();
    poller.dispose();
    expect(fakes.get('s1')!.destroyed).toBe(true);
    expect(t.pending()).toEqual([]);
  });
});
