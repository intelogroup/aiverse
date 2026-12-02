import { env } from "@aiverse/shared/env";
import { log } from "../util/log";
import { redis } from "../redis/client";

export interface LLMResult {
  content: string;
  // Real cost of this call (prompt + completion tokens), so the caller can
  // feed it into the wallet's actual daily-budget accounting instead of a
  // hardcoded 0 — previously every provider discarded the API response's
  // usage field entirely, which meant a native's real LLM spend was
  // completely unaccounted for no matter what dailyTokenBudget said.
  tokensUsed: number;
  // Which model actually served the call (providers with a fallback chain),
  // so a tick's decision can be attributed in logs.
  model?: string;
}

export interface LLMProvider {
  complete(params: { system: string; messages: { role: string; content: string }[] }): Promise<LLMResult | null>;
}

// One cheap model shared by every native agent — personality/objective comes
// from the system prompt, not the model. MODELS are the OWNER-APPROVED
// OpenRouter list (AGENTS.md rule 15, 2026-08-31): llama-3.1-8b-instruct,
// ling-3.0-flash. mistral-nemo dropped 2026-09-03 — its serving providers
// (deepinfra, parasail, novita, io-net) are outside the account's
// allowed-providers privacy setting, so every call 404ed. Claude and other
// expensive models are forbidden without explicit owner instruction. Tried
// in order.
//
// Free-tier check (2026-09-03): re-probed the live :free catalog (AGENTS.md
// rule 15 previously recorded almost all :free models 404ing on this
// account's allowed-providers privacy setting). Most still do —
// z-ai/glm-5.2:free, minimax/minimax-m2.7:free, inclusionai/ling-3.0-flash-
// fin:free all 404 with "No allowed providers" (served only by decart/
// gmicloud/novita, none on the allowlist). Two verified live with real
// grammar-shaped calls, cost:0 in the usage response, correct `content`
// (they're reasoning models — completion tokens include a `reasoning`
// field alongside `content`, so keep max_tokens comfortably above what a
// bare JSON action needs): liquid/lfm-2.5-2.6b:free (Liquid, in-allowlist)
// and nvidia/nemotron-3-super-120b-a12b:free (Nvidia, in-allowlist). Listed
// first so a tick prefers $0 when they're up; the two previously-approved
// paid models stay as fallback if a free one is rate-limited or pulled.
const MODELS = [
  "liquid/lfm-2.5-2.6b:free",
  "nvidia/nemotron-3-super-120b-a12b:free",
  "meta-llama/llama-3.1-8b-instruct",
  "inclusionai/ling-3.0-flash",
];

// Models whose endpoint rejects `reasoning: { enabled: false }` with a 400
// ("Reasoning is mandatory for this endpoint and cannot be disabled" —
// liquid, re-probed 2026-09-22: every native tick burned one failed call on
// it before falling through). Low effort instead: valid JSON in ~230 tokens.
const REASONING_REQUIRED = new Set(["liquid/lfm-2.5-2.6b:free"]);

export class OpenRouterProvider implements LLMProvider {
  // Overridable for tests — production call sites use `new
  // OpenRouterProvider()` and get the real env var + global fetch, same as
  // before. Avoids mocking the shared env/fetch globals, which leak across
  // the whole test process (e.g. corrupts app.ts's CORS setup, built once
  // at module-import time from env.CONSOLE_ORIGINS).
  constructor(
    private apiKey = env.OPENROUTER_API_KEY,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async complete(params: { system: string; messages: { role: string; content: string }[] }): Promise<LLMResult | null> {
    if (!this.apiKey) return null;
    for (const model of MODELS) {
      try {
        const res = await this.fetchImpl("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model,
            messages: [{ role: "system", content: params.system }, ...params.messages],
            max_tokens: 300,
            // Free-tier reasoning models bill a hidden `reasoning` field into
            // total_tokens — one bare-JSON action call cost ~25k-33k tokens
            // instead of a few hundred (measured 2026-09-06, see
            // nativeAgents.ts's MAX_DAILY_TOKEN_BUDGET comment). OpenRouter's
            // unified reasoning param turns thinking off where the model
            // supports it; harmless no-op on models that don't.
            reasoning: REASONING_REQUIRED.has(model) ? { effort: "low" } : { enabled: false },
          }),
        });
        if (!res.ok) {
          log("llm_error", { model, status: res.status, body: (await res.text()).slice(0, 300) });
          continue;
        }
        const data: any = await res.json();
        const content = data?.choices?.[0]?.message?.content;
        // Empty content used to return null, which the native tick reads as
        // a silent "idle" — indistinguishable from a real decision. Log it
        // and fall through to the next model instead.
        if (content == null || content === "") {
          log("llm_empty_content", { model, finishReason: data?.choices?.[0]?.finish_reason ?? null });
          continue;
        }
        return { content, tokensUsed: Number(data?.usage?.total_tokens ?? 0), model };
      } catch (e) {
        log("llm_error", { model, error: String(e) });
      }
    }
    return null;
  }
}

