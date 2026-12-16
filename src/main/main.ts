import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import {
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  app,
  clipboard,
  ipcMain,
  nativeImage,
  nativeTheme,
  safeStorage,
  shell,
} from 'electron';
import {
  ConfigStore,
  Poller,
  type Rgb,
  STATE_COLORS,
  VigilError,
  actionApplies,
  buildActionUrl,
  createServer,
  parseConfig,
  parseServer,
  runCommandAction,
  templateValues,
  toVigilError,
  trayColor,
  trayIconPng,
  trayTooltip,
  webUiUrlFor,
} from '../core';
import { CHANNELS, type IpcResult } from '../shared/ipc';
import { stepUiScale } from '../shared/ui';
import type { AcknowledgeRequest, AppConfig, DowntimeRequest, Problem, ServerConfig } from '../shared/types';
import { log } from './log';

let win: BrowserWindow | undefined;
let tray: Tray | undefined;
let poller: Poller | undefined;
let store: ConfigStore;
let config: AppConfig;
let quitting = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.whenReady().then(start).catch((err) => {
    log.error('Startup failed', err);
    app.quit();
  });
}

process.on('uncaughtException', (err) => log.error('Uncaught exception', err));
process.on('unhandledRejection', (err) => log.error('Unhandled rejection', err));

async function start(): Promise<void> {
  store = new ConfigStore(join(app.getPath('userData'), 'config.json'), {
    available: () => safeStorage.isEncryptionAvailable(),
    encrypt: (s) => safeStorage.encryptString(s).toString('base64'),
    decrypt: (s) => safeStorage.decryptString(Buffer.from(s, 'base64')),
  });
  const loaded = await store.load();
  config = loaded.config;

  nativeTheme.themeSource = config.settings.theme;
  registerIpc();
  createTray();
  createWindow(!config.settings.startMinimized || config.servers.length === 0);
  if (loaded.warning) {
    log.warn(loaded.warning);
    win?.webContents.once('did-finish-load', () => win?.webContents.send(CHANNELS.warning, loaded.warning));
  }

  poller = new Poller(config);
  poller.on('snapshot', (s) => {
    win?.webContents.send(CHANNELS.snapshot, s);
    updateTray();
  });
  poller.on('new-problems', notify);
  poller.start();
}

function createWindow(show: boolean): void {
  win = new BrowserWindow({
    width: 1100,
    height: 640,
    minWidth: 640,
    minHeight: 300,
    show,
    title: 'Vigil',
    // Windows and macOS take the icon from the packaged app; Linux needs it here.
    ...(process.platform === 'linux' ? { icon: join(__dirname, '..', 'icon.png') } : {}),
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  void win.loadFile(join(__dirname, '..', 'web', 'renderer', 'index.html'));
  win.webContents.on('did-finish-load', applyAppearance);
  // Ctrl/Cmd + plus/minus/0 change the interface size and remember it.
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !(input.control || input.meta) || input.alt) return;
    const key = input.key;
    let next: number | undefined;
    if (key === '=' || key === '+') next = stepUiScale(config.settings.uiScale, 1);
    else if (key === '-' || key === '_') next = stepUiScale(config.settings.uiScale, -1);
    else if (key === '0') next = 100;
    if (next === undefined) return;
    event.preventDefault();
    void setUiScale(next);
  });
  // Links never navigate the app window.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('close', (e) => {
    if (!quitting && tray) {
      e.preventDefault();
      win?.hide();
    }
  });
}

/** Apply theme and interface size from the settings. */
function applyAppearance(): void {
  nativeTheme.themeSource = config.settings.theme;
  win?.webContents.setZoomFactor(config.settings.uiScale / 100);
}

async function setUiScale(scale: number): Promise<void> {
  if (scale === config.settings.uiScale) return;
  try {
    config = await store.save({ ...config, settings: { ...config.settings, uiScale: scale } });
    applyAppearance();
  } catch (err) {
    log.warn('Could not save interface size', err);
  }
}

function showWindow(): void {
  if (!win) createWindow(true);
  win?.show();
  win?.focus();
}

/**
 * Tray icon in the given status colour, drawn natively at each common display
 * scale (16, 20, 24 and 32 px) so the pulse line stays crisp on HiDPI screens.
 */
function trayImage(color: Rgb): Electron.NativeImage {
  const image = nativeImage.createFromBuffer(trayIconPng(16, color));
  for (const scaleFactor of [1.25, 1.5, 2]) {
    image.addRepresentation({ scaleFactor, buffer: trayIconPng(Math.round(16 * scaleFactor), color) });
  }
  return image;
}

function createTray(): void {
  try {
    tray = new Tray(trayImage(STATE_COLORS.error));
  } catch (err) {
    log.warn('System tray unavailable', err);
    return;
  }
  tray.setToolTip('Vigil');
  tray.on('click', () => (win?.isVisible() ? win.hide() : showWindow()));
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Show Vigil', click: showWindow },
      { label: 'Refresh now', click: () => void poller?.refresh() },
      { type: 'separator' },
      {
        label: 'Quit',
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]),
  );
}

