import type { AppConfig, CustomAction, FilterConfig, RegexFilter, ServerConfig } from '../shared/types';
import { $, call, h, toast } from './dom.js';
import { UI_SCALE_STEPS } from '../shared/ui.js';
import { joinArgs, splitArgs } from './view.js';

type Tab = 'general' | 'servers' | 'filters' | 'actions';
const api = () => window.vigil;

let draft: AppConfig;

/* ---------- small form helpers bound to an object ---------- */

function text<T>(obj: T, key: keyof T & string, labelText: string, opts: { type?: string; placeholder?: string; full?: boolean } = {}) {
  return h(
    'label',
    { class: opts.full ? 'full' : undefined },
    labelText,
    h('input', {
      type: opts.type ?? 'text',
      value: String((obj[key] as unknown) ?? ''),
      placeholder: opts.placeholder,
      oninput: (e) => {
        const v = (e.target as HTMLInputElement).value;
        (obj as Record<string, unknown>)[key] = opts.type === 'number' ? Number(v) : v;
      },
    }),
  );
}

function check<T>(obj: T, key: keyof T & string, labelText: string, onchange?: () => void) {
  return h(
    'label',
    { class: 'check' },
    h('input', {
      type: 'checkbox',
      checked: Boolean(obj[key]),
      onchange: (e) => {
        (obj as Record<string, unknown>)[key] = (e.target as HTMLInputElement).checked;
        onchange?.();
      },
    }),
    labelText,
  );
}

function select<T>(obj: T, key: keyof T & string, labelText: string, options: Array<[string, string]>, onchange?: () => void) {
  return h(
    'label',
    {},
    labelText,
    h(
      'select',
      {
        onchange: (e) => {
          (obj as Record<string, unknown>)[key] = (e.target as HTMLSelectElement).value;
          onchange?.();
        },
      },
      ...options.map(([v, l]) => h('option', { value: v, selected: obj[key] === v }, l)),
    ),
  );
}

/* ---------- General ---------- */

function renderGeneral(panel: HTMLElement): void {
  const s = draft.settings;
  panel.replaceChildren(
    h(
      'div',
      { class: 'grid' },
      text(s, 'pollIntervalSeconds', 'Refresh interval (seconds)', { type: 'number' }),
      h('span'),
      check(s, 'notifyOnNewProblems', 'Desktop notification for new problems'),
      check(s, 'playSound', 'Play notification sound'),
      check(s, 'startMinimized', 'Start minimized to the tray'),
      select(s, 'theme', 'Theme', [
        ['system', 'Follow system'],
        ['light', 'Light'],
        ['dark', 'Dark'],
      ]),
      h('label', {}, 'Interface size',
        h('select', {
          onchange: (e) => (s.uiScale = Number((e.target as HTMLSelectElement).value)),
        }, ...UI_SCALE_STEPS.map((v) => h('option', { value: String(v), selected: s.uiScale === v }, `${v}%${v === 100 ? ' (default)' : ''}`))),
      ),
      h('p', { class: 'hint full' }, 'Tip: Ctrl/Cmd + and Ctrl/Cmd − change the size at any time; Ctrl/Cmd 0 resets it.'),
    ),
    h('fieldset', {}, h('legend', {}, 'Acknowledge defaults'),
      h('label', {}, 'Default comment', h('textarea', {
        rows: 2,
        value: s.acknowledge.comment,
        placeholder: 'e.g. Investigating – see ops channel',
        oninput: (e) => (s.acknowledge.comment = (e.target as HTMLTextAreaElement).value),
      })),
      h('div', { class: 'grid' },
        check(s.acknowledge, 'sticky', 'Sticky'),
        check(s.acknowledge, 'notify', 'Send notification'),
        check(s.acknowledge, 'persistent', 'Persistent comment'),
      ),
    ),
    h('fieldset', {}, h('legend', {}, 'Downtime defaults'),
      h('label', {}, 'Default comment', h('textarea', {
        rows: 2,
        value: s.downtime.comment,
        oninput: (e) => (s.downtime.comment = (e.target as HTMLTextAreaElement).value),
      })),
      h('div', { class: 'grid' },
        text(s.downtime, 'durationMinutes', 'Default length (minutes)', { type: 'number' }),
        check(s.downtime, 'fixed', 'Fixed'),
      ),
    ),
  );
}

/* ---------- Servers ---------- */

const TYPE_LABELS: Record<ServerConfig['type'], string> = {
  icinga1: 'Icinga 1',
  icinga2: 'Icinga 2 API',
  icingaweb2: 'IcingaWeb2',
};

