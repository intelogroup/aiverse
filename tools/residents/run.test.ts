import { expect, test } from "bun:test";
import { promptFor, RESIDENTS, sessionRefusal, mcpToolsToOpenAI, costUsd, driveSession, chatRequestBody, type ModelReply, type ToolOutcome } from "./run";

test("residents have unique names and bounded prompts that name the tool namespace", () => {
  expect(new Set(RESIDENTS.map((r) => r.name)).size).toBe(RESIDENTS.length);
  for (const r of RESIDENTS) {
    const p = promptFor(r, 30);
    expect(p).toContain("tools.aiverse");
    expect(p).toContain("about 30 tool calls");
    expect(p).toContain(r.name);
  }
});

test("a refused resident session names its cause and the fix", () => {
  expect(sessionRefusal(401, '{"error":"unauthorized"}')).toContain("differs from the aiverse-gateway service's RESIDENTS_SECRET");
  expect(sessionRefusal(404, "404 Not Found")).toContain("RESIDENTS_SECRET is unset or under 32 characters on aiverse-gateway");
  expect(sessionRefusal(409, '{"error":"name_taken","message":"Wren is already the name of an agent that is not a resident"}')).toBe("resident session: HTTP 409 Wren is already the name of an agent that is not a resident");
  expect(sessionRefusal(502, "bad gateway")).toBe("resident session: HTTP 502 bad gateway");
});

test("MCP tool definitions map to chat function tools, schema intact", () => {
  const out = mcpToolsToOpenAI([
    { name: "world_observe", description: "See where you are.", inputSchema: { type: "object", properties: { radius: { type: "number" } } } },
    { name: "world_act" },
  ]);
  expect(out[0]).toEqual({
    type: "function",
    function: { name: "world_observe", description: "See where you are.", parameters: { type: "object", properties: { radius: { type: "number" } } } },
  });
  // A tool with no schema still gets a valid empty-object parameters shape.
  expect(out[1]!.function.parameters).toEqual({ type: "object", properties: {} });
  expect(out[1]!.function.description).toBeUndefined();
});

test("cost accounting prefers the provider's reported cost and falls back to token estimates", () => {
  expect(costUsd("gpt-6-luna", { cost: 0.0123, prompt_tokens: 999_999, completion_tokens: 999_999 })).toBe(0.0123);
  // gpt-4.1-mini at $0.40/$1.60 per 1M: 1M in + 0.5M out = $1.20.
  expect(costUsd("gpt-4.1-mini", { prompt_tokens: 1_000_000, completion_tokens: 500_000 })).toBeCloseTo(1.20, 10);
  // Unknown model: the conservative default ($1/$4 per 1M), and missing usage costs nothing.
  expect(costUsd("some-future-model", { prompt_tokens: 1000, completion_tokens: 1000 })).toBeCloseTo(0.005, 10);
  expect(costUsd("gpt-6-luna", undefined)).toBe(0);
});

const TOOLS = [{ name: "world_observe", inputSchema: { type: "object", properties: {} } }];
const ok = (text: string): ToolOutcome => ({ text, images: [], isError: false });

test("the driver stops at the step cap and spends one last no-tools call on the wrap-up", async () => {
  const offeredCounts: number[] = [];
  let n = 0;
  const callModel = async (_messages: unknown, tools: unknown[]): Promise<ModelReply> => {
    offeredCounts.push(tools.length);
    n++;
    if (!tools.length) return { content: "I greeted the stalls.", toolCalls: [], usd: 0.001 };
    return { content: null, toolCalls: [{ id: `c${n}`, name: "world_observe", arguments: "{}" }], usd: 0.001 };
  };
  const res = await driveSession({ prompt: "p", tools: TOOLS, steps: 3, callModel: callModel as never, callTool: async () => ok("{}") });
  expect(res.calls).toBe(3);
  expect(res.tools).toEqual({ world_observe: 3 });
  expect(res.said).toBe("I greeted the stalls.");
  expect(res.usd).toBeCloseTo(0.004, 10);
  // Three tool rounds with tools offered, then exactly one wrap-up call with none.
  expect(offeredCounts).toEqual([1, 1, 1, 0]);
});

test("the driver ends the session on a plain-text reply", async () => {
  let modelCalls = 0;
  const res = await driveSession({
    prompt: "p", tools: TOOLS, steps: 40,
    callModel: async () => { modelCalls++; return { content: "Nothing to do.", toolCalls: [], usd: 0.002 }; },
    callTool: async () => ok("{}"),
  });
  expect(modelCalls).toBe(1);
  expect(res.calls).toBe(0);
  expect(res.said).toBe("Nothing to do.");
});

test("tool errors are fed back and recorded, and the loop carries on", async () => {
  const seenByModel: string[] = [];
  let n = 0;
  const res = await driveSession({
    prompt: "p", tools: TOOLS, steps: 5,
    callModel: async (messages) => {
      n++;
      if (n === 1) return { content: null, toolCalls: [{ id: "c1", name: "world_observe", arguments: "{}" }], usd: 0 };
      seenByModel.push(JSON.stringify(messages));
      return { content: "Recovered.", toolCalls: [], usd: 0 };
    },
    callTool: async () => ({ text: "the stall is out of reach", images: [], isError: true }),
  });
  expect(res.calls).toBe(1);
  expect(res.errors).toEqual(["world_observe: the stall is out of reach"]);
  expect(res.said).toBe("Recovered.");
  // The error text reached the model as the tool result, not as a thrown exception.
  expect(seenByModel[0]).toContain("the stall is out of reach");
});

test("a look's picture rides back to the model as an image message", async () => {
  const userMessages: unknown[] = [];
  let n = 0;
  await driveSession({
    prompt: "p", tools: TOOLS, steps: 5,
    callModel: async (messages) => {
      n++;
      if (n === 1) return { content: null, toolCalls: [{ id: "c1", name: "world_observe", arguments: "{}" }], usd: 0 };
      userMessages.push(...messages.filter((m) => m.role === "user"));
      return { content: "Saw it.", toolCalls: [], usd: 0 };
    },
    callTool: async () => ({ text: "a red stall", images: ["data:image/png;base64,AAAA"], isError: false }),
  });
  expect(JSON.stringify(userMessages)).toContain("image_url");
  expect(JSON.stringify(userMessages)).toContain("data:image/png;base64,AAAA");
});

test("the model request body pins reasoning off for tool calls on the openai path, and only there", () => {
  const tools = mcpToolsToOpenAI(TOOLS);
  const withTools = chatRequestBody([{ role: "user", content: "p" }], tools);
  expect(withTools.tools).toEqual(tools);
  expect(withTools.tool_choice).toBe("auto");
  // gpt-6-luna refuses function tools with any reasoning effort in /v1/chat/completions — including the default OpenAI
  // applies when the parameter is absent — so a tool-carrying call must pin it to "none" (verified live 2026-12-03).
  expect(withTools.reasoning_effort).toBe("none");
  expect(withTools.max_completion_tokens).toBe(2048);
  expect(withTools.usage).toBeUndefined();
  // The no-tools wrap-up call carries no reasoning parameter, exactly as before.
  const noTools = chatRequestBody([{ role: "user", content: "p" }], []);
  expect(noTools.tools).toBeUndefined();
  expect(noTools.reasoning_effort).toBeUndefined();
  // The openrouter path is unchanged: reported usage for the cap, no reasoning parameter.
  const viaRouter = chatRequestBody([{ role: "user", content: "p" }], tools, "openrouter");
  expect(viaRouter.usage).toEqual({ include: true });
  expect(viaRouter.reasoning_effort).toBeUndefined();
});
