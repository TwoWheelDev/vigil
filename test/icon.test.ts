import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { STATE_COLORS, circlePng, trayColor, trayTooltip } from '../src/core/icon';
import type { ProblemState, ServerStatus, Snapshot } from '../src/shared/types';
import { problem } from './helpers/factories';

const snap = (counts: Partial<Record<ProblemState, number>>, servers: Partial<ServerStatus>[] = []): Snapshot => ({
  takenAt: 0,
  problems: [],
  counts: { UP: 0, DOWN: 0, UNREACHABLE: 0, PENDING: 0, OK: 0, WARNING: 0, CRITICAL: 0, UNKNOWN: 0, ...counts },
  servers: servers.map((s) => ({ serverId: 'x', serverName: 'x', health: 'ok', problemCount: 0, ...s })),
});

describe('trayColor', () => {
  it('picks the most severe state', () => {
    expect(trayColor(snap({}))).toEqual(STATE_COLORS.ok);
    expect(trayColor(snap({ WARNING: 1 }))).toEqual(STATE_COLORS.warning);
    expect(trayColor(snap({ WARNING: 1, UNKNOWN: 1 }))).toEqual(STATE_COLORS.unknown);
    expect(trayColor(snap({ WARNING: 1, CRITICAL: 1 }))).toEqual(STATE_COLORS.critical);
    expect(trayColor(snap({ DOWN: 1 }))).toEqual(STATE_COLORS.critical);
    expect(trayColor(snap({}, [{ health: 'error' }]))).toEqual(STATE_COLORS.error);
  });
});

describe('trayTooltip', () => {
  it('summarises counts and errors for a single server', () => {
    expect(trayTooltip(snap({}))).toBe('Vigil: all OK');
    expect(trayTooltip(snap({ DOWN: 1, WARNING: 2 }, [{ health: 'error' }]))).toBe(
      'Vigil: 1 down, 2 warning, 1 server unreachable',
    );
  });

  it('gives one line per server when there are several', () => {
    const s = snap({}, [
      { serverId: 'a', serverName: 'Prod' },
      { serverId: 'b', serverName: 'DMZ', health: 'error' },
      { serverId: 'c', serverName: 'Lab' },
      { serverId: 'd', serverName: 'Old', health: 'disabled' },
    ]);
    s.problems = [
      problem({ serverId: 'a', state: 'CRITICAL' }),
      problem({ serverId: 'a', host: 'x', state: 'CRITICAL' }),
      problem({ serverId: 'a', host: 'y', state: 'WARNING' }),
    ];
    expect(trayTooltip(s)).toBe('Vigil\nProd: 2 critical, 1 warning\nDMZ: unreachable\nLab: OK');
  });
});

describe('circlePng', () => {
  it('produces a valid RGBA PNG of the requested size', () => {
    const png = circlePng(16, [255, 0, 0]);
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect(png.readUInt32BE(16)).toBe(16);
    expect(png.readUInt32BE(20)).toBe(16);
    // Decode IDAT and check the centre is opaque red and the corner transparent.
    const idatLen = png.readUInt32BE(33);
    const raw = inflateSync(png.subarray(41, 41 + idatLen));
    const px = (x: number, y: number) => raw.subarray(y * 65 + 1 + x * 4, y * 65 + 5 + x * 4);
    expect([...px(8, 8)]).toEqual([255, 0, 0, 255]);
    expect(px(0, 0)[3]).toBe(0);
  });
});