function updateTray(): void {
  if (!tray || !poller) return;
  const s = poller.snapshot();
  tray.setImage(trayImage(trayColor(s)));
  const tip = trayTooltip(s);
  // Windows truncates tray tooltips at 127 characters.
  tray.setToolTip(process.platform === 'win32' && tip.length > 127 ? `${tip.slice(0, 126)}…` : tip);
  if (process.platform === 'darwin') {
    const n = s.problems.length;
    tray.setTitle(n ? String(n) : '');
  }
}

function notify(problems: Problem[]): void {
  if (!config.settings.notifyOnNewProblems || !Notification.isSupported()) return;
  const title =
    problems.length === 1
      ? `${problems[0]!.state}: ${problems[0]!.host}${problems[0]!.service ? ` / ${problems[0]!.service}` : ''}`
      : `${problems.length} new problems`;
  const body = problems
    .slice(0, 5)
    .map((p) => (problems.length === 1 ? p.output : `${p.state} ${p.host}${p.service ? `/${p.service}` : ''}`))
    .join('\n');
  const n = new Notification({ title, body, silent: !config.settings.playSound });
  n.on('click', showWindow);
  n.show();
}

/** Wrap a handler so every failure reaches the renderer as {ok:false, error}. */
function handle<A extends unknown[], R>(channel: string, fn: (...args: A) => Promise<R> | R): void {
  ipcMain.handle(channel, async (_e, ...args: unknown[]): Promise<IpcResult<R>> => {
    try {
      return { ok: true, value: await fn(...(args as A)) };
    } catch (err) {
      const e = toVigilError(err);
      log.warn(`${channel} failed: ${e.code} ${e.message}`);
      return { ok: false, error: { code: e.code, message: e.message, details: e.details } };
    }
  });
}

function requireProblem(id: string): { problem: Problem; server: ServerConfig } {
  const problem = poller?.findProblem(id);
  if (!problem) throw new VigilError('NOT_FOUND', 'That problem is no longer reported; refresh and try again');
  const server = config.servers.find((s) => s.id === problem.serverId);
  if (!server) throw new VigilError('NOT_FOUND', 'The server for this problem was removed');
  return { problem, server };
}

function author(server: ServerConfig): string {
  return server.username || userInfo().username;
}

function registerIpc(): void {
  handle(CHANNELS.getSnapshot, () => poller!.snapshot());
  handle(CHANNELS.refresh, (serverId?: string) => poller!.refresh(serverId));
  handle(CHANNELS.getConfig, () => config);
  handle(CHANNELS.saveConfig, async (cfg: AppConfig) => {
    const saved = await store.save(parseConfig(cfg));
    config = saved;
    poller?.updateConfig(saved);
    applyAppearance();
    return saved;
  });
  handle(CHANNELS.testServer, async (cfg: ServerConfig) => {
    const server = createServer(parseServer(cfg));
    const t0 = Date.now();
    try {
      const problems = await server.fetchProblems();
      return { problemCount: problems.length, durationMs: Date.now() - t0 };
    } finally {
      server.destroy();
    }
  });
  handle(CHANNELS.acknowledge, async (req: AcknowledgeRequest) => {
    const { problem, server } = requireProblem(req.problemId);
    await poller!.getServer(server.id)!.acknowledge(problem, { ...req, author: author(server) });
    void poller!.refresh(server.id);
  });
  handle(CHANNELS.downtime, async (req: DowntimeRequest) => {
    const { problem, server } = requireProblem(req.problemId);
    await poller!.getServer(server.id)!.scheduleDowntime(problem, { ...req, author: author(server) });
    void poller!.refresh(server.id);
  });
  handle(CHANNELS.recheck, async (problemId: string) => {
    const { problem, server } = requireProblem(problemId);
    await poller!.getServer(server.id)!.recheck(problem);
    setTimeout(() => void poller?.refresh(server.id), 3000);
  });
  handle(CHANNELS.listActions, (problemId: string) => {
    const { problem } = requireProblem(problemId);
    return config.actions.filter((a) => actionApplies(a, problem)).map((a) => ({ id: a.id, name: a.name, type: a.type }));
  });
  handle(CHANNELS.runAction, async (actionId: string, problemId: string) => {
    const { problem, server } = requireProblem(problemId);
    const action = config.actions.find((a) => a.id === actionId);
    if (!action || !actionApplies(action, problem)) throw new VigilError('NOT_FOUND', 'Action not available');
    const values = templateValues(problem, server);
    if (action.type === 'url') {
      await shell.openExternal(buildActionUrl(action, values));
      return { ok: true };
    }
    const result = await runCommandAction(action, values);
    if (!result.ok) log.warn(`Action "${action.name}" failed: ${result.error}`);
    return result;
  });
  handle(CHANNELS.openWebUi, async (problemId: string) => {
    const { problem, server } = requireProblem(problemId);
    const url = webUiUrlFor(problem, server);
    if (!url) throw new VigilError('CONFIG_INVALID', `Set a web UI URL for "${server.name}" in Settings › Servers`);
    await shell.openExternal(url);
  });
  handle(CHANNELS.copyText, (text: string) => clipboard.writeText(String(text)));
  ipcMain.handle(CHANNELS.newId, () => randomUUID());
}

app.on('before-quit', () => {
  quitting = true;
  poller?.dispose();
});

app.on('window-all-closed', () => {
  if (!tray) app.quit();
});

app.on('activate', showWindow);
