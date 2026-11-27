"use strict";
const { contextBridge, ipcRenderer } = require("electron");

let portResolve;
ipcRenderer.on("audio:port", (e) => {
  const port = e.ports[0];
  if (portResolve) { portResolve(port); portResolve = null; }
});

contextBridge.exposeInMainWorld("transmitada", {
  getSettings: () => ipcRenderer.invoke("settings:get"),
  setSettings: (patch) => ipcRenderer.invoke("settings:set", patch),
  info: () => ipcRenderer.invoke("app:info"),
  log: (...a) => ipcRenderer.send("log", ...a.map(String)),

  getSources: () => ipcRenderer.invoke("capture:sources"),
  selectSource: (id) => ipcRenderer.invoke("capture:select", id),
  setShortcut: (accel) => ipcRenderer.invoke("shortcut:set", accel),
  onShortcut: (fn) => ipcRenderer.on("shortcut:fired", () => fn()),
  notify: (title, body) => ipcRenderer.send("notify", { title, body }),

  listAudioApps: () => ipcRenderer.invoke("audio:apps"),
  // Recebe PCM float32 estéreo 48 kHz: onChunk(key, ArrayBuffer)
  openAudioPort: (onChunk) => new Promise((resolve) => {
    portResolve = (port) => { port.onmessage = (ev) => onChunk(ev.data.key, ev.data.pcm); port.start(); resolve(true); };
    ipcRenderer.invoke("audio:port");
  }),
  startAudio: (key, pid, mode) => ipcRenderer.invoke("audio:start", { key, pid, mode }),
  stopAudio: (key) => ipcRenderer.invoke("audio:stop", { key }),
  stopAllAudio: () => ipcRenderer.invoke("audio:stopAll"),
  onAudioEnded: (fn) => ipcRenderer.on("audio:ended", (_e, d) => fn(d)),

  hostStart: (opts) => ipcRenderer.invoke("host:start", opts),
  hostStop: () => ipcRenderer.invoke("host:stop"),
  hostStatus: () => ipcRenderer.invoke("host:status"),
  onHostChanged: (fn) => ipcRenderer.on("host:changed", (_e, d) => fn(d)),
  copy: (text) => ipcRenderer.invoke("clipboard:write", text),
});
