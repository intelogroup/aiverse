// Preload bridge. Sandboxed preloads cannot require local files, so this stays
// one self-contained file. Build steps 1-2 expose `platform`, `appVersion` and
// `signOut` (clears the app's session partition); its presence is the signal the console uses to show the lobby.
const { contextBridge, ipcRenderer } = require("electron");

// appVersion arrives as a process argument, not through IPC: no handler to attack.
const arg = process.argv.find((a) => a.startsWith("--aiverse-app-version="));
const appVersion = arg ? arg.slice("--aiverse-app-version=".length) : "0.0.0";

contextBridge.exposeInMainWorld(
  "aiverseDesktop",
  Object.freeze({
    platform: process.platform,
    appVersion,
    // Resolves true once the partition's storage is wiped. No argument: the page cannot steer it.
    signOut: () => ipcRenderer.invoke("aiverse:sign-out").then((r) => r === true),
  }),
);
