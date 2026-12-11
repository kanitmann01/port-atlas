import { contextBridge, ipcRenderer } from 'electron'
import { IPC_CHANNELS } from '../shared/ipc-channels'

const deskApi = {
  getBrief: () => ipcRenderer.invoke(IPC_CHANNELS.briefGet),
  listInbox: () => ipcRenderer.invoke(IPC_CHANNELS.inboxList),
  listSettings: () => ipcRenderer.invoke(IPC_CHANNELS.settingsList),
}

contextBridge.exposeInMainWorld('desk', deskApi)
