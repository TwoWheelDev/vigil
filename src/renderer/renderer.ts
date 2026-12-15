import type { VigilApi } from '../shared/ipc';
import type { AppSettings, Problem, ProblemState, ServerStatus, Snapshot } from '../shared/types';
import { THEMES, resolveTheme, themeVars } from '../shared/palette.js';
import { $, call, h, toast } from './dom.js';
import { openSettings } from './settings.js';
import {
  type Selection,
  type ServerGroup,
  bulkSummary,
  clickSelect,
  pruneSelection,
  runBulk,
  SortKey,
  flagsOf,
  formatAgo,
  formatDurationShort,
  groupByServer,
  groupSummary,
  matchesSearch,
  sortBy,
  toLocalInput,
} from './view.js';

declare global {
  interface Window {
    vigil: VigilApi;
  }
}

const api = window.vigil;
let snapshot: Snapshot | undefined;
let sortKey: SortKey | undefined;
let sortAsc = true;
let search = '';
let selection: Selection = { ids: new Set() };
let settings: AppSettings | undefined;
let viewMode: 'server' | 'combined' = 'server';
let collapsed = new Set<string>();

const CHIP_ORDER: ProblemState[] = ['DOWN', 'UNREACHABLE', 'CRITICAL', 'UNKNOWN', 'WARNING'];

function render(): void {
  if (!snapshot) return;
  const counts = $('#counts');
  const chips = CHIP_ORDER.filter((s) => snapshot!.counts[s] > 0).map((s) =>
    h('span', { class: `chip s-${s}`, title: s }, `${snapshot!.counts[s]} ${s}`),
  );
  counts.replaceChildren(...(chips.length ? chips : [h('span', { class: 'chip all-ok' }, 'All OK')]));

  const grouped = viewMode === 'server' && snapshot.servers.length > 1;
  const servers = $('#servers');
  servers.hidden = grouped;
  servers.replaceChildren(
    ...(grouped
      ? []
      : snapshot.servers.map((s) =>
          h(
            'span',
            { class: `server ${s.health}`, title: serverTitle(s) },
            h('span', { class: 'dot' }),
            s.serverName,
            s.health === 'error' ? `: ${s.error ?? 'error'}` : s.health === 'disabled' ? ' (disabled)' : '',
          ),
        )),
  );
  $('#view-toggle').textContent = viewMode === 'server' ? 'View: by server' : 'View: combined';
  ($('#view-toggle') as HTMLButtonElement).hidden = snapshot.servers.length <= 1;

  const visible = snapshot.problems.filter((p) => matchesSearch(p, search));
  const now = Date.now();
  const table = $('#problems');
  for (const old of table.querySelectorAll('tbody')) old.remove();

  if (grouped) {
    for (const g of groupByServer(visible, snapshot.servers)) {
      if (search && g.problems.length === 0) continue;
      const id = g.server.serverId;
      const isCollapsed = collapsed.has(id);
      const tbody = h('tbody', { class: `group ${g.server.health}${isCollapsed ? ' collapsed' : ''}`, 'data-server': id });
      tbody.append(groupHeader(g, isCollapsed));
      if (!isCollapsed) {
        const rows = sortBy(g.problems, sortKey, sortAsc).map((p) => problemRow(p, now));
        tbody.append(
          ...(rows.length
            ? rows
            : [
                h(
                  'tr',
                  { class: 'group-empty' },
                  h(
                    'td',
                    { colspan: 8 },
                    g.server.health === 'error'
                      ? 'No data: the server could not be reached.'
                      : g.server.health === 'pending'
                        ? 'Loading…'
                        : g.server.health === 'disabled'
                          ? 'Disabled in settings.'
                          : 'All OK',
                  ),
                ),
              ]),
        );
      }
      table.append(tbody);
    }
  } else {
    const rows = sortBy(visible, sortKey, sortAsc);
    table.append(h('tbody', {}, ...rows.map((p) => problemRow(p, now))));
  }
  const rowCount = visible.length;
  const before = selection.ids.size;
  selection = pruneSelection(selection, visibleOrder());
  if (selection.ids.size !== before) {
    for (const r of document.querySelectorAll<HTMLElement>('#problems tr[data-id]')) {
      r.classList.toggle('selected', selection.ids.has(r.dataset.id!));
    }
  }
  const sc = $('#selection-count');
  sc.hidden = selection.ids.size < 2;
  sc.textContent = `${selection.ids.size} selected`;

  for (const th of document.querySelectorAll<HTMLElement>('th[data-sort]')) {
    th.classList.toggle('sorted', th.dataset.sort === sortKey);
    th.classList.toggle('asc', th.dataset.sort === sortKey && sortAsc);
  }

  const empty = $('#empty');
  if (snapshot.servers.length === 0) {
    empty.hidden = false;
    empty.replaceChildren('No servers configured yet. ', h('button', { onclick: () => void openSettings('servers') }, 'Add a server'));
  } else if (rowCount === 0 && !grouped) {
    empty.hidden = false;
    empty.replaceChildren(
      search
        ? 'No problems match your search.'
        : snapshot.servers.some((s) => s.health === 'error')
          ? 'No problems to show, but some servers could not be reached.'
          : snapshot.servers.every((s) => s.health === 'pending')
            ? 'Loading…'
            : 'Everything is OK.',
    );
  } else empty.hidden = true;
}

