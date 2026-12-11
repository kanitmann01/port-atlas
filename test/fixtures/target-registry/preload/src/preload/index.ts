import { contextBridge, ipcRenderer } from 'electron'
import type { DeskApi } from '../shared/desk-api'
import { IPC_CHANNELS } from '../shared/ipc-channels'

const deskApi: DeskApi = {
  getVersion: () => ipcRenderer.invoke(IPC_CHANNELS.appGetVersion),
  listInbox: () => ipcRenderer.invoke(IPC_CHANNELS.inboxList),
  onAskEvent: (listener) => {
    const wrapper = (
      _event: Electron.IpcRendererEvent,
      payload: Parameters<typeof listener>[0],
    ): void => listener(payload)
    ipcRenderer.on(IPC_CHANNELS.askEvent, wrapper)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.askEvent, wrapper)
  },
}

contextBridge.exposeInMainWorld('desk', deskApi)
