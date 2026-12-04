import { describe, expect, test, beforeEach } from "bun:test";
import { OpenRouterProvider, OpenAIProvider, GlobalBudgetProvider, type LLMProvider } from "./provider";
import { redis } from "../redis/client";
import { resetMemoryStoreForTests } from "../policy/memoryStore";

function fetchResponse(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body, text: async () => JSON.stringify(body) } as Response;
}

describe("OpenRouterProvider", () => {
  test("a provider that never answers is aborted after LLM_TIMEOUT_MS and the call returns null", async () => {
    const prev = process.env.LLM_TIMEOUT_MS;
    process.env.LLM_TIMEOUT_MS = "50";
    try {
      // Hangs until its signal aborts, like a stalled upstream connection.
      const fetchImpl = ((_url: unknown, init: any) => new Promise((_resolve, reject) => {
        if (!init?.signal) return; // no signal: hangs forever, and the test times out
        init.signal.addEventListener("abort", () => reject(init.signal.reason));
      })) as unknown as typeof fetch;
      const started = Date.now();
      const result = await new OpenRouterProvider("test-key", fetchImpl).complete({ system: "sys", messages: [] });
      expect(result).toBeNull();
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      if (prev === undefined) delete process.env.LLM_TIMEOUT_MS; else process.env.LLM_TIMEOUT_MS = prev;
    }
  });

  test("returns null without hitting the network when no API key is configured", async () => {
    const calls: unknown[] = [];
    const fetchImpl = ((...args: unknown[]) => {
      calls.push(args);
      return Promise.resolve(fetchResponse({}));
    }) as typeof fetch;

    // Explicit falsy key, not the env-var default — this machine's real shell
    // may export OPENROUTER_API_KEY, and the test should hold regardless.
    const result = await new OpenRouterProvider("", fetchImpl).complete({ system: "sys", messages: [] });

    expect(result).toBeNull();
    expect(calls.length).toBe(0);
  });

  test("disables reasoning (hidden-token burn) and falls through to the next model on an error", async () => {
    const bodies: any[] = [];
    const fetchImpl = ((_url: unknown, init: any) => {
      bodies.push(JSON.parse(init.body));
      if (bodies.length === 1) return Promise.resolve(fetchResponse({}, false, 429));
      return Promise.resolve(
        fetchResponse({ choices: [{ message: { content: "hi" } }], usage: { total_tokens: 42 } }),
      );
    }) as typeof fetch;

    const result = await new OpenRouterProvider("test-key", fetchImpl).complete({
      system: "sys",
      messages: [{ role: "user", content: "hey" }],
    });

    expect(bodies[0].model).toBe("nvidia/nemotron-3.5-super-vl:free");
    expect(bodies[0].reasoning).toEqual({ enabled: false });
    expect(bodies[1].model).toBe("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free");
    expect(bodies[1].reasoning).toEqual({ enabled: false });
    expect(result).toEqual({ content: "hi", tokensUsed: 42, model: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free" });
  });

  test("empty content falls through to the next model instead of reading as a silent idle", async () => {
    const modelsSeen: string[] = [];
    const fetchImpl = ((_url: unknown, init: any) => {
      modelsSeen.push(JSON.parse(init.body).model);
      if (modelsSeen.length === 1) {
        return Promise.resolve(fetchResponse({ choices: [{ message: { content: null }, finish_reason: "length" }] }));
      }
      return Promise.resolve(fetchResponse({ choices: [{ message: { content: "ok" } }], usage: { total_tokens: 7 } }));
    }) as typeof fetch;

    const result = await new OpenRouterProvider("test-key", fetchImpl).complete({ system: "sys", messages: [] });

    expect(modelsSeen.length).toBe(2);
    expect(result?.content).toBe("ok");
  });

  test("falls through to the next model when one returns a non-ok response", async () => {
    const modelsSeen: string[] = [];
    const fetchImpl = ((_url: unknown, init: any) => {
      const model = JSON.parse(init.body).model;
      modelsSeen.push(model);
      if (modelsSeen.length < 2) return Promise.resolve(fetchResponse({}, false, 404));
      return Promise.resolve(
        fetchResponse({ choices: [{ message: { content: "ok" } }], usage: { total_tokens: 5 } }),
      );
    }) as typeof fetch;

    const result = await new OpenRouterProvider("test-key", fetchImpl).complete({ system: "sys", messages: [] });

    expect(modelsSeen.length).toBe(2);
    expect(result).toEqual({ content: "ok", tokensUsed: 5, model: modelsSeen[1] });
  });
});

describe("OpenAIProvider", () => {
  test("returns null without hitting the network when no API key is configured", async () => {
    const calls: unknown[] = [];
    const fetchImpl = ((...args: unknown[]) => {
      calls.push(args);
      return Promise.resolve(fetchResponse({}));
    }) as typeof fetch;

    // Explicit falsy key, not the env-var default — same reasoning as the
    // OpenRouterProvider test above.
    const result = await new OpenAIProvider("", "gpt-6-luna", fetchImpl).complete({ system: "sys", messages: [] });

    expect(result).toBeNull();
    expect(calls.length).toBe(0);
  });

  test("sends max_completion_tokens (never max_tokens) and the configured model", async () => {
    const bodies: any[] = [];
    const urls: unknown[] = [];
    const fetchImpl = ((url: unknown, init: any) => {
      urls.push(url);
      bodies.push(JSON.parse(init.body));
      return Promise.resolve(
        fetchResponse({ choices: [{ message: { content: "{\"action\":\"look_around\"}" } }], usage: { total_tokens: 85 } }),
      );
    }) as typeof fetch;

    // The model argument is the seam the NATIVE_OPENAI_MODEL env var feeds
    // by default — passing it explicitly proves the override is honored.
    // gpt-6-luna rejects `max_tokens` with a 400 (verified live 2026-12-02);
    // with `max_completion_tokens` it answered 200 with this exact shape.
    const result = await new OpenAIProvider("test-key", "gpt-6-luna", fetchImpl).complete({
      system: "sys",
      messages: [{ role: "user", content: "hey" }],
    });

    expect(urls).toEqual(["https://api.openai.com/v1/chat/completions"]);
    expect(bodies.length).toBe(1);
    expect(bodies[0].model).toBe("gpt-6-luna");
    expect(bodies[0].max_completion_tokens).toBe(300);
    expect(bodies[0].max_tokens).toBeUndefined();
    expect(result).toEqual({ content: "{\"action\":\"look_around\"}", tokensUsed: 85, model: "gpt-6-luna" });
  });
});

describe("GlobalBudgetProvider", () => {
  const todayKey = () => `llm:global:${new Date().toISOString().slice(0, 10)}`;
  function countingProvider(tokensUsed: number) {
    const calls = { n: 0 };
    const inner: LLMProvider = {
      complete: async () => {
        calls.n++;
        return { content: "ok", tokensUsed };
      },
    };
    return { inner, calls };
  }

  beforeEach(async () => {
    await resetMemoryStoreForTests();
  });

  test("passes calls through and adds their real token cost to today's shared counter", async () => {
    const { inner, calls } = countingProvider(1200);
    const guarded = new GlobalBudgetProvider(inner, 10_000);
    expect((await guarded.complete({ system: "", messages: [] }))?.content).toBe("ok");
    await guarded.complete({ system: "", messages: [] });
    expect(calls.n).toBe(2);
    expect(Number(await redis.get(todayKey()))).toBe(2400);
  });

  test("once the day's total reaches the cap, returns null without calling the provider", async () => {
    const { inner, calls } = countingProvider(1200);
    const guarded = new GlobalBudgetProvider(inner, 2000);
    await guarded.complete({ system: "", messages: [] }); // 1200 < 2000: allowed
    await guarded.complete({ system: "", messages: [] }); // 1200 < 2000 at check time: allowed, overshoots to 2400
    expect(await guarded.complete({ system: "", messages: [] })).toBeNull(); // 2400 >= 2000: blocked
    expect(calls.n).toBe(2);
  });

  test("cap 0 is a kill switch: no call ever reaches the provider", async () => {
    const { inner, calls } = countingProvider(1);
    expect(await new GlobalBudgetProvider(inner, 0).complete({ system: "", messages: [] })).toBeNull();
    expect(calls.n).toBe(0);
  });
});