async function blankServer(): Promise<ServerConfig> {
  return {
    id: await api().newId(),
    name: '',
    type: 'icinga2',
    enabled: true,
    url: '',
    username: '',
    password: '',
    insecureTls: false,
    timeoutMs: 15000,
    proxy: { enabled: false, host: '', port: 1080, remoteDns: true },
  };
}

function renderServers(panel: HTMLElement, editing?: ServerConfig): void {
  const rows = draft.servers.map((s) =>
    h(
      'div',
      { class: 'list-row' },
      h('input', {
        type: 'checkbox',
        title: 'Enabled',
        checked: s.enabled,
        onchange: (e) => (s.enabled = (e.target as HTMLInputElement).checked),
      }),
      h('span', { class: 'name' }, s.name || '(unnamed)', ' ', h('span', { class: 'meta' }, `${TYPE_LABELS[s.type]} · ${s.url}${s.proxy.enabled ? ' · via SOCKS5' : ''}`)),
      h('button', { type: 'button', onclick: () => renderServers(panel, s) }, 'Edit'),
      h(
        'button',
        {
          type: 'button',
          class: 'danger',
          onclick: () => {
            draft.servers = draft.servers.filter((x) => x !== s);
            for (const a of draft.actions) a.serverIds = a.serverIds.filter((id) => id !== s.id);
            renderServers(panel);
          },
        },
        'Remove',
      ),
    ),
  );
  panel.replaceChildren(
    ...rows,
    editing ? serverEditor(panel, editing) : h('p', {}, h('button', {
      type: 'button',
      onclick: async () => {
        const s = await blankServer();
        renderServers(panel, s);
      },
    }, 'Add server')),
  );
}

