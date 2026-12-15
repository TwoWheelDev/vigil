import { deflateSync } from 'node:zlib';
import type { Snapshot } from '../shared/types';

export type Rgb = [number, number, number];

export const STATE_COLORS = {
  ok: [46, 160, 67] as Rgb,
  warning: [219, 171, 9] as Rgb,
  critical: [218, 54, 51] as Rgb,
  unknown: [163, 113, 247] as Rgb,
  unreachable: [240, 136, 62] as Rgb,
  error: [110, 118, 129] as Rgb,
};

/** Colour for the tray icon: the most severe visible state wins. */
export function trayColor(s: Snapshot): Rgb {
  const c = s.counts;
  if (c.DOWN > 0 || c.CRITICAL > 0) return STATE_COLORS.critical;
  if (c.UNREACHABLE > 0) return STATE_COLORS.unreachable;
  if (c.UNKNOWN > 0) return STATE_COLORS.unknown;
  if (c.WARNING > 0) return STATE_COLORS.warning;
  if (s.servers.some((x) => x.health === 'error')) return STATE_COLORS.error;
  return STATE_COLORS.ok;
}

function summarise(c: Partial<Record<string, number>>): string[] {
  const parts: string[] = [];
  if (c.DOWN) parts.push(`${c.DOWN} down`);
  if (c.UNREACHABLE) parts.push(`${c.UNREACHABLE} unreachable`);
  if (c.CRITICAL) parts.push(`${c.CRITICAL} critical`);
  if (c.WARNING) parts.push(`${c.WARNING} warning`);
  if (c.UNKNOWN) parts.push(`${c.UNKNOWN} unknown`);
  return parts;
}

/**
 * Tray tooltip. With one server: "Vigil: 1 down, 2 warning". With several,
 * one line per server so each area can be told apart at a glance.
 */
export function trayTooltip(s: Snapshot): string {
  const servers = s.servers.filter((x) => x.health !== 'disabled');
  if (servers.length <= 1) {
    const parts = summarise(s.counts);
    const errors = s.servers.filter((x) => x.health === 'error').length;
    if (errors) parts.push(`${errors} server${errors > 1 ? 's' : ''} unreachable`);
    return `Vigil: ${parts.length ? parts.join(', ') : 'all OK'}`;
  }
  const lines = servers.map((srv) => {
    if (srv.health === 'error') return `${srv.serverName}: unreachable`;
    const counts: Record<string, number> = {};
    for (const p of s.problems) if (p.serverId === srv.serverId) counts[p.state] = (counts[p.state] ?? 0) + 1;
    const parts = summarise(counts);
    return `${srv.serverName}: ${parts.length ? parts.join(', ') : srv.health === 'pending' ? 'loading' : 'OK'}`;
  });
  return ['Vigil', ...lines].join('\n');
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** Render an anti-aliased filled circle as an RGBA PNG. */
export function circlePng(size: number, [r, g, b]: Rgb): Buffer {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const c = (size - 1) / 2;
  const radius = size / 2 - 1;
  for (let y = 0; y < size; y++) {
    const row = y * (size * 4 + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - c, y - c);
      const alpha = Math.max(0, Math.min(1, radius - d + 0.5));
      const i = row + 1 + x * 4;
      raw[i] = r;
      raw[i + 1] = g;
      raw[i + 2] = b;
      raw[i + 3] = Math.round(alpha * 255);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
