import { contextBridge, ipcRenderer } from 'electron'
import { IPC_CHANNELS } from '../shared/ipc-channels'

const deskApi = {
  getVersion: () => ipcRenderer.invoke(IPC_CHANNELS.appGetVersion),
  listInbox: () => ipcRenderer.invoke(IPC_CHANNELS.inboxList),
}

contextBridge.exposeInMainWorld('desk', deskApi)
