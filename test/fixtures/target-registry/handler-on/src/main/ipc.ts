import type { IpcMain } from 'electron'
import { IPC_CHANNELS } from '../shared/ipc-channels'

export function registerIpc(ipcMain: IpcMain): void {
  ipcMain.on(IPC_CHANNELS.askEvent, (_event, payload) => {
    console.log(payload)
  })
}
