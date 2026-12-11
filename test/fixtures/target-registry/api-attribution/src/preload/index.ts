import { contextBridge, ipcRenderer } from 'electron'
import { IPC_CHANNELS } from '../shared/ipc-channels'

const deskApi = {
  getBrief: () => ipcRenderer.invoke(IPC_CHANNELS.briefGet),
}

contextBridge.exposeInMainWorld('desk', deskApi)
