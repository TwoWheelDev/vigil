/**
 * Status colours for each theme. Kept in code (not only CSS) so tests can
 * check contrast: every label must meet WCAG AA (4.5:1) against its
 * background, DOWN must be clearly different from CRITICAL, and every
 * status must stand out from the page background.
 */
import type { ProblemState } from './types';

export type ThemeName = 'light' | 'dark';
export type ThemeSetting = 'system' | ThemeName;

export interface Swatch {
  bg: string;
  fg: string;
}

export interface Theme {
  page: string;
  panel: string;
  border: string;
  text: string;
  muted: string;
  accent: string;
  states: Record<ProblemState, Swatch>;
}

export const THEMES: Record<ThemeName, Theme> = {
  light: {
    page: '#ffffff',
    panel: '#f6f8fa',
    border: '#d0d7de',
    text: '#1f2328',
    muted: '#57606a',
    accent: '#0969da',
    states: {
      // DOWN is a deep wine, clearly darker than CRITICAL's bright red.
      DOWN: { bg: '#6d0f2c', fg: '#ffffff' },
      UNREACHABLE: { bg: '#b04a00', fg: '#ffffff' },
      CRITICAL: { bg: '#d1242f', fg: '#ffffff' },
      UNKNOWN: { bg: '#7c4dd6', fg: '#ffffff' },
      WARNING: { bg: '#e8b70f', fg: '#1f2328' },
      PENDING: { bg: '#6e7781', fg: '#ffffff' },
      OK: { bg: '#1a7f37', fg: '#ffffff' },
      UP: { bg: '#1a7f37', fg: '#ffffff' },
    },
  },
  dark: {
    page: '#0f1419',
    panel: '#161b22',
    border: '#30363d',
    text: '#e6edf3',
    muted: '#8b949e',
    accent: '#388bfd',
    states: {
      // On a dark page DOWN uses a light rose with dark text, so it stays
      // visible and is the opposite lightness of CRITICAL's red.
      DOWN: { bg: '#ffb3c4', fg: '#4a0418' },
      UNREACHABLE: { bg: '#f0883e', fg: '#1b0d00' },
      CRITICAL: { bg: '#c9252d', fg: '#ffffff' },
      UNKNOWN: { bg: '#a371f7', fg: '#14072b' },
      WARNING: { bg: '#e3b341', fg: '#1b1300' },
      PENDING: { bg: '#8b949e', fg: '#0f1419' },
      OK: { bg: '#2ea043', fg: '#04130a' },
      UP: { bg: '#2ea043', fg: '#04130a' },
    },
  },
};

function channel(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function luminance(hex: string): number {
  const n = parseInt(hex.replace('#', ''), 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}

/** WCAG contrast ratio between two colours, 1 to 21. */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

/** CSS custom properties for a theme, e.g. { '--bg': '#fff', '--s-DOWN-bg': … }. */
export function themeVars(t: Theme): Record<string, string> {
  const vars: Record<string, string> = {
    '--bg': t.page,
    '--panel': t.panel,
    '--border': t.border,
    '--text': t.text,
    '--muted': t.muted,
    '--accent': t.accent,
    '--critical': t.states.CRITICAL.bg,
    '--ok': t.states.OK.bg,
    '--pending': t.states.PENDING.bg,
  };
  for (const [state, sw] of Object.entries(t.states)) {
    vars[`--s-${state}-bg`] = sw.bg;
    vars[`--s-${state}-fg`] = sw.fg;
  }
  return vars;
}

/** The theme to use for a setting, given whether the OS prefers dark. */
export function resolveTheme(setting: ThemeSetting | undefined, systemDark: boolean): ThemeName {
  if (setting === 'light' || setting === 'dark') return setting;
  return systemDark ? 'dark' : 'light';
}
