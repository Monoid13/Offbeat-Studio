// Bridge between the page and the operating system (runs with contextIsolation + sandbox).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('consonanceDesktop', {
  // Ask the OS for microphone permission (shows the macOS prompt the first time).
  requestMicrophone: () => ipcRenderer.invoke('mic:request'),
});