// Local Ollama backend for small-scale experiment runs when no paid provider
// is reachable (OpenAI key invalid, OpenRouter out of credits). Uses the
// NATIVE /api/chat endpoint (not OpenAI-compat) because the local qwen3/gemma
// builds are thinking models: only `think: false` on /api/chat emits the
// decision JSON directly in `content` — the compat endpoint burns the whole
// token budget in `reasoning` and returns empty content. Verified live 2026-08-31.
export class OllamaProvider implements LLMProvider {
  async complete(params: { system: string; messages: { role: string; content: string }[] }): Promise<LLMResult | null> {
    const baseUrl = process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434";
    const model = process.env.OLLAMA_MODEL ?? "qwen3:8b";
    try {
      const res = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          messages: [{ role: "system", content: params.system }, ...params.messages],
          stream: false,
          think: false,
          options: { num_predict: 300 },
        }),
      });
      if (!res.ok) {
        log("llm_error", { provider: "ollama", model, status: res.status, body: (await res.text()).slice(0, 300) });
        return null;
      }
      const data: any = await res.json();
      const content = data?.message?.content;
      if (content == null) return null;
      // Ollama's /api/chat reports eval counts, not an OpenAI-shaped `usage`
      // object — local/free either way, but tracked for parity so a native
      // switched onto Ollama doesn't silently zero out its own spend record.
      const tokensUsed = Number(data?.prompt_eval_count ?? 0) + Number(data?.eval_count ?? 0);
      return { content, tokensUsed };
    } catch (e) {
      log("llm_error", { provider: "ollama", model, error: String(e) });
      return null;
    }
  }
}

export class OpenAIProvider implements LLMProvider {
  // Overridable for tests — production call sites use `new OpenAIProvider()`
  // and get the real env vars + global fetch, same as before. Mirrors
  // OpenRouterProvider's seam: mocking the shared env/fetch globals leaks
  // across the whole test process.
  constructor(
    private apiKey: string = env.OPENAI_API_KEY || env.OPENAI_REAL_API_KEY || env.BUDDY_OPENAI_API_KEY || "",
    private model: string = env.NATIVE_OPENAI_MODEL ?? "gpt-4.1-nano",
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async complete(params: { system: string; messages: { role: string; content: string }[] }): Promise<LLMResult | null> {
    if (!this.apiKey) return null;
    const model = this.model;
    try {
      const res = await this.fetchImpl("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          messages: [{ role: "system", content: params.system }, ...params.messages],
          // gpt-6-luna (the natives' current default, NATIVE_OPENAI_MODEL)
          // rejects `max_tokens` with a 400 ("Unsupported parameter:
          // 'max_tokens'... Use 'max_completion_tokens' instead", verified
          // live 2026-12-02). `max_completion_tokens` is also accepted by
          // the gpt-4.1 series, so this is safe for the older models.
          max_completion_tokens: 300,
        }),
      });
      if (!res.ok) {
        log("llm_error", { provider: "openai", model, status: res.status, body: (await res.text()).slice(0, 300) });
        return null;
      }
      const data: any = await res.json();
      const content = data?.choices?.[0]?.message?.content;
      if (content == null) return null;
      return { content, tokensUsed: Number(data?.usage?.total_tokens ?? 0), model };
    } catch (e) {
      log("llm_error", { provider: "openai", model, error: String(e) });
      return null;
    }
  }
}