function serverTitle(s: ServerStatus): string {
  if (s.health === 'error') {
    return `${s.error ?? 'Error'}${s.nextPollInSeconds !== undefined ? `\nRetrying in ${s.nextPollInSeconds}s` : ''}`;
  }
  return s.lastSuccess ? `Last update ${formatAgo(s.lastSuccess, Date.now())}` : '';
}

function problemRow(p: Problem, now: number): HTMLTableRowElement {
  return h(
    'tr',
    {
      'data-id': p.id,
      class: [selection.ids.has(p.id) ? 'selected' : '', p.stateType === 'SOFT' ? 'soft' : ''].join(' ').trim() || undefined,
      tabindex: 0,
    },
    h('td', { title: `${p.host} on ${p.serverName}` }, p.hostDisplayName),
    h('td', { title: p.service ?? '' }, p.serviceDisplayName ?? ''),
    h('td', { class: `state s-${p.state}` }, p.state),
    h('td', {}, ...flagsOf(p).map((f) => h('span', { class: 'flag', title: f.title }, f.label))),
    h('td', { title: p.lastCheck ? new Date(p.lastCheck).toLocaleString() : '' }, formatAgo(p.lastCheck, now)),
    h('td', {}, formatDurationShort(p.durationSeconds)),
    h('td', {}, p.attempt),
    h('td', { class: 'output' }, p.output),
  );
}

function groupHeader(g: ServerGroup, isCollapsed: boolean): HTMLTableRowElement {
  const s = g.server;
  const summary = groupSummary(g);
  const status =
    s.health === 'error'
      ? s.error ?? 'Error'
      : s.health === 'disabled'
        ? 'disabled'
        : s.lastSuccess
          ? `updated ${formatAgo(s.lastSuccess, Date.now())}`
          : 'loading…';
  return h(
    'tr',
    { class: 'group-header' },
    h(
      'th',
      { colspan: 8 },
      h(
        'button',
        {
          class: 'group-toggle',
          'aria-expanded': String(!isCollapsed),
          title: isCollapsed ? 'Expand' : 'Collapse',
          onclick: () => toggleCollapsed(s.serverId),
        },
        h('span', { class: 'caret' }, isCollapsed ? '▸' : '▾'),
        h('span', { class: `dot ${s.health}` }),
        h('span', { class: 'group-name' }, s.serverName),
      ),
      ...(summary.length
        ? summary.map(([state, n]) => h('span', { class: `chip small s-${state}` }, `${n} ${state}`))
        : s.health === 'ok'
          ? [h('span', { class: 'chip small all-ok' }, 'OK')]
          : []),
      h('span', { class: `group-status ${s.health}`, title: serverTitle(s) }, status),
      h(
        'button',
        { class: 'group-refresh', title: `Refresh ${s.serverName}`, onclick: () => void call(api.refresh(s.serverId)) },
        '↻',
      ),
    ),
  );
}

