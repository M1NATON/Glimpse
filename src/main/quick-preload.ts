import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('quick', {
  close: () => ipcRenderer.send('quick-close'),
  ask: (text: string) => ipcRenderer.send('quick-ask', text),
  listen: (callback: (data: unknown) => void) => ipcRenderer.on('quick-state', (_, data) => callback(data)),
})
