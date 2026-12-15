import type { VigilApi } from '../shared/ipc';
import type { Problem, ProblemState, ServerStatus, Snapshot } from '../shared/types';
import { $, call, h, toast } from './dom.js';
import { openSettings } from './settings.js';
import {
  type ServerGroup,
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
let selectedId: string | undefined;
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
      class: [p.id === selectedId ? 'selected' : '', p.stateType === 'SOFT' ? 'soft' : ''].join(' ').trim() || undefined,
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

async function openMenu(p: Problem, x: number, y: number): Promise<void> {
  const menu = $('#menu');
  const item = (text: string, fn: () => void) =>
    h('button', { role: 'menuitem', onclick: () => (closeMenu(), fn()) }, text);
  const actions = (await call(api.listActions(p.id))) ?? [];
  menu.replaceChildren(
    h('div', { class: 'label' }, label(p)),
    item('Recheck', () => void call(api.recheck(p.id), `Recheck requested for ${label(p)}`)),
    item('Acknowledge…', () => acknowledge(p)),
    item('Schedule downtime…', () => downtime(p)),
    item('Open in web UI', () => void call(api.openWebUi(p.id))),
    ...(actions.length ? [h('hr'), ...actions.map((a) => item(a.name, () => void runAction(a.id, a.name, p)))] : []),
    h('hr'),
    item('Copy host name', () => void call(api.copyText(p.host))),
    item('Copy details', () =>
      void call(api.copyText(`${label(p)}\t${p.state}\t${p.output}`), 'Copied to clipboard'),
    ),
  );
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, window.innerWidth - r.width - 4)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - r.height - 4)}px`;
  (menu.querySelector('button') as HTMLButtonElement | null)?.focus();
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

function dialogForm(id: string, p: Problem): { d: HTMLDialogElement; f: HTMLFormElement } {
  const d = $(id) as HTMLDialogElement;
  const f = $('form', d) as HTMLFormElement;
  $('.target', d).textContent = label(p);
  return { d, f };
}

function acknowledge(p: Problem): void {
  const { d, f } = dialogForm('#ack-dialog', p);
  (f.elements.namedItem('comment') as HTMLTextAreaElement).value = '';
  d.onclose = () => {
    if (d.returnValue !== 'ok') return;
    const el = (n: string) => f.elements.namedItem(n) as HTMLInputElement;
    void call(
      api.acknowledge({
        problemId: p.id,
        comment: el('comment').value,
        sticky: el('sticky').checked,
        notify: el('notify').checked,
        persistent: el('persistent').checked,
      }),
      `Acknowledged ${label(p)}`,
    );
  };
  d.showModal();
}

function downtime(p: Problem): void {
  const { d, f } = dialogForm('#downtime-dialog', p);
  const el = (n: string) => f.elements.namedItem(n) as HTMLInputElement;
  const now = Date.now();
  el('start').value = toLocalInput(now);
  el('end').value = toLocalInput(now + 2 * 3600_000);
  el('comment').value = '';
  d.onclose = () => {
    if (d.returnValue !== 'ok') return;
    const start = new Date(el('start').value).getTime();
    const end = new Date(el('end').value).getTime();
    if (!(end > start)) return toast('The downtime must end after it starts', 'error');
    void call(
      api.downtime({
        problemId: p.id,
        comment: el('comment').value,
        start,
        end,
        fixed: el('fixed').checked,
        durationSeconds: el('fixed').checked ? undefined : Number(el('duration').value) * 60,
      }),
      `Downtime scheduled for ${label(p)}`,
    );
  };
  d.showModal();
}

// ---- Wiring ---------------------------------------------------------------

function init(): void {
  loadPrefs();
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
  tbody.addEventListener('click', (e) => {
    selectedId = rowProblem(e)?.id;
    render();
  });
  tbody.addEventListener('contextmenu', (e) => {
    const p = rowProblem(e);
    if (!p) return;
    e.preventDefault();
    selectedId = p.id;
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
    if (e.key === 'Escape') closeMenu();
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
