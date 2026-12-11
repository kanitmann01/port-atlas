import { contextBridge, ipcRenderer } from 'electron'
import { IPC_CHANNELS } from '../shared/ipc-channels'

const deskApi = {
  getVersion: () => ipcRenderer.invoke(IPC_CHANNELS.appGetVersion),
}

contextBridge.exposeInMainWorld('desk', deskApi)
contextBridge.exposeInMainWorld('admin', deskApi)
