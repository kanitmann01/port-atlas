import { ipcRenderer } from 'electron'
import { IPC_CHANNELS } from '../shared/ipc-channels'

const deskApi = {
  known: () => ipcRenderer.invoke(IPC_CHANNELS.knownChannel),
}

export { deskApi }
