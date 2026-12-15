import { EventEmitter } from 'node:events';
import type { AppConfig, Problem, ProblemState, ServerConfig, ServerStatus, Snapshot } from '../shared/types';
import { toVigilError } from './errors';
import { applyFilters, sortProblems } from './filters';
import { createServer, type MonitorServer } from './servers';

export interface PollerOptions {
  createServer?: (cfg: ServerConfig) => MonitorServer;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Upper bound for the back-off delay after repeated failures. */
  maxBackoffMs?: number;
}

interface ServerState {
  config: ServerConfig;
  server: MonitorServer;
  problems: Problem[];
  status: ServerStatus;
  failures: number;
  timer?: unknown;
  nextPollAt?: number;
  inFlight?: Promise<void>;
  /** Problem ids already announced, so a reconnect does not re-notify. */
  announced: Set<string>;
  firstPollDone: boolean;
}

export interface PollerEvents {
  snapshot: [Snapshot];
  'new-problems': [Problem[]];
}

const ALL_STATES: ProblemState[] = ['UP', 'DOWN', 'UNREACHABLE', 'PENDING', 'OK', 'WARNING', 'CRITICAL', 'UNKNOWN'];

/**
 * Polls every enabled server on the configured interval, backs off on
 * failures, and publishes filtered snapshots. Each server is isolated: one
 * failing server never prevents the others from being shown.
 */
export class Poller extends EventEmitter<PollerEvents> {
  private servers = new Map<string, ServerState>();
  private running = false;
  private readonly make: (cfg: ServerConfig) => MonitorServer;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (h: unknown) => void;
  private readonly maxBackoffMs: number;