function serverEditor(panel: HTMLElement, original: ServerConfig): HTMLElement {
  const s: ServerConfig = structuredClone(original);
  const isNew = !draft.servers.includes(original);
  const result = h('p', { class: 'hint' });
  const urlHint = () =>
    s.type === 'icinga1'
      ? 'Classic UI CGI URL, e.g. https://mon.example.com/icinga/cgi-bin'
      : s.type === 'icingaweb2'
        ? 'IcingaWeb2 URL, e.g. https://mon.example.com/icingaweb2. Log in with an IcingaWeb2 user.'
        : 'REST API URL, e.g. https://mon.example.com:5665. Log in with an Icinga 2 ApiUser.';
  const hint = h('p', { class: 'hint full' }, urlHint());
  const i1 = h('div', { class: 'full', hidden: s.type !== 'icinga1' },
    select(s, 'dateFormat' as keyof ServerConfig & string, 'Icinga 1 date_format (used only if it cannot be detected)', [
      ['us', 'us (MM-DD-YYYY)'],
      ['euro', 'euro (DD-MM-YYYY)'],
      ['iso8601', 'iso8601 (YYYY-MM-DD)'],
      ['strict-iso8601', 'strict-iso8601'],
    ]),
  );
  const web = h('div', { class: 'full', hidden: s.type !== 'icingaweb2' },
    select(s, 'icingaWebBackend' as keyof ServerConfig & string, 'IcingaWeb2 module', [
      ['icingadb', 'Icinga DB Web (current)'],
      ['monitoring', 'Monitoring module (legacy IDO)'],
    ]),
  );
  const proxyFields = h(
    'div',
    { class: 'grid full', hidden: !s.proxy.enabled },
    text(s.proxy, 'host', 'Proxy host', { placeholder: '127.0.0.1' }),
    text(s.proxy, 'port', 'Proxy port', { type: 'number' }),
    text(s.proxy, 'username', 'Proxy user name (optional)'),
    text(s.proxy, 'password', 'Proxy password', { type: 'password' }),
    check(s.proxy, 'remoteDns', 'Resolve host names on the proxy (socks5h)'),
  );
  if (s.type === 'icinga1' && !s.dateFormat) s.dateFormat = 'us';
  if (s.type === 'icingaweb2' && !s.icingaWebBackend) s.icingaWebBackend = 'icingadb';

  return h(
    'div',
    { class: 'editor' },
    h('h3', {}, isNew ? 'New server' : `Edit ${original.name}`),
    h(
      'div',
      { class: 'grid' },
      text(s, 'name', 'Name', { placeholder: 'Production' }),
      select(s, 'type', 'Type', [
        ['icinga2', 'Icinga 2 (REST API, port 5665)'],
        ['icingaweb2', 'Icinga 2 via IcingaWeb2'],
        ['icinga1', 'Icinga 1 (classic CGI)'],
      ], () => {
        hint.textContent = urlHint();
        i1.hidden = s.type !== 'icinga1';
        web.hidden = s.type !== 'icingaweb2';
        if (s.type === 'icinga1' && !s.dateFormat) s.dateFormat = 'us';
        if (s.type === 'icingaweb2' && !s.icingaWebBackend) s.icingaWebBackend = 'icingadb';
      }),
      text(s, 'url', 'URL', { full: true, placeholder: 'https://…' }),
      hint,
      text(s, 'username', 'User name'),
      text(s, 'password', 'Password', { type: 'password' }),
      h('label', {}, 'Timeout (seconds)', h('input', {
        type: 'number',
        min: 1,
        value: String(s.timeoutMs / 1000),
        oninput: (e) => (s.timeoutMs = Math.round(Number((e.target as HTMLInputElement).value) * 1000)),
      })),
      text(s, 'webUiUrl', 'Web UI URL template (optional)', { placeholder: 'https://mon/icingaweb2/icingadb/host?name=$HOST$' }),
      check(s, 'insecureTls', 'Ignore TLS certificate errors'),
      i1,
      web,
      h('label', { class: 'full' }, 'Extra trusted CA certificate (PEM, optional)', h('textarea', {
        rows: 2,
        value: s.caCert ?? '',
        oninput: (e) => (s.caCert = (e.target as HTMLTextAreaElement).value || undefined),
      })),
      h('fieldset', { class: 'full' }, h('legend', {}, 'SOCKS5 proxy'),
        check(s.proxy, 'enabled', 'Connect through a SOCKS5 proxy', () => (proxyFields.hidden = !s.proxy.enabled)),
        proxyFields,
      ),
    ),
    result,
    h(
      'div',
      { class: 'buttons' },
      h('button', {
        type: 'button',
        onclick: async () => {
          result.textContent = 'Testing…';
          const r = await window.vigil.testServer(s);
          result.textContent = r.ok
            ? `Connected in ${r.value.durationMs} ms, ${r.value.problemCount} problem(s) reported.`
            : `Failed: ${r.error.message}`;
          result.style.color = r.ok ? 'var(--ok)' : 'var(--critical)';
        },
      }, 'Test connection'),
      h('button', { type: 'button', onclick: () => renderServers(panel) }, 'Cancel'),
      h('button', {
        type: 'button',
        class: 'primary',
        onclick: () => {
          if (!s.name.trim() || !s.url.trim()) {
            result.textContent = 'Name and URL are required.';
            result.style.color = 'var(--critical)';
            return;
          }
          if (s.type !== 'icinga1') delete s.dateFormat;
          if (s.type !== 'icingaweb2') delete s.icingaWebBackend;
          if (!s.webUiUrl) delete s.webUiUrl;
          if (isNew) draft.servers.push(s);
          else draft.servers[draft.servers.indexOf(original)] = s;
          renderServers(panel);
        },
      }, 'Apply'),
    ),
  );
}

/* ---------- Filters ---------- */

const FILTER_GROUPS: Array<[string, Array<[keyof FilterConfig, string]>]> = [
  ['Hosts', [
    ['hideDownHosts', 'Hide down hosts'],
    ['hideUnreachableHosts', 'Hide unreachable hosts'],
    ['hidePendingHosts', 'Hide pending hosts'],
    ['hideFlappingHosts', 'Hide flapping hosts'],
    ['hideSoftStateHosts', 'Hide hosts in soft state'],
  ]],
  ['Services', [
    ['hideCriticalServices', 'Hide critical services'],
    ['hideWarningServices', 'Hide warning services'],
    ['hideUnknownServices', 'Hide unknown services'],
    ['hidePendingServices', 'Hide pending services'],
    ['hideFlappingServices', 'Hide flapping services'],
    ['hideSoftStateServices', 'Hide services in soft state'],
  ]],
  ['Hosts and services', [
    ['hideAcknowledged', 'Hide acknowledged'],
    ['hideDowntime', 'Hide in scheduled downtime'],
    ['hideNotificationsDisabled', 'Hide with notifications disabled'],
    ['hideChecksDisabled', 'Hide with active checks disabled (passive only)'],
  ]],
  ['Services by host', [
    ['hideServicesOnDownHosts', 'Hide services on down hosts'],
    ['hideServicesOnUnreachableHosts', 'Hide services on unreachable hosts'],
    ['hideServicesOnAcknowledgedHosts', 'Hide services on acknowledged hosts'],
    ['hideServicesOnDowntimeHosts', 'Hide services on hosts in downtime'],
  ]],
];

