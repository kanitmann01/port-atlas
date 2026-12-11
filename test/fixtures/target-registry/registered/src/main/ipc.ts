import type { IpcMain } from 'electron'
import { IPC_CHANNELS } from '../shared/ipc-channels'

export function registerIpc(ipcMain: IpcMain): void {
  ipcMain.handle(IPC_CHANNELS.briefGet, () => ({ ok: true }))
}
