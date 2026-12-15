import { contextBridge, ipcRenderer } from 'electron';
import type { VigilApi } from '../shared/ipc';
import type { Snapshot } from '../shared/types';

// Sandboxed preloads cannot require local modules, so channel names are inlined.
const api: VigilApi = {
  getSnapshot: () => ipcRenderer.invoke('vigil:get-snapshot'),
  onSnapshot: (cb) => {
    const l = (_e: unknown, s: Snapshot) => cb(s);
    ipcRenderer.on('vigil:snapshot', l);
    return () => ipcRenderer.off('vigil:snapshot', l);
  },
  onWarning: (cb) => {
    const l = (_e: unknown, m: string) => cb(m);
    ipcRenderer.on('vigil:warning', l);
    return () => ipcRenderer.off('vigil:warning', l);
  },
  refresh: (id) => ipcRenderer.invoke('vigil:refresh', id),
  getConfig: () => ipcRenderer.invoke('vigil:get-config'),
  saveConfig: (c) => ipcRenderer.invoke('vigil:save-config', c),
  testServer: (s) => ipcRenderer.invoke('vigil:test-server', s),
  acknowledge: (r) => ipcRenderer.invoke('vigil:acknowledge', r),
  downtime: (r) => ipcRenderer.invoke('vigil:downtime', r),
  recheck: (id) => ipcRenderer.invoke('vigil:recheck', id),
  listActions: (id) => ipcRenderer.invoke('vigil:list-actions', id),
  runAction: (a, p) => ipcRenderer.invoke('vigil:run-action', a, p),
  openWebUi: (id) => ipcRenderer.invoke('vigil:open-web-ui', id),
  copyText: (t) => ipcRenderer.invoke('vigil:copy-text', t),
  newId: () => ipcRenderer.invoke('vigil:new-id'),
};

contextBridge.exposeInMainWorld('vigil', api);
