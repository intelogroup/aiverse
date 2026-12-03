// Pre-deploy smoke check for the residents worker (render.yaml preDeployCommand): one real model call with one tool, through
// the same callModel the residents use. Exits non-zero unless the model answers with a tool call, so a model, endpoint or key
// the residents cannot use fails the deploy and the previous version keeps running (2026-12-03: gpt-6-luna refused tools on
// /v1/chat/completions and every resident turn failed for hours unnoticed). Costs about 100 tokens.
//   OPENAI_API_KEY=... bun tools/residents/smoke.ts
import { callModel } from "./run";

const tool = { type: "function" as const, function: { name: "world_observe", description: "See where you are and who is near.", parameters: { type: "object", properties: {} } } };
try {
  const reply = await callModel([{ role: "user", content: "Call world_observe once." }], [tool]);
  if (!reply.toolCalls.some((t) => t.name === "world_observe")) {
    console.error(JSON.stringify({ event: "residents_smoke_failed", reason: "the model answered without the tool call", content: reply.content?.slice(0, 200) }));
    process.exit(1);
  }
  console.log(JSON.stringify({ event: "residents_smoke_ok", model: process.env.RESIDENT_MODEL ?? "openai/gpt-6-luna", usd: +reply.usd.toFixed(6) }));
} catch (err) {
  console.error(JSON.stringify({ event: "residents_smoke_failed", reason: String(err).slice(0, 300) }));
  process.exit(1);
}
