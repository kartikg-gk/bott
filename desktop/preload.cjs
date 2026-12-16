// What the app's pages may ask of it: the server's state, to try again, the log, and to sign the
// window in again when its session has run out.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("bott", {
  onState: (listener) => ipcRenderer.on("state", (_event, state) => listener(state)),
  retry: () => ipcRenderer.send("retry"),
  showLog: () => ipcRenderer.send("log"),
  signIn: () => ipcRenderer.send("sign-in"),
});
