import { contextBridge, ipcRenderer } from 'electron'
import { IPC_CHANNELS } from '../shared/ipc-channels'

const deskApi = {
  known: () => ipcRenderer.invoke(IPC_CHANNELS.knownChannel),
  unknown: () => ipcRenderer.invoke(IPC_CHANNELS.missingChannel),
}

contextBridge.exposeInMainWorld('desk', deskApi)