const REGEX_LABELS: Array<[keyof FilterConfig['regex'], string]> = [
  ['host', 'Host'],
  ['service', 'Service'],
  ['statusInformation', 'Status information'],
  ['duration', 'Duration'],
  ['attempt', 'Attempt'],
  ['groups', 'Groups'],
];

function regexRow(rf: RegexFilter, labelText: string): HTMLElement {
  const input = h('input', {
    type: 'text',
    value: rf.pattern,
    placeholder: 'regular expression',
    oninput: (e) => {
      rf.pattern = (e.target as HTMLInputElement).value;
      try {
        new RegExp(rf.pattern);
        input.setCustomValidity('');
      } catch (err) {
        input.setCustomValidity((err as Error).message);
      }
      input.title = input.validationMessage;
    },
  });
  return h('div', { class: 'regex-row' }, check(rf, 'enabled', labelText), input, check(rf, 'reverse', 'Reverse'), h('span'));
}

function renderFilters(panel: HTMLElement): void {
  const f = draft.filters;
  panel.replaceChildren(
    h('div', { class: 'grid' },
      ...FILTER_GROUPS.map(([title, items]) =>
        h('fieldset', {}, h('legend', {}, title), ...items.map(([k, l]) => check(f, k, l))),
      ),
    ),
    h('fieldset', {}, h('legend', {}, 'Age'),
      h('label', {}, 'Hide problems younger than (minutes)', h('input', {
        type: 'number',
        min: 0,
        value: String(f.minDurationSeconds / 60),
        oninput: (e) => (f.minDurationSeconds = Math.max(0, Math.round(Number((e.target as HTMLInputElement).value) * 60))),
      })),
    ),
    h('fieldset', {}, h('legend', {}, 'Regular expressions'),
      h('p', { class: 'hint' }, 'Matching problems are hidden. With "Reverse", only matching problems are shown. Matching is case-insensitive.'),
      ...REGEX_LABELS.map(([k, l]) => regexRow(f.regex[k], l)),
    ),
  );
}

/* ---------- Actions ---------- */

async function blankAction(): Promise<CustomAction> {
  return {
    id: await api().newId(),
    name: '',
    enabled: true,
    type: 'command',
    command: '',
    args: [],
    target: 'both',
    serverIds: [],
    timeoutMs: 30000,
  };
}

function renderActions(panel: HTMLElement, editing?: CustomAction): void {
  panel.replaceChildren(
    ...draft.actions.map((a) =>
      h('div', { class: 'list-row' },
        h('input', { type: 'checkbox', checked: a.enabled, onchange: (e) => (a.enabled = (e.target as HTMLInputElement).checked) }),
        h('span', { class: 'name' }, a.name, ' ', h('span', { class: 'meta' }, a.type === 'url' ? a.command : [a.command, joinArgs(a.args)].join(' '))),
        h('button', { type: 'button', onclick: () => renderActions(panel, a) }, 'Edit'),
        h('button', { type: 'button', class: 'danger', onclick: () => {
          draft.actions = draft.actions.filter((x) => x !== a);
          renderActions(panel);
        } }, 'Remove'),
      ),
    ),
    editing ? actionEditor(panel, editing) : h('p', {}, h('button', { type: 'button', onclick: async () => renderActions(panel, await blankAction()) }, 'Add action')),
  );
}

