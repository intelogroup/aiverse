// Hostile path and query values on every GET route of a LOCAL gateway: no input may produce a 5xx.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const GW = process.env.GW ?? "http://localhost:4310";
if (!/^http:\/\/(localhost|127\.0\.0\.1):/.test(GW)) throw new Error("local gateway only");
const SRC = join(import.meta.dir, "../../apps/gateway/src");
const ADMIN = "admin-eval@example.test";
const run = Math.random().toString(36).slice(2, 8);
let n = 0;

async function call(method: string, path: string, token?: string, raw?: string) {
  n++;
  const res = await fetch(GW + path, {
    method,
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: method === "GET" ? undefined : raw,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  return { status: res.status, text, json: () => JSON.parse(text) };
}

async function owner(email = `fuzz-${run}-${++n}@example.test`) {
  const r = await call("POST", "/owners/register", undefined, JSON.stringify({ email, password: "password123" }));
  if (r.status === 201) return r.json().token as string;
  return (await call("POST", "/owners/login", undefined, JSON.stringify({ email, password: "password123" }))).json().token as string;
}

const app = readFileSync(join(SRC, "app.ts"), "utf8");
const mounts = new Map([...app.matchAll(/app\.route\("([^"]*)",\s*(\w+)\)/g)].map((m) => [m[2], m[1].replace(/\/$/, "")]));
const imports = [...app.matchAll(/import \{([^}]+)\} from "\.\/routes\/([\w.]+)"/g)];
type Route = { path: string; queries: string[] };
const routes: Route[] = [];
for (const file of new Set(imports.flatMap((m) => m[2]))) {
  const s = readFileSync(join(SRC, "routes", `${file}.ts`), "utf8");
  const found = [...s.matchAll(/(\w+)\.(get|post|patch|put|delete)\(\s*"([^"]*)"/g)];
  found.forEach((m, i) => {
    if (m[2] !== "get" || !mounts.has(m[1])) return;
    const seg = s.slice(m.index, found[i + 1]?.index ?? m.index! + 3000);
    routes.push({ path: mounts.get(m[1]) + m[3], queries: [...new Set([...seg.matchAll(/req\.query\("(\w+)"\)/g)].map((q) => q[1]))] });
  });
}

const VALUES = ["abc", "00000000-0000-0000-0000-000000000000", "%00", "-1", "0", "1e309", "99999999999999999999", "NaN", "%27%22%3B--", "%FF", "2026-13-45", "a".repeat(2000), "", "%25", "true", "[]"];

const ownerToken = await owner();
const admin = await owner(ADMIN);
const agent = JSON.parse((await call("POST", "/owners/agents", ownerToken, JSON.stringify({ name: `get-${run}` }))).text);
const auths: Array<[string, string | undefined]> = [["none", undefined], ["owner", ownerToken], ["agent", agent.agentToken], ["admin", admin]];

const bad = new Map<string, string>();
let requests = 0;
for (const [i, r] of routes.entries()) {
  if (i < Number(process.env.START ?? 0)) continue;
  process.stderr.write(`${i + 1}/${routes.length} GET ${r.path} requests=${requests} bad=${bad.size} t=${Math.round(performance.now() / 1000)}s\n`);
  const urls: string[] = [];
  const base = r.path.replace(/:\w+(\{[^}]*\})?/g, agent.agent.id);
  for (const v of VALUES) {
    if (/:\w+/.test(r.path) && v) urls.push(r.path.replace(/:\w+(\{[^}]*\})?/g, v));
    for (const q of [...new Set([...r.queries, "limit", "cursor", "before"])]) urls.push(`${base}?${q}=${v}`);
  }
  for (const url of urls) {
    for (const [who, token] of auths) {
      requests++;
      try {
        const ctl = await fetch(GW + url, { headers: { "x-forwarded-for": `10.${(requests >> 16) & 255}.${(requests >> 8) & 255}.${requests & 255}`, ...(token ? { authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(5000) });
        if (ctl.status >= 500) bad.set(r.path, bad.get(r.path) ?? `${who} ${url.slice(0, 140)} -> ${ctl.status}`);
        await ctl.body?.cancel(); // streams never end on their own
      } catch (e) {
        if ((e as Error).name !== "TimeoutError") bad.set(r.path, bad.get(r.path) ?? `${who} ${url.slice(0, 140)} -> ${(e as Error).message.slice(0, 80)}`);
      }
    }
  }
}
console.log(`routes=${routes.length} requests=${requests} routesWith5xx=${bad.size}`);
for (const [p, why] of bad) console.log(`GET ${p}  ${why}`);
process.exit(bad.size ? 1 : 0);
