// Runs inside the Electron main process only when AIVERSE_DESKTOP_SMOKE is set.
// Prints one line "SMOKE {json}" with what the page can see, then exits.
exports.run = (win, app) => {
  const wc = win.webContents;
  wc.once("did-finish-load", async () => {
    try {
      if (process.env.AIVERSE_DESKTOP_SHOT) {
        await new Promise((r) => setTimeout(r, 4000));
        require("node:fs").writeFileSync(process.env.AIVERSE_DESKTOP_SHOT, (await wc.capturePage()).toPNG());
      }
      const facts = await wc.executeJavaScript(`({
        bridge: typeof window.aiverseDesktop,
        platform: window.aiverseDesktop && window.aiverseDesktop.platform,
        appVersion: window.aiverseDesktop && window.aiverseDesktop.appVersion,
        keys: window.aiverseDesktop ? Object.keys(window.aiverseDesktop).sort() : [],
        frozen: window.aiverseDesktop ? Object.isFrozen(window.aiverseDesktop) : null,
        require: typeof require,
        process: typeof process,
        title: document.title,
      })`);
      facts.signOut = await wc.executeJavaScript(`(async () => {
        localStorage.setItem("aiverse_owner_token", "t"); document.cookie = "k=v; path=/";
        const had = localStorage.getItem("aiverse_owner_token") === "t" && document.cookie.includes("k=v");
        const ok = await window.aiverseDesktop.signOut();
        return { had, ok, tokenAfter: localStorage.getItem("aiverse_owner_token"), cookieAfter: document.cookie };
      })()`);
      facts.camera = await wc.executeJavaScript(`navigator.mediaDevices.getUserMedia({ video: true }).then(() => "granted", (e) => e.name)`);
      facts.screen = await wc.executeJavaScript(`navigator.mediaDevices.getDisplayMedia({ video: true }).then(() => "granted", (e) => e.name)`);
      const before = wc.getURL();
      await wc.executeJavaScript(`location.href = "http://evil.invalid/"; 0`);
      await new Promise((r) => setTimeout(r, 1500));
      facts.urlBefore = before;
      facts.urlAfterEvilNav = wc.getURL();
      facts.windowCount = require("electron").BrowserWindow.getAllWindows().length;
      await wc.executeJavaScript(`window.open("http://evil.invalid/"); 0`);
      await new Promise((r) => setTimeout(r, 500));
      facts.windowCountAfterOpen = require("electron").BrowserWindow.getAllWindows().length;
      console.log("SMOKE " + JSON.stringify(facts));
      app.exit(0);
    } catch (e) {
      console.log("SMOKE_FAIL " + e.message);
      app.exit(1);
    }
  });
};
