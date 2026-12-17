import { describe, expect, test } from "bun:test";
import sec from "./security.js";

const origins = sec.appOrigins("https://aiverse.network");
const ext = new Set(["aiverse.network", "api.aiverse.network"]);

describe("navigationDecision", () => {
  test("same origin is allowed", () => {
    expect(sec.navigationDecision("https://aiverse.network/lobby?x=1", origins, ext)).toBe("allow");
  });
  test("lookalike and subdomain origins are denied", () => {
    for (const u of [
      "https://aiverse.network.evil.com/",
      "https://evil.com/aiverse.network",
      "https://sub.aiverse.network/",
      "http://aiverse.network/",
      "https://aiverse.network:8443/",
      "https://aiverse.network@evil.com/",
    ]) expect(sec.navigationDecision(u, origins, ext)).not.toBe("allow");
  });
  test("api host is external, not in-app", () => {
    expect(sec.navigationDecision("https://api.aiverse.network/docs", origins, ext)).toBe("external");
  });
  test("non-https schemes and garbage are denied", () => {
    for (const u of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "ftp://aiverse.network/", "not a url", ""])
      expect(sec.navigationDecision(u, origins, ext)).toBe("deny");
  });
  test("external links with credentials are denied", () => {
    expect(sec.isAllowedExternal("https://user:pw@api.aiverse.network/", ext)).toBe(false);
  });
});

describe("isPermissionGranted", () => {
  const app = "https://aiverse.network/";
  test("fullscreen on the app origin only", () => {
    expect(sec.isPermissionGranted("fullscreen", { url: app }, origins)).toBe(true);
    expect(sec.isPermissionGranted("fullscreen", { url: "https://evil.com/" }, origins)).toBe(false);
  });
  test("microphone: audio only, app origin only", () => {
    expect(sec.isPermissionGranted("media", { url: app, mediaTypes: ["audio"] }, origins)).toBe(true);
    for (const mediaTypes of [["video"], ["audio", "video"], [], undefined])
      expect(sec.isPermissionGranted("media", { url: app, mediaTypes }, origins)).toBe(false);
    expect(sec.isPermissionGranted("media", { url: "https://evil.com/", mediaTypes: ["audio"] }, origins)).toBe(false);
    expect(sec.isPermissionGranted("media", { mediaTypes: ["audio"] }, origins)).toBe(false);
  });
  test("everything else denied, and no context denies", () => {
    for (const p of ["geolocation", "notifications", "clipboard-read", "display-capture", "midi"])
      expect(sec.isPermissionGranted(p, { url: app }, origins)).toBe(false);
    expect(sec.isPermissionGranted("fullscreen", undefined, origins)).toBe(false);
  });
});
