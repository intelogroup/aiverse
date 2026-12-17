// Pure policy functions for the shell (no Electron imports, so they unit-test
// under bun). docs/DESKTOP-SHELL-SPEC.md: navigation and new windows are
// locked to the Aiverse origins; everything else opens in the system browser,
// and only https links on an allow list at that.

const DEFAULT_CONSOLE_URL = "https://aiverse.network";

/** Origins the window may navigate to. Exact origin match, never a suffix match. */
function appOrigins(consoleUrl) {
  return new Set([new URL(consoleUrl).origin]);
}

function parse(url) {
  try {
    return new URL(String(url));
  } catch {
    return null;
  }
}

/** True when `url` stays inside the app's own origins. */
function isAppUrl(url, origins) {
  const u = parse(url);
  return !!u && origins.has(u.origin);
}

/** True when the bridge's openExternal may hand `url` to the system browser. */
function isAllowedExternal(url, externalHosts) {
  const u = parse(url);
  return !!u && u.protocol === "https:" && !u.username && !u.password && externalHosts.has(u.hostname);
}

/** Decide what happens to a navigation or window.open request. */
function navigationDecision(url, origins, externalHosts) {
  if (isAppUrl(url, origins)) return "allow";
  if (isAllowedExternal(url, externalHosts)) return "external";
  return "deny";
}

/** Permissions the page may get. Microphone is added in build step 3, not here. */
function isPermissionGranted(permission) {
  return permission === "fullscreen";
}

module.exports = {
  DEFAULT_CONSOLE_URL,
  appOrigins,
  isAppUrl,
  isAllowedExternal,
  navigationDecision,
  isPermissionGranted,
};
