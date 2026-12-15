/** Interface zoom limits and steps, shared by settings validation and the UI. */
export const UI_SCALE_MIN = 70;
export const UI_SCALE_MAX = 250;
export const UI_SCALE_STEPS = [70, 80, 90, 100, 110, 125, 150, 175, 200, 250];

/** Next zoom step up (+1) or down (-1) from the current scale. */
export function stepUiScale(current: number, dir: 1 | -1): number {
  if (dir > 0) return UI_SCALE_STEPS.find((s) => s > current) ?? UI_SCALE_MAX;
  return [...UI_SCALE_STEPS].reverse().find((s) => s < current) ?? UI_SCALE_MIN;
}
