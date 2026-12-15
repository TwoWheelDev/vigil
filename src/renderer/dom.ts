import type { IpcResult } from '../shared/ipc';

type Attrs = Record<string, string | number | boolean | undefined | ((e: Event) => void)>;
const PROPS = new Set(['value', 'checked', 'disabled', 'hidden', 'selected', 'required']);
type Child = Node | string | number | false | null | undefined;

/** Tiny element factory. Text is always set via text nodes, never innerHTML. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (typeof v === 'function') el.addEventListener(k.replace(/^on/, '').toLowerCase(), v);
    else if (k === 'class') el.className = String(v);
    else if (PROPS.has(k)) (el as unknown as Record<string, unknown>)[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) {
    if (c === undefined || c === null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function $(sel: string, root: ParentNode = document): HTMLElement {
  const el = root.querySelector<HTMLElement>(sel);
  if (!el) throw new Error(`Missing element ${sel}`);
  return el;
}

export function toast(message: string, kind: 'info' | 'error' | 'success' = 'info', ms = 6000): void {
  const el = h('div', { class: `toast ${kind}`, role: kind === 'error' ? 'alert' : 'status' }, message);
  $('#toasts').append(el);
  setTimeout(() => el.remove(), kind === 'error' ? ms * 2 : ms);
}

/** Unwrap an IPC result, showing a toast on failure. */
export async function call<T>(p: Promise<IpcResult<T>>, okMessage?: string): Promise<T | undefined> {
  try {
    const r = await p;
    if (!r.ok) {
      toast(r.error.message, 'error');
      return undefined;
    }
    if (okMessage) toast(okMessage, 'success');
    return r.value;
  } catch (err) {
    toast(`Unexpected error: ${(err as Error).message}`, 'error');
    return undefined;
  }
}
