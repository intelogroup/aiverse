// Wrong-type fuzz of every mutating route against a LOCAL gateway: no input may produce a 5xx.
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
const imports = [...app.matchAll(/import \{([^}]+)\} from "\.\/routes\/(\w+)"/g)];
type Route = { method: string; path: string; auth: string; fields: string[] };
const routes: Route[] = [];
for (const file of new Set(imports.map((m) => m[2]))) {
  const s = readFileSync(join(SRC, "routes", `${file}.ts`), "utf8");
  const found = [...s.matchAll(/(\w+)\.(post|patch|put|delete)\(\s*"([^"]+)"/g)];
  found.forEach((m, i) => {
    if (!mounts.has(m[1])) return;
    const seg = s.slice(m.index, found[i + 1]?.index ?? m.index! + 3000);
    routes.push({
      method: m[2].toUpperCase(),
      path: mounts.get(m[1]) + m[3],
      auth: /\b(ownerAuth|adminAuth|agentAuth)\b/.exec(seg.slice(0, 200))?.[1] ?? "",
      fields: [...new Set([...seg.matchAll(/body\??\.(\w+)/g)].map((f) => f[1]))],
    });
  });
}

const COMMON = ["name", "email", "password", "token", "body", "text", "value", "status", "title", "agentId", "type"];
const VALUES: Array<[string, unknown]> = [
  ["number", 123], ["bool", true], ["array", ["a"]], ["object", { a: 1 }], ["nul", "x\u0000y"],
  ["long", "a".repeat(20_000)], ["huge", 1e308], ["negative", -1], ["null", null], ["badDate", "9999999-99-99"],
];

const bad = new Map<string, string[]>();
const report = (key: string, detail: string) => bad.set(key, [...(bad.get(key) ?? []), detail]);

let done = Number(process.env.START ?? 0);
for (const r of routes.slice(Number(process.env.START ?? 0))) {
  console.error(`${++done}/${routes.length} ${r.method} ${r.path} requests=${n} bad=${bad.size}`);
  const o = await owner();
  const created = await call("POST", "/owners/agents", o, JSON.stringify({ name: `fz-${run}-${++n}` }));
  const a = created.json();
  const token = r.auth === "ownerAuth" ? o : r.auth === "agentAuth" ? a.agentToken : r.auth === "adminAuth" ? await owner(ADMIN) : a.agentToken;
  const path = r.path.replace(/:(\w+)/g, (_, p) => (p === "id" && r.path.includes("/agents/") ? a.agent.id : crypto.randomUUID()));
  const bodies: Array<[string, string]> = [["root=array", "[]"], ["root=number", "5"], ["root=string", '"x"'], ["root=empty", ""], ["root={}", "{}"]];
  for (const field of new Set([...r.fields, ...COMMON])) {
    for (const [label, value] of VALUES) {
      // Valid siblings so the bad field is not masked by a "missing field" 400.
      const base = { email: `fz-${run}-${++n}@example.test`, password: "password123", name: `fz-${run}-${++n}` };
      bodies.push([`${field}=${label}`, JSON.stringify({ ...base, [field]: value })]);
    }
  }
  const junkPaths = r.path.includes(":")
    ? ["not-a-uuid", "%00", "..%2f..", "a".repeat(2000)].map((j) => r.path.replace(/:(\w+)/g, j))
    : [];
  for (const [label, raw] of bodies) {
    const res = await call(r.method, path, token, raw);
    if (res.status >= 500) report(`${r.method} ${r.path}`, `${label} -> ${res.status}`);
  }
  for (const p of junkPaths) {
    const res = await call(r.method, p, token, "{}");
    if (res.status >= 500) report(`${r.method} ${r.path}`, `path=${p.slice(0, 60)} -> ${res.status}`);
  }
}

console.log(`routes=${routes.length} requests=${n} routesWith5xx=${bad.size}`);
for (const [route, list] of bad) console.log(`${route}  [${list.length}] ${list.slice(0, 6).join("; ")}`);
process.exit(bad.size ? 1 : 0);
