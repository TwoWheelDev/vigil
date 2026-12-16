# Vigil

A modern, cross-platform status monitor for **Icinga 1** and **Icinga 2**, built
with TypeScript and Electron as a replacement for Nagstamon.

![Main window](docs/main-window.png)

## Features

- **Icinga 2** either directly via the REST API on port 5665 (`/v1/objects`,
  `/v1/actions`) or **through IcingaWeb2**, using IcingaWeb2 users and
  permissions (Icinga DB Web, or the legacy monitoring module).
- **Icinga 1** via the classic CGI JSON output (`status.cgi?jsonoutput`,
  `cmd.cgi`).
- **SOCKS5 proxy per server**, with optional user name and password and remote
  DNS (`socks5h`). TLS certificates are still verified through the tunnel.
- **Acknowledge, schedule downtime and recheck** from the right-click menu,
  for one problem or many: select rows with Ctrl/Cmd+click, Shift+click for
  a range, or Ctrl/Cmd+A, and the command runs on every selected problem
  (across servers) with one summary of what worked and what failed.
- **Default acknowledgement and downtime values** (comment, sticky, notify,
  persistent, downtime length) set once in Settings › General.
- **Custom actions**: run a program or open a URL for a host or service, with
  `$HOST$`, `$SERVICE$`, `$STATE$`, `$OUTPUT$` and other variables. Programs are
  started directly, without a shell, so plugin output or host names can never
  inject commands. Actions can be limited to hosts, services, servers, or
  host/service regexes.
- **Nagstamon-style filters**: hide by host/service state, acknowledged,
  downtime, flapping, soft state, notifications disabled, passive only,
  services on down/unreachable/acknowledged/downtime hosts, minimum age, and
  regex filters on host, service, status information, duration, attempt and
  groups, each with "reverse".
- **Problems grouped by server**: each server gets its own collapsible section
  with its health, problem counts, last update and any connection error, so
  different areas are easy to tell apart. Switch to a single combined list
  with *View* in the toolbar; both choices are remembered.
- **Tray icon** coloured by the worst visible state, desktop notifications for
  new problems, search, sortable columns.
- **Light and dark themes** (follow the OS or force one with the toolbar
  button) with status colours that are contrast-checked in tests: every label
  meets WCAG AA, and DOWN is clearly distinct from CRITICAL.
- **Adjustable interface size** (70–250%) for high-DPI screens: Settings ›
  General, or Ctrl/Cmd +, Ctrl/Cmd − and Ctrl/Cmd 0.
- **Error handling**: every failure is classified (DNS, refused, timeout, TLS,
  proxy, auth, permissions, bad URL, bad JSON…) and shown per server with a
  hint on how to fix it. One failing server never hides the others. Transient
  errors back off exponentially; auth and TLS errors don't hammer the server.
  Settings are validated on save, written atomically, passwords are encrypted
  with the OS keychain (Electron `safeStorage`), and a corrupt settings file is
  moved aside rather than crashing the app.

## Getting started

```sh
npm install
npm start            # build and launch
```

To try it without a real server:

```sh
node scripts/mock-icinga2.mjs        # fake Icinga 2 API on 127.0.0.1:5665
```

then add a server in **Settings › Servers**: type *Icinga 2*, URL
`http://127.0.0.1:5665`, any user name and password.

### Server URLs

| Type     | URL to enter                                   |
| -------- | ---------------------------------------------- |
| Icinga 2 (API)  | `https://monitor.example.com:5665` (REST API)  |
| IcingaWeb2      | `https://monitor.example.com/icingaweb2`       |
| Icinga 1        | `https://monitor.example.com/icinga/cgi-bin`   |