  constructor(
    private config: AppConfig,
    opts: PollerOptions = {},
  ) {
    super();
    this.make = opts.createServer ?? createServer;
    this.now = opts.now ?? Date.now;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout));
    this.maxBackoffMs = opts.maxBackoffMs ?? 15 * 60 * 1000;
    this.rebuild();
  }

  get intervalMs(): number {
    return this.config.settings.pollIntervalSeconds * 1000;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    for (const st of this.servers.values()) if (st.config.enabled) void this.poll(st);
  }

  stop(): void {
    this.running = false;
    for (const st of this.servers.values()) this.cancel(st);
  }

  dispose(): void {
    this.stop();
    for (const st of this.servers.values()) st.server.destroy();
    this.servers.clear();
    this.removeAllListeners();
  }

  /** Apply a new config. Servers whose settings changed are recreated. */
  updateConfig(config: AppConfig): void {
    this.config = config;
    this.rebuild();
    if (this.running) {
      for (const st of this.servers.values()) {
        if (st.config.enabled && !st.inFlight && st.timer === undefined) void this.poll(st);
      }
    }
    this.publish();
  }

  /** Poll one server (or all) immediately. Resolves when the polls finish. */
  async refresh(serverId?: string): Promise<void> {
    const targets = [...this.servers.values()].filter(
      (s) => s.config.enabled && (serverId === undefined || s.config.id === serverId),
    );
    await Promise.all(targets.map((s) => this.poll(s)));
  }

  getServer(serverId: string): MonitorServer | undefined {
    return this.servers.get(serverId)?.server;
  }

  findProblem(id: string): Problem | undefined {
    for (const st of this.servers.values()) {
      const p = st.problems.find((x) => x.id === id);
      if (p) return p;
    }
    return undefined;
  }

  snapshot(): Snapshot {
    const all = [...this.servers.values()].flatMap((s) => s.problems);
    let visible: Problem[];
    try {
      visible = sortProblems(applyFilters(all, this.config.filters));
    } catch {
      // Filters are validated on save; never lose the view because of one.
      visible = sortProblems(all);
    }
    const counts = Object.fromEntries(ALL_STATES.map((s) => [s, 0])) as Record<ProblemState, number>;
    for (const p of visible) counts[p.state]++;
    const now = this.now();
    return {
      takenAt: now,
      problems: visible,
      counts,
      servers: [...this.servers.values()].map((s) => ({
        ...s.status,
        nextPollInSeconds: s.nextPollAt !== undefined ? Math.max(0, Math.round((s.nextPollAt - now) / 1000)) : undefined,
      })),
    };
  }

  private rebuild(): void {
    const wanted = new Map(this.config.servers.map((s) => [s.id, s]));
    for (const [id, st] of this.servers) {
      const next = wanted.get(id);
      if (!next || JSON.stringify(next) !== JSON.stringify(st.config)) {
        this.cancel(st);
        st.server.destroy();
        this.servers.delete(id);
      }
    }
    for (const cfg of this.config.servers) {
      if (this.servers.has(cfg.id)) continue;
      let server: MonitorServer;
      let status: ServerStatus = {
        serverId: cfg.id,
        serverName: cfg.name,
        health: cfg.enabled ? 'pending' : 'disabled',
        problemCount: 0,
      };
      try {
        server = this.make(cfg);
      } catch (err) {
        const e = toVigilError(err);
        status = { ...status, health: 'error', error: e.message, errorCode: e.code };
        server = brokenServer(cfg, err);
      }
      this.servers.set(cfg.id, {
        config: cfg,
        server,
        problems: [],
        status,
        failures: 0,
        announced: new Set(),
        firstPollDone: false,
      });
    }
  }

  private cancel(st: ServerState): void {
    if (st.timer !== undefined) this.clearTimer(st.timer);
    st.timer = undefined;
    st.nextPollAt = undefined;
  }

  private schedule(st: ServerState, delayMs: number): void {
    this.cancel(st);
    if (!this.running || !st.config.enabled || this.servers.get(st.config.id) !== st) return;
    st.nextPollAt = this.now() + delayMs;
    st.timer = this.setTimer(() => {
      st.timer = undefined;
      void this.poll(st);
    }, delayMs);
  }

  /** Delay before the next attempt: the interval, doubled per consecutive retryable failure. */
  backoffDelay(failures: number, retryable: boolean): number {
    if (failures === 0 || !retryable) return this.intervalMs;
    return Math.min(this.intervalMs * 2 ** (failures - 1), Math.max(this.maxBackoffMs, this.intervalMs));
  }

  private poll(st: ServerState): Promise<void> {
    if (st.inFlight) return st.inFlight;
    this.cancel(st);
    st.status = { ...st.status, lastAttempt: this.now() };
    st.inFlight = (async () => {
      let delay = this.intervalMs;
      try {
        const problems = await st.server.fetchProblems();
        if (this.servers.get(st.config.id) !== st) return; // replaced meanwhile
        st.problems = problems;
        st.failures = 0;
        st.status = {
          serverId: st.config.id,
          serverName: st.config.name,
          health: 'ok',
          lastSuccess: this.now(),
          lastAttempt: st.status.lastAttempt,
          problemCount: problems.length,
        };
        this.announce(st);
      } catch (err) {
        if (this.servers.get(st.config.id) !== st) return;
        const e = toVigilError(err, st.config.name);
        st.failures++;
        // Problems from a server we cannot reach are not trustworthy.
        st.problems = [];
        st.status = {
          ...st.status,
          health: 'error',
          error: e.message,
          errorCode: e.code,
          problemCount: 0,
        };
        delay = this.backoffDelay(st.failures, e.retryable);
      } finally {
        st.inFlight = undefined;
      }
      this.schedule(st, delay);
      this.publish();
    })();
    return st.inFlight;
  }

  private announce(st: ServerState): void {
    const hidden = (() => {
      try {
        const visible = new Set(applyFilters(st.problems, this.config.filters).map((p) => p.id));
        return (p: Problem) => !visible.has(p.id);
      } catch {
        return () => false;
      }
    })();
    const current = new Set(st.problems.map((p) => p.id));
    for (const id of st.announced) if (!current.has(id)) st.announced.delete(id);
    const fresh = st.problems.filter((p) => !st.announced.has(p.id) && !hidden(p));
    for (const p of st.problems) st.announced.add(p.id);
    // The first successful poll is the baseline, not news.
    if (st.firstPollDone && fresh.length > 0) this.emit('new-problems', fresh);
    st.firstPollDone = true;
  }

  private publish(): void {
    this.emit('snapshot', this.snapshot());
  }
}

function brokenServer(config: ServerConfig, err: unknown): MonitorServer {
  const fail = async (): Promise<never> => {
    throw toVigilError(err);
  };
  return {
    config,
    fetchProblems: fail,
    acknowledge: fail,
    scheduleDowntime: fail,
    recheck: fail,
    destroy: () => undefined,
  };
}
