import type {
  AcknowledgeRequest,
  ActionResult,
  AppConfig,
  DowntimeRequest,
  ServerConfig,
  Snapshot,
} from './types';

/** Errors cross the IPC boundary as plain data. */
export interface IpcError {
  code: string;
  message: string;
  details?: string;
}

export type IpcResult<T> = { ok: true; value: T } | { ok: false; error: IpcError };

export interface ActionInfo {
  id: string;
  name: string;
  type: 'command' | 'url';
}

export interface TestResult {
  problemCount: number;
  durationMs: number;
}

/** The API the preload script exposes on window.vigil. */
export interface VigilApi {
  getSnapshot(): Promise<IpcResult<Snapshot>>;
  onSnapshot(cb: (s: Snapshot) => void): () => void;
  onWarning(cb: (message: string) => void): () => void;
  refresh(serverId?: string): Promise<IpcResult<void>>;
  getConfig(): Promise<IpcResult<AppConfig>>;
  saveConfig(cfg: AppConfig): Promise<IpcResult<AppConfig>>;
  testServer(server: ServerConfig): Promise<IpcResult<TestResult>>;
  acknowledge(req: AcknowledgeRequest): Promise<IpcResult<void>>;
  downtime(req: DowntimeRequest): Promise<IpcResult<void>>;
  recheck(problemId: string): Promise<IpcResult<void>>;
  listActions(problemId: string): Promise<IpcResult<ActionInfo[]>>;
  runAction(actionId: string, problemId: string): Promise<IpcResult<ActionResult>>;
  openWebUi(problemId: string): Promise<IpcResult<void>>;
  copyText(text: string): Promise<IpcResult<void>>;
  newId(): Promise<string>;
}

export const CHANNELS = {
  getSnapshot: 'vigil:get-snapshot',
  snapshot: 'vigil:snapshot',
  warning: 'vigil:warning',
  refresh: 'vigil:refresh',
  getConfig: 'vigil:get-config',
  saveConfig: 'vigil:save-config',
  testServer: 'vigil:test-server',
  acknowledge: 'vigil:acknowledge',
  downtime: 'vigil:downtime',
  recheck: 'vigil:recheck',
  listActions: 'vigil:list-actions',
  runAction: 'vigil:run-action',
  openWebUi: 'vigil:open-web-ui',
  copyText: 'vigil:copy-text',
  newId: 'vigil:new-id',
} as const;