**IcingaWeb2** uses an ordinary IcingaWeb2 login, so access is managed in
IcingaWeb2's own users, roles and permissions. Choose *Icinga DB Web* (current)
or *Monitoring module* (legacy IDO) in the server settings. Vigil logs in with
the web login form, keeps the session cookie and logs in again when it expires;
it also sends HTTP Basic credentials, so setups using external/basic auth work
too. Commands use IcingaWeb2's own forms (with their CSRF tokens), so the user
needs the matching `icingadb/command/...` or `monitoring/command/...`
permissions.

The Icinga 2 API user needs at least `objects/query/Host`,
`objects/query/Service` and, for commands, `actions/acknowledge-problem`,
`actions/schedule-downtime` and `actions/reschedule-check`.

For Icinga 1, Vigil reads the server's `date_format` from its own cmd.cgi
forms, and rechecks use the start time the server renders, so time formats and
time zones always match. The *date_format* setting is only a fallback.

**Web UI URL template** (optional) is used by *Open in web UI*, e.g.
`https://monitor.example.com/icingaweb2/icingadb/service?name=$SERVICE$&host.name=$HOST$`.
IcingaWeb2 servers link to their own host/service pages by default, and
Icinga 1 falls back to `extinfo.cgi`.

### Custom action variables

`$HOST$` `$HOSTDISPLAYNAME$` `$SERVICE$` `$SERVICEDISPLAYNAME$` `$STATE$`
`$OUTPUT$` `$KIND$` (host/service) `$SERVER$` (name) `$MONITOR$` (URL)
`$USERNAME$` `$PASSWORD$`. Use `$$` for a literal `$`. In URL actions the
values are percent-encoded.

Examples:

| Name        | Type    | Program / URL                                      | Arguments              |
| ----------- | ------- | -------------------------------------------------- | ---------------------- |
| SSH         | command | `/usr/bin/x-terminal-emulator`                      | `-e ssh $HOST$`        |
| SSH (Win)   | command | `C:\Windows\System32\cmd.exe`                       | `/c start ssh $HOST$`  |
| Grafana     | url     | `https://grafana/d/node?var-host=$HOST$`            |                        |
| Script      | command | `/opt/scripts/restart-service.sh`                   | `$HOST$ $SERVICE$`     |

## Development

```sh
npm test               # unit and integration tests (Vitest)
npm run test:coverage  # with coverage report
npm run typecheck      # main, renderer and tests
npm run dist           # installers for the current OS (electron-builder)
```

The tests run against real local HTTP/HTTPS servers and a real SOCKS5 server
(see `test/helpers`), so the proxy, TLS, timeout and error paths are exercised
end to end rather than mocked. GitHub Actions runs them on Linux and Windows
for every pull request and release tag. CircleCI (`.circleci/config.yml`) runs
them on macOS for pushes to every branch except `main`, and for release tags.
`main` is protected, so nothing runs on it directly. Tagging `v*` builds the installers and
attaches them to a GitHub release: Linux and Windows from GitHub Actions,
the unsigned macOS `.dmg` and `.zip` (Apple Silicon and Intel) from CircleCI.
CircleCI needs a `GH_TOKEN` environment variable holding a GitHub token with
write access to the repository's contents.

### Layout

```
src/
  core/        Pure Node logic, no Electron: unit-tested
    servers/   Icinga 1, Icinga 2 API and IcingaWeb2 backends
    html.ts    Form scraping for IcingaWeb2 commands
    http.ts    HTTP client: auth, TLS, SOCKS5, timeouts, error mapping
    filters.ts Nagstamon-style filter engine
    actions.ts Custom actions (templating, safe execution)
    poller.ts  Polling, back-off, snapshots, new-problem detection
    config.ts  Schema validation (zod) with defaults
    store.ts   Atomic, encrypted settings file
  main/        Electron main process: window, tray, IPC, notifications
  preload/     contextBridge API (sandboxed renderer, no Node access)
  renderer/    UI (plain TypeScript, no framework)
  shared/      Types shared by all of the above
test/          Vitest suites and helpers (mock Icinga, SOCKS5 server)
```
