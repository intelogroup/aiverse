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
  test("only fullscreen in step 1; microphone, camera, geolocation, notifications denied", () => {
    expect(sec.isPermissionGranted("fullscreen")).toBe(true);
    for (const p of ["media", "audioCapture", "videoCapture", "geolocation", "notifications", "clipboard-read"])
      expect(sec.isPermissionGranted(p)).toBe(false);
  });
});