function actionEditor(panel: HTMLElement, original: CustomAction): HTMLElement {
  const a: CustomAction = structuredClone(original);
  const isNew = !draft.actions.includes(original);
  const err = h('p', { class: 'error' });
  const argsRow = h('label', { class: 'full', hidden: a.type === 'url' }, 'Arguments (quoted like a shell, but no shell is used)', h('input', {
    type: 'text',
    value: joinArgs(a.args),
    placeholder: '-l admin $HOST$',
    oninput: (e) => (a.args = splitArgs((e.target as HTMLInputElement).value)),
  }));
  const cmdLabel = h('span', {}, a.type === 'url' ? 'URL' : 'Program');
  return h('div', { class: 'editor' },
    h('h3', {}, isNew ? 'New action' : `Edit ${original.name}`),
    h('div', { class: 'grid' },
      text(a, 'name', 'Name', { placeholder: 'SSH to host' }),
      select(a, 'type', 'Type', [['command', 'Run a program'], ['url', 'Open a URL']], () => {
        argsRow.hidden = a.type === 'url';
        cmdLabel.textContent = a.type === 'url' ? 'URL' : 'Program';
      }),
      h('label', { class: 'full' }, cmdLabel, h('input', {
        type: 'text',
        value: a.command,
        placeholder: '/usr/bin/xterm  or  https://grafana/d/x?var-host=$HOST$',
        oninput: (e) => (a.command = (e.target as HTMLInputElement).value),
      })),
      argsRow,
      select(a, 'target', 'Applies to', [['both', 'Hosts and services'], ['host', 'Hosts only'], ['service', 'Services only']]),
      h('label', {}, 'Timeout (seconds)', h('input', {
        type: 'number',
        min: 1,
        value: String(a.timeoutMs / 1000),
        oninput: (e) => (a.timeoutMs = Math.round(Number((e.target as HTMLInputElement).value) * 1000)),
      })),
      text(a, 'hostPattern', 'Only hosts matching (regex, optional)'),
      text(a, 'servicePattern', 'Only services matching (regex, optional)'),
      h('fieldset', { class: 'full' }, h('legend', {}, 'Only on these servers (none = all)'),
        ...draft.servers.map((s) => h('label', { class: 'check' }, h('input', {
          type: 'checkbox',
          checked: a.serverIds.includes(s.id),
          onchange: (e) => {
            a.serverIds = (e.target as HTMLInputElement).checked ? [...a.serverIds, s.id] : a.serverIds.filter((x) => x !== s.id);
          },
        }), s.name)),
      ),
      h('p', { class: 'hint full' }, 'Variables: $HOST$ $HOSTDISPLAYNAME$ $SERVICE$ $SERVICEDISPLAYNAME$ $STATE$ $OUTPUT$ $KIND$ $SERVER$ $MONITOR$ $USERNAME$ $PASSWORD$. Use $$ for a literal $.'),
    ),
    err,
    h('div', { class: 'buttons' },
      h('button', { type: 'button', onclick: () => renderActions(panel) }, 'Cancel'),
      h('button', { type: 'button', class: 'primary', onclick: () => {
        if (!a.name.trim() || !a.command.trim()) {
          err.textContent = 'Name and program/URL are required.';
          return;
        }
        if (!a.hostPattern) delete a.hostPattern;
        if (!a.servicePattern) delete a.servicePattern;
        if (isNew) draft.actions.push(a);
        else draft.actions[draft.actions.indexOf(original)] = a;
        renderActions(panel);
      } }, 'Apply'),
    ),
  );
}

/* ---------- Dialog ---------- */

export async function openSettings(tab: Tab = 'general'): Promise<void> {
  const cfg = await call(window.vigil.getConfig());
  if (!cfg) return;
  draft = structuredClone(cfg);
  const d = $('#settings-dialog') as HTMLDialogElement;
  const errEl = $('#settings-error');
  errEl.hidden = true;

  const panels = {
    general: $('[data-panel="general"]', d),
    servers: $('[data-panel="servers"]', d),
    filters: $('[data-panel="filters"]', d),
    actions: $('[data-panel="actions"]', d),
  };
  renderGeneral(panels.general);
  renderServers(panels.servers);
  renderFilters(panels.filters);
  renderActions(panels.actions);

  const show = (t: Tab) => {
    for (const [k, el] of Object.entries(panels)) el.hidden = k !== t;
    for (const b of d.querySelectorAll<HTMLButtonElement>('[data-tab]')) b.classList.toggle('active', b.dataset.tab === t);
  };
  for (const b of d.querySelectorAll<HTMLButtonElement>('[data-tab]')) b.onclick = () => show(b.dataset.tab as Tab);
  show(tab);

  const save = $('button[value="ok"]', d) as HTMLButtonElement;
  save.onclick = async (e) => {
    e.preventDefault();
    if (d.querySelector('.editor')) {
      errEl.textContent = 'Apply or cancel the open editor first.';
      errEl.hidden = false;
      return;
    }
    save.disabled = true;
    const r = await window.vigil.saveConfig(draft);
    save.disabled = false;
    if (!r.ok) {
      errEl.textContent = r.error.message.replace(/; /g, '\n');
      errEl.hidden = false;
      return;
    }
    d.close('ok');
    window.dispatchEvent(new Event('vigil:settings-saved'));
    toast('Settings saved', 'success');
  };
  d.showModal();
}