function toggleCollapsed(serverId: string): void {
  if (collapsed.has(serverId)) collapsed.delete(serverId);
  else collapsed.add(serverId);
  savePrefs();
  render();
}

const PREFS_KEY = 'vigil.view';

function loadPrefs(): void {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as { mode?: string; collapsed?: string[] };
    viewMode = raw.mode === 'combined' ? 'combined' : 'server';
    collapsed = new Set(Array.isArray(raw.collapsed) ? raw.collapsed : []);
  } catch {
    // Bad stored prefs just mean defaults.
  }
}

function savePrefs(): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ mode: viewMode, collapsed: [...collapsed] }));
  } catch {
    // Storage full or unavailable: the view still works for this session.
  }
}

function problemById(id: string | undefined): Problem | undefined {
  return snapshot?.problems.find((p) => p.id === id);
}

function label(p: Problem): string {
  return p.service ? `${p.hostDisplayName} / ${p.serviceDisplayName ?? p.service}` : p.hostDisplayName;
}

// ---- Context menu ---------------------------------------------------------

/** Problems the menu acts on: the selection if the row is part of it, else just the row. */
function targetsFor(p: Problem): Problem[] {
  if (selection.ids.has(p.id) && selection.ids.size > 1) {
    return visibleOrder()
      .filter((id) => selection.ids.has(id))
      .map(problemById)
      .filter((x): x is Problem => !!x);
  }
  return [p];
}

