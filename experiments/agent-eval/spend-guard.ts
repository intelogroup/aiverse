// Preload (bun --preload) for any live-model run: meters every OpenRouter call into a ledger,
// refuses calls once SPEND_CAP_USD is reached, and blocks every other non-local host.
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const LEDGER = process.env.SPEND_LEDGER ?? "";
const CAP = Number(process.env.SPEND_CAP_USD);
if (!LEDGER || !(CAP > 0)) throw new Error("spend guard needs SPEND_LEDGER and SPEND_CAP_USD");

export const spent = () =>
  existsSync(LEDGER) ? readFileSync(LEDGER, "utf8").split("\n").filter(Boolean).reduce((s, l) => s + JSON.parse(l).cost, 0) : 0;

const real = globalThis.fetch;
globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "localhost" || url.hostname === "127.0.0.1") return real(input, init);
  if (url.hostname !== "openrouter.ai") throw new Error(`spend guard: blocked host ${url.hostname}`);
  if (spent() >= CAP) throw new Error("spend guard: cap reached");
  const body = JSON.parse(String(init?.body));
  const t0 = Date.now();
  const res = await real(input, { ...init, body: JSON.stringify({ ...body, usage: { include: true } }) });
  const data: any = await res.clone().json().catch(() => null);
  // A successful call with no reported cost is booked high, never as free.
  const cost = data?.usage?.cost ?? (res.ok ? 0.01 : 0);
  appendFileSync(LEDGER, JSON.stringify({ model: body.model, cost, in: data?.usage?.prompt_tokens, out: data?.usage?.completion_tokens, ms: Date.now() - t0, status: res.status }) + "\n");
  return res;
}, { preconnect: real.preconnect }) as typeof fetch;
