import { contextBridge, ipcRenderer } from "electron"
import type { GlimpseApi } from "../shared/types"

const listen =
  <T>(channel: string) =>
  (callback: (value: T) => void) => {
    const handler = (_event: unknown, value: T) => callback(value)
    ipcRenderer.on(channel, handler)
    return () => {
      ipcRenderer.removeListener(channel, handler)
    }
  }

const api: GlimpseApi = {
  capture: type => ipcRenderer.invoke('capture', type),
  onCapture: listen('capture-request'),
  backup: importing => ipcRenderer.invoke('backup', importing),
  init: () => ipcRenderer.invoke("init"),
  ask: (text, image, id, index) => ipcRenderer.send("ask", text, image, id, index),
  stopAnswer: () => ipcRenderer.send("stop-answer"),
  retry: (edited) => ipcRenderer.send("retry", edited),
  newChat: () => ipcRenderer.send("new-chat"),
  listHistory: (query, trash) => ipcRenderer.invoke("history:list", query, trash),
  openChat: (id) => ipcRenderer.send("history:open", id),
  changeChat: (id, action, title) => ipcRenderer.invoke("history:change", id, action, title),
  clearHistory: () => ipcRenderer.invoke("history:clear"),
  setSettings: (patch) => ipcRenderer.invoke("settings:set", patch),
  resetSettings: () => ipcRenderer.invoke("settings:reset"),
  expand: (value) => ipcRenderer.send("expand", value),
  hide: () => ipcRenderer.send("hide"),
  openExternal: (url) => ipcRenderer.send("open-external", url),
  openInBrowser: (text) => ipcRenderer.send("open-in-browser", text),
  showGoogle: () => ipcRenderer.send("show-google"),
  onChat: listen("chat"),
  onQuestion: listen("question"),
  onAnswer: listen("answer"),
  onSettings: listen("settings"),
  onShown: listen("shown"),
  onUpdate: listen("update"),
  checkUpdates: () => ipcRenderer.send('check-updates'),
  installUpdate: () => ipcRenderer.send("install-update"),
  saveCode: (text, extension) => ipcRenderer.invoke("code:save", text, extension),
  copyImage: (data) => ipcRenderer.send("image:copy", data),
  saveImage: (data, name) => ipcRenderer.invoke("image:save", data, name),
}

contextBridge.exposeInMainWorld("glimpse", api)
