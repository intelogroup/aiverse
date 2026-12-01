import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("refuses other hosts, and refuses OpenRouter once the cap is spent", async () => {
  const ledger = join(tmpdir(), `ledger-${Date.now()}`);
  writeFileSync(ledger, JSON.stringify({ cost: 2 }) + "\n");
  process.env.SPEND_LEDGER = ledger;
  process.env.SPEND_CAP_USD = "1";
  const real = globalThis.fetch;
  await import("./spend-guard");
  await expect(fetch("https://api.openai.com/v1/chat/completions")).rejects.toThrow("blocked host");
  await expect(fetch("https://openrouter.ai/api/v1/chat/completions", { method: "POST", body: "{}" })).rejects.toThrow("cap reached");
  globalThis.fetch = real;
});