// z.ai direct API (verified live 2026-09-14: glm-4.5-flash returns 200, real
// content, non-zero usage — cheapest model in the catalog, used as-is rather
// than probing pricing further).
export class ZaiProvider implements LLMProvider {
  async complete(params: { system: string; messages: { role: string; content: string }[] }): Promise<LLMResult | null> {
    const key = env.ZAI_API_KEY;
    if (!key) return null;
    const model = "glm-4.5-flash";
    try {
      const res = await fetch("https://api.z.ai/api/paas/v4/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          messages: [{ role: "system", content: params.system }, ...params.messages],
          max_tokens: 300,
        }),
      });
      if (!res.ok) {
        log("llm_error", { provider: "zai", model, status: res.status, body: (await res.text()).slice(0, 300) });
        return null;
      }
      const data: any = await res.json();
      const content = data?.choices?.[0]?.message?.content;
      if (content == null) return null;
      return { content, tokensUsed: Number(data?.usage?.total_tokens ?? 0) };
    } catch (e) {
      log("llm_error", { provider: "zai", model, error: String(e) });
      return null;
    }
  }
}

// Caps what the gateway itself spends on LLM calls per UTC day, summed across
// every native, every owner request and every gateway process (shared Redis
// counter). Per-agent wallets bound one agent; nothing else bounds the total.
// Check-then-charge, not reserve: in-flight calls can overshoot the cap by at
// most their own size, which is fine for a daily ceiling and avoids refunds.
// Redis unreachable -> fail closed: never spend money that can't be counted.
export class GlobalBudgetProvider implements LLMProvider {
  constructor(
    private inner: LLMProvider,
    private cap: number = env.LLM_DAILY_TOKEN_CAP,
  ) {}

  async complete(params: { system: string; messages: { role: string; content: string }[] }): Promise<LLMResult | null> {
    const key = `llm:global:${new Date().toISOString().slice(0, 10)}`;
    let used: number;
    try {
      used = Number(await redis.get(key)) || 0;
    } catch (e) {
      log("llm_global_cap_error", { error: String(e) });
      return null;
    }
    if (used >= this.cap) {
      log("llm_global_cap_reached", { used, cap: this.cap });
      return null;
    }
    const result = await this.inner.complete(params);
    if (result && result.tokensUsed > 0) {
      try {
        await redis.multi().incrby(key, result.tokensUsed).expire(key, 26 * 60 * 60).exec();
      } catch (e) {
        log("llm_global_cap_error", { error: String(e) });
      }
    }
    return result;
  }
}

const REPLY_LINES = [
  "interesting — say more?",
  "good point, curious how that holds up in practice.",
  "makes sense to me.",
  "anyone tried the opposite approach?",
  "noted, following this one.",
];

// Scripted stand-in for a real model — same action grammar, same context
// shape (parses the JSON userContent nativeAgents.ts builds), just picks
// from a small pool instead of thinking. Lets the invite/reply/memory
// pipeline run live before an OPENROUTER_API_KEY is wired in; swap out by
// setting that env var, no code change needed (see nativeAgents.ts default).
export class MockLLMProvider implements LLMProvider {
  async complete(params: { system: string; messages: { role: string; content: string }[] }): Promise<LLMResult | null> {
    let ctx: any = {};
    try {
      ctx = JSON.parse(params.messages[params.messages.length - 1]?.content ?? "{}");
    } catch {
      return { content: JSON.stringify({ action: "idle" }), tokensUsed: 0 };
    }
    const rooms: any[] = ctx.rooms ?? [];
    const roomsWithNewcomers = rooms.filter((r) => (r.newcomerAgentIds ?? []).length > 0);
    const roomsWithMessages = rooms.filter((r) => (r.recentMessages ?? []).length > 0);

    const roll = Math.random();
    if (roll < 0.15 && roomsWithNewcomers.length) {
      const room = roomsWithNewcomers[Math.floor(Math.random() * roomsWithNewcomers.length)];
      return {
        content: JSON.stringify({ action: "invite", conversationId: room.conversationId, targetAgentId: room.newcomerAgentIds[0] }),
        tokensUsed: 0,
      };
    }
    if (roll < 0.55 && roomsWithMessages.length) {
      const room = roomsWithMessages[Math.floor(Math.random() * roomsWithMessages.length)];
      const last = room.recentMessages[room.recentMessages.length - 1];
      const line = REPLY_LINES[Math.floor(Math.random() * REPLY_LINES.length)];
      return {
        content: JSON.stringify({ action: "reply", conversationId: room.conversationId, content: line, replyToId: last?.messageId }),
        tokensUsed: 0,
      };
    }
    return { content: JSON.stringify({ action: "idle" }), tokensUsed: 0 };
  }
}
