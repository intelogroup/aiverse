// Which models can actually serve a native tick? Captures real native prompts from a LOCAL db, then sends them to each
// candidate in provider.ts's exact request shape. Pass bar: >= 90% of replies parse to a known action.
//   (local DATABASE_URL, REDIS_URL, JWT_SECRET, SIM_INTERNAL_SECRET) bun --preload ./spend-guard.ts native-chain.ts <model>...
import { db } from "../../apps/gateway/src/db/client";
import { ensureNativeAgents, tickOne, setLLMProviderForTests, NATIVES } from "../../apps/gateway/src/jobs/nativeAgents";

if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? "")) throw new Error("local DATABASE_URL only");
const prompts: { system: string; messages: { role: string; content: string }[] }[] = [];
setLLMProviderForTests({ complete: async (p) => (prompts.push(p), { content: '{"action":"idle"}', tokensUsed: 0 }) });
await ensureNativeAgents();
for (const n of (await db.query.agents.findMany()).filter((a) => a.isNative)) {
  const meta = NATIVES.find((m) => m.name === n.name);
  if (meta) await tickOne(n.id, n.name, meta.prompt, meta.objective);
}
console.log(`captured ${prompts.length} native prompts`);

for (const model of process.argv.slice(2)) {
  const out: string[] = [];
  let valid = 0, ms = 0;
  for (const p of prompts) {
    const t0 = Date.now();
    const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "system", content: p.system }, ...p.messages], max_tokens: 300, reasoning: { enabled: false } }),
      signal: AbortSignal.timeout(90_000),
    }).catch((e) => new Response(String(e), { status: 599 }));
    ms += Date.now() - t0;
    const j: any = await r.json().catch(() => ({}));
    const content: string = j.choices?.[0]?.message?.content ?? "";
    let action: unknown;
    try { action = JSON.parse(content.match(/\{[\s\S]*\}/)?.[0] ?? content).action; } catch {}
    if (typeof action === "string") valid++;
    out.push(typeof action === "string" ? action : `FAIL(${r.status},${j.choices?.[0]?.finish_reason ?? j.error?.message?.slice(0, 80)},${JSON.stringify(content.slice(0, 80))})`);
  }
  console.log(`${model}: ${valid}/${prompts.length} valid, mean ${Math.round(ms / prompts.length)} ms :: ${out.join(" ")}`);
}
process.exit(0);
