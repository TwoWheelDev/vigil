/** Pure view helpers (no DOM), unit-tested. */
import type { Problem, ProblemState, ServerStatus } from '../shared/types';

export type SortKey = 'host' | 'service' | 'state' | 'flags' | 'lastCheck' | 'duration' | 'attempt' | 'output';

const SEVERITY: Record<string, number> = { DOWN: 0, UNREACHABLE: 1, CRITICAL: 2, UNKNOWN: 3, WARNING: 4, PENDING: 5 };

export function formatDurationShort(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h ${m}m`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s % 60}s`;
  return `${s % 60}s`;
}

export function formatAgo(ts: number | undefined, now: number): string {
  if (!ts) return '—';
  const diff = Math.round((now - ts) / 1000);
  if (diff < 0) return 'just now';
  return `${formatDurationShort(diff)} ago`;
}

export function flagsOf(p: Problem): Array<{ label: string; title: string }> {
  const f: Array<{ label: string; title: string }> = [];
  if (p.acknowledged) f.push({ label: 'ACK', title: 'Acknowledged' });
  if (p.inDowntime) f.push({ label: 'DT', title: 'In scheduled downtime' });
  if (p.flapping) f.push({ label: 'FLAP', title: 'Flapping' });
  if (!p.activeChecksEnabled) f.push({ label: 'PASV', title: 'Active checks disabled (passive only)' });
  if (!p.notificationsEnabled) f.push({ label: 'MUTE', title: 'Notifications disabled' });
  if (p.stateType === 'SOFT') f.push({ label: 'SOFT', title: 'Soft state' });
  return f;
}

export function matchesSearch(p: Problem, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return q
    .split(/\s+/)
    .every((term) =>
      [p.host, p.hostDisplayName, p.service ?? '', p.serviceDisplayName ?? '', p.output, p.state, p.serverName].some((v) =>
        v.toLowerCase().includes(term),
      ),
    );
}

function key(p: Problem, k: SortKey): string | number {
  switch (k) {
    case 'host':
      return p.hostDisplayName.toLowerCase();
    case 'service':
      return (p.serviceDisplayName ?? '').toLowerCase();
    case 'state':
      return SEVERITY[p.state] ?? 9;
    case 'flags':
      return flagsOf(p).length;
    case 'lastCheck':
      return p.lastCheck ?? 0;
    case 'duration':
      return p.durationSeconds;
    case 'attempt':
      return p.attempt;
    case 'output':
      return p.output.toLowerCase();
  }
}

/** Stable sort by a column; ties keep the server's severity order. */
export function sortBy(problems: Problem[], k: SortKey | undefined, asc: boolean): Problem[] {
  if (!k) return problems;
  const dir = asc ? 1 : -1;
  return problems
    .map((p, i) => ({ p, i }))
    .sort((a, b) => {
      const x = key(a.p, k);
      const y = key(b.p, k);
      const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
      return c * dir || a.i - b.i;
    })
    .map((e) => e.p);
}

/** Value for an <input type="datetime-local"> in local time. */
export function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Split a command-line-like string into arguments, honouring quotes. */
export function splitArgs(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | undefined;
  let has = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quote) {
      if (c === quote) quote = undefined;
      else if (c === '\\' && quote === '"' && i + 1 < s.length) cur += s[++i];
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (/\s/.test(c)) {
      if (has || cur) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += c;
      has = true;
    }
  }
  if (has || cur) out.push(cur);
  return out;
}

/** Inverse of splitArgs, quoting only where needed. */
export function joinArgs(args: string[]): string {
  return args.map((a) => (a === '' || /[\s"']/.test(a) ? `"${a.replace(/(["\\])/g, '\\$1')}"` : a)).join(' ');
}

export interface ServerGroup {
  server: ServerStatus;
  problems: Problem[];
  /** Problems per state within this server. */
  counts: Partial<Record<ProblemState, number>>;
}

/**
 * Split problems into one group per server, in the configured server order.
 * Every server gets a group, even with no problems, so its health is visible.
 */
export function groupByServer(problems: Problem[], servers: ServerStatus[]): ServerGroup[] {
  const groups = new Map<string, ServerGroup>(servers.map((s) => [s.serverId, { server: s, problems: [], counts: {} }]));
  for (const p of problems) {
    const g = groups.get(p.serverId);
    if (!g) continue;
    g.problems.push(p);
    g.counts[p.state] = (g.counts[p.state] ?? 0) + 1;
  }
  return [...groups.values()];
}

const SUMMARY_ORDER: ProblemState[] = ['DOWN', 'UNREACHABLE', 'CRITICAL', 'UNKNOWN', 'WARNING', 'PENDING'];

/** States present in a group, most severe first, e.g. [["CRITICAL", 2], ["WARNING", 1]]. */
export function groupSummary(g: ServerGroup): Array<[ProblemState, number]> {
  return SUMMARY_ORDER.filter((s) => (g.counts[s] ?? 0) > 0).map((s) => [s, g.counts[s]!]);
}
