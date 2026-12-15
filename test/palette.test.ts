import { describe, expect, it } from 'vitest';
import { THEMES, contrast, luminance, resolveTheme, themeVars } from '../src/shared/palette';
import { UI_SCALE_MAX, UI_SCALE_MIN, stepUiScale } from '../src/shared/ui';
import { parseConfig } from '../src/core/config';

describe('contrast helpers', () => {
  it('matches known WCAG values', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrast('#ffffff', '#ffffff')).toBeCloseTo(1, 5);
    expect(luminance('#ffffff')).toBeCloseTo(1, 5);
  });
});

for (const [name, theme] of Object.entries(THEMES)) {
  describe(`${name} theme`, () => {
    it.each(Object.entries(theme.states))('%s label meets WCAG AA (4.5:1)', (_state, sw) => {
      expect(contrast(sw.fg, sw.bg)).toBeGreaterThanOrEqual(4.5);
    });

    it('body and muted text are readable', () => {
      expect(contrast(theme.text, theme.page)).toBeGreaterThanOrEqual(7);
      expect(contrast(theme.muted, theme.page)).toBeGreaterThanOrEqual(4.5);
    });

    it('DOWN is clearly different from CRITICAL', () => {
      expect(theme.states.DOWN.bg).not.toBe(theme.states.CRITICAL.bg);
      expect(contrast(theme.states.DOWN.bg, theme.states.CRITICAL.bg)).toBeGreaterThanOrEqual(2);
    });

    it('problem states stand out from the page', () => {
      for (const s of ['DOWN', 'UNREACHABLE', 'CRITICAL', 'UNKNOWN', 'WARNING'] as const) {
        expect(contrast(theme.states[s].bg, theme.page), s).toBeGreaterThanOrEqual(1.8);
      }
    });

    it('exposes every state as CSS variables', () => {
      const v = themeVars(theme);
      expect(v['--s-DOWN-bg']).toBe(theme.states.DOWN.bg);
      expect(v['--s-WARNING-fg']).toBe(theme.states.WARNING.fg);
      expect(v['--bg']).toBe(theme.page);
    });
  });
}

describe('resolveTheme', () => {
  it('follows the system unless forced', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme(undefined, true)).toBe('dark');
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
  });
});

describe('interface size', () => {
  it('steps through the zoom levels and stops at the limits', () => {
    expect(stepUiScale(100, 1)).toBe(110);
    expect(stepUiScale(110, 1)).toBe(125);
    expect(stepUiScale(100, -1)).toBe(90);
    expect(stepUiScale(UI_SCALE_MAX, 1)).toBe(UI_SCALE_MAX);
    expect(stepUiScale(UI_SCALE_MIN, -1)).toBe(UI_SCALE_MIN);
    expect(stepUiScale(117, 1)).toBe(125);
    expect(stepUiScale(117, -1)).toBe(110);
  });

  it('defaults to 100% and the system theme, and validates both', () => {
    const cfg = parseConfig({});
    expect(cfg.settings.uiScale).toBe(100);
    expect(cfg.settings.theme).toBe('system');
    expect(() => parseConfig({ settings: { uiScale: 500 } })).toThrow(/uiScale/);
    expect(() => parseConfig({ settings: { theme: 'blue' } })).toThrow(/theme/);
  });
});