async function openMenu(p: Problem, x: number, y: number): Promise<void> {
  const menu = $('#menu');
  const item = (text: string, fn: () => void) =>
    h('button', { role: 'menuitem', onclick: () => (closeMenu(), fn()) }, text);
  const targets = targetsFor(p);
  if (targets.length > 1) {
    const n = targets.length;
    menu.replaceChildren(
      h('div', { class: 'label' }, `${n} selected`),
      item(`Recheck ${n} items`, () => void recheck(targets)),
      item(`Acknowledge ${n} items…`, () => acknowledge(targets)),
      item(`Schedule downtime for ${n} items…`, () => downtime(targets)),
      h('hr'),
      item('Copy details', () =>
        void call(api.copyText(targets.map((t) => `${label(t)}\t${t.state}\t${t.output}`).join('\n')), 'Copied to clipboard'),
      ),
      item('Clear selection', () => {
        selection = { ids: new Set() };
        render();
      }),
    );
  } else {
    const actions = (await call(api.listActions(p.id))) ?? [];
    menu.replaceChildren(
      h('div', { class: 'label' }, label(p)),
      item('Recheck', () => void recheck([p])),
      item('Acknowledge…', () => acknowledge([p])),
      item('Schedule downtime…', () => downtime([p])),
      item('Open in web UI', () => void call(api.openWebUi(p.id))),
      ...(actions.length ? [h('hr'), ...actions.map((a) => item(a.name, () => void runAction(a.id, a.name, p)))] : []),
      h('hr'),
      item('Copy host name', () => void call(api.copyText(p.host))),
      item('Copy details', () => void call(api.copyText(`${label(p)}\t${p.state}\t${p.output}`), 'Copied to clipboard')),
    );
  }
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, window.innerWidth - r.width - 4)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - r.height - 4)}px`;
  (menu.querySelector('button') as HTMLButtonElement | null)?.focus();
}

/** Run one command over several problems and report the outcome in a single toast. */
async function bulk(
  verb: string,
  targets: Problem[],
  fn: (p: Problem) => Promise<{ ok: true } | { ok: false; error: { message: string } }>,
): Promise<void> {
  const r = await runBulk(targets, async (p) => {
    const res = await fn(p);
    return res.ok ? { ok: true as const } : { ok: false as const, error: res.error.message };
  });
  toast(bulkSummary(verb, r, label), r.failed.length ? 'error' : 'success');
}

function recheck(targets: Problem[]): Promise<void> {
  return bulk('Recheck requested for', targets, (p) => api.recheck(p.id));
}

function closeMenu(): void {
  $('#menu').hidden = true;
}

async function runAction(id: string, name: string, p: Problem): Promise<void> {
  const r = await call(api.runAction(id, p.id));
  if (!r) return;
  if (!r.ok) {
    showOutput(`${name} failed: ${r.error ?? 'error'}`, [r.stderr, r.stdout].filter(Boolean).join('\n') || '(no output)');
  } else if (r.stdout?.trim() || r.stderr?.trim()) {
    showOutput(name, [r.stdout, r.stderr].filter((s) => s?.trim()).join('\n'));
  } else toast(`${name} finished`, 'success');
}

function showOutput(title: string, text: string): void {
  const d = $('#output-dialog') as HTMLDialogElement;
  $('h2', d).textContent = title;
  $('pre', d).textContent = text;
  d.showModal();
}

// ---- Dialogs --------------------------------------------------------------

function dialogForm(id: string, targets: Problem[]): { d: HTMLDialogElement; f: HTMLFormElement } {
  const d = $(id) as HTMLDialogElement;
  const f = $('form', d) as HTMLFormElement;
  const names = targets.map(label);
  $('.target', d).textContent =
    names.length === 1 ? names[0]! : `${names.length} items: ${names.slice(0, 4).join(', ')}${names.length > 4 ? ', …' : ''}`;
  return { d, f };
}

function acknowledge(targets: Problem[]): void {
  const { d, f } = dialogForm('#ack-dialog', targets);
  const el = (n: string) => f.elements.namedItem(n) as HTMLInputElement;
  const defaults = settings?.acknowledge;
  el('comment').value = defaults?.comment ?? '';
  el('sticky').checked = defaults?.sticky ?? true;
  el('notify').checked = defaults?.notify ?? true;
  el('persistent').checked = defaults?.persistent ?? false;
  d.onclose = () => {
    if (d.returnValue !== 'ok') return;
    const req = {
      comment: el('comment').value,
      sticky: el('sticky').checked,
      notify: el('notify').checked,
      persistent: el('persistent').checked,
    };
    void bulk('Acknowledged', targets, (p) => api.acknowledge({ problemId: p.id, ...req }));
  };
  d.showModal();
  el('comment').select();
}

function downtime(targets: Problem[]): void {
  const { d, f } = dialogForm('#downtime-dialog', targets);
  const el = (n: string) => f.elements.namedItem(n) as HTMLInputElement;
  const defaults = settings?.downtime;
  const minutes = defaults?.durationMinutes ?? 120;
  const now = Date.now();
  el('start').value = toLocalInput(now);
  el('end').value = toLocalInput(now + minutes * 60_000);
  el('comment').value = defaults?.comment ?? '';
  el('fixed').checked = defaults?.fixed ?? true;
  el('duration').value = String(minutes);
  d.onclose = () => {
    if (d.returnValue !== 'ok') return;
    const start = new Date(el('start').value).getTime();
    const end = new Date(el('end').value).getTime();
    if (!(end > start)) return toast('The downtime must end after it starts', 'error');
    const req = {
      comment: el('comment').value,
      start,
      end,
      fixed: el('fixed').checked,
      durationSeconds: el('fixed').checked ? undefined : Number(el('duration').value) * 60,
    };
    void bulk('Downtime scheduled for', targets, (p) => api.downtime({ problemId: p.id, ...req }));
  };
  d.showModal();
}

/** Problem ids in on-screen order. */
function visibleOrder(): string[] {
  return [...document.querySelectorAll<HTMLElement>('#problems tr[data-id]')].map((r) => r.dataset.id!);
}

async function loadSettings(): Promise<void> {
  const cfg = await call(api.getConfig());
  if (cfg) settings = cfg.settings;
  applyTheme();
}

const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');

function applyTheme(): void {
  const setting = settings?.theme ?? 'system';
  const name = resolveTheme(setting, darkQuery.matches);
  const root = document.documentElement;
  for (const [k, v] of Object.entries(themeVars(THEMES[name]))) root.style.setProperty(k, v);
  root.style.colorScheme = name;
  root.dataset.theme = name;
  const btn = $('#theme-toggle');
  btn.textContent = setting === 'system' ? '◐' : setting === 'dark' ? '☾' : '☀';
  btn.title = `Theme: ${setting === 'system' ? `follow system (${name})` : setting}. Click to change.`;
}

/** Cycle System → Light → Dark and save. */
async function cycleTheme(): Promise<void> {
  const cfg = await call(api.getConfig());
  if (!cfg) return;
  const order = ['system', 'light', 'dark'] as const;
  const next = order[(order.indexOf(cfg.settings.theme) + 1) % order.length]!;
  const saved = await call(api.saveConfig({ ...cfg, settings: { ...cfg.settings, theme: next } }));
  if (saved) {
    settings = saved.settings;
    applyTheme();
  }
}

// ---- Wiring ---------------------------------------------------------------

function init(): void {
  loadPrefs();
  applyTheme();
  void loadSettings();
  darkQuery.addEventListener('change', applyTheme);
  $('#theme-toggle').addEventListener('click', () => void cycleTheme());
  window.addEventListener('vigil:settings-saved', () => void loadSettings());
  $('#view-toggle').addEventListener('click', () => {
    viewMode = viewMode === 'server' ? 'combined' : 'server';
    savePrefs();
    render();
  });
  api.onSnapshot((s) => {
    snapshot = s;
    render();
  });
  api.onWarning((m) => toast(m, 'error', 20000));
  void call(api.getSnapshot()).then((s) => {
    if (s) {
      snapshot = s;
      render();
    }
  });
  // Keep "x ago" columns fresh between polls.
  setInterval(render, 15000);

  $('#refresh').addEventListener('click', () => void call(api.refresh()));
  $('#settings').addEventListener('click', () => void openSettings());
  $('#search').addEventListener('input', (e) => {
    search = (e.target as HTMLInputElement).value;
    render();
  });
  for (const th of document.querySelectorAll<HTMLElement>('th[data-sort]')) {
    th.addEventListener('click', () => {
      const k = th.dataset.sort as SortKey;
      if (sortKey === k) {
        if (!sortAsc) sortKey = undefined; // third click: back to severity order
        sortAsc = !sortAsc;
      } else {
        sortKey = k;
        sortAsc = true;
      }
      render();
    });
  }

  const tbody = $('#problems');
  const rowProblem = (e: Event) => problemById((e.target as HTMLElement).closest('tr')?.dataset.id);
  tbody.addEventListener('mousedown', (e) => {
    // Stop Shift+click from selecting text across rows.
    if (e.shiftKey && rowProblem(e)) e.preventDefault();
  });
  tbody.addEventListener('click', (e) => {
    const p = rowProblem(e);
    if (!p) return;
    selection = clickSelect(selection, p.id, visibleOrder(), { toggle: e.ctrlKey || e.metaKey, range: e.shiftKey });
    render();
  });
  tbody.addEventListener('contextmenu', (e) => {
    const p = rowProblem(e);
    if (!p) return;
    e.preventDefault();
    if (!selection.ids.has(p.id)) selection = { ids: new Set([p.id]), anchor: p.id };
    render();
    void openMenu(p, e.clientX, e.clientY);
  });
  tbody.addEventListener('keydown', (e) => {
    const p = rowProblem(e);
    if (p && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10') || e.key === 'Enter')) {
      e.preventDefault();
      const r = (e.target as HTMLElement).getBoundingClientRect();
      void openMenu(p, r.left + 20, r.bottom);
    }
  });
  document.addEventListener('click', (e) => {
    if (!(e.target as HTMLElement).closest('#menu')) closeMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if ($('#menu').hidden && selection.ids.size) {
        selection = { ids: new Set() };
        render();
      }
      closeMenu();
    }
    const typing = (e.target as HTMLElement).closest('input, textarea, select, dialog');
    if ((e.ctrlKey || e.metaKey) && e.key === 'a' && !typing) {
      e.preventDefault();
      const ids = visibleOrder();
      selection = { ids: new Set(ids), anchor: ids[0] };
      render();
    }
    if (e.key === 'F5' || ((e.ctrlKey || e.metaKey) && e.key === 'r')) {
      e.preventDefault();
      void call(api.refresh());
    }
    if ((e.ctrlKey || e.metaKey) && e.key === 'f') {
      e.preventDefault();
      ($('#search') as HTMLInputElement).focus();
    }
  });
  window.addEventListener('blur', closeMenu);
}

init();
