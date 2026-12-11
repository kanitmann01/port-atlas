import type { IpcMain } from 'electron'
import { IPC_CHANNELS } from '../shared/ipc-channels'

export function registerIpc(ipcMain: IpcMain): void {
  ipcMain.handle(IPC_CHANNELS.settingsList, () => ({ ok: true, data: [] }))
  ipcMain.handle(IPC_CHANNELS.settingsSet, (_event, request) => ({ ok: true, data: request }))

  const updates = [
    [IPC_CHANNELS.updateState, 'state'],
    [IPC_CHANNELS.updateCheck, 'check'],
  ] as const
  for (const [channel, action] of updates) {
    ipcMain.handle(channel, (_event, payload) => ({ ok: true, data: { action, payload } }))
  }
}
