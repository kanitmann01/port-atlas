import { contextBridge, ipcRenderer } from 'electron'
import { IPC_CHANNELS } from '../shared/ipc-channels'

const deskApi = {
  onMailChanged: (listener: () => void) => ipcRenderer.on(IPC_CHANNELS.mailChanged, listener),
}

contextBridge.exposeInMainWorld('desk', deskApi)
