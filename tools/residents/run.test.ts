import { expect, spyOn, test } from "bun:test";
import { promptFor, RESIDENTS, sessionRefusal, mcpToolsToOpenAI, costUsd, driveSession, toResponsesInput, toResponsesTools, fromResponses, sessionHealth, type ModelReply, type ToolOutcome, reserveDecision, residentsEnabled, running, settleRunning, shutdown, callModel } from "./run";
import { isAgentBody } from "../../packages/world-sim/src/bodies";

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

test("the driver history maps to Responses API input: tool calls, tool results and look pictures", () => {
  const input = toResponsesInput([
    { role: "user", content: "go" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "world_look", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "you see a stall" },
    { role: "user", content: [{ type: "text", text: "What your look showed you:" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA" } }] },
  ]);
  expect(input).toEqual([
    { role: "user", content: "go" },
    { type: "function_call", call_id: "c1", name: "world_look", arguments: "{}" },
    { type: "function_call_output", call_id: "c1", output: "you see a stall" },
    { role: "user", content: [{ type: "input_text", text: "What your look showed you:" }, { type: "input_image", image_url: "data:image/png;base64,AA" }] },
  ]);
  expect(toResponsesTools(mcpToolsToOpenAI([{ name: "world_observe", description: "see", inputSchema: { type: "object", properties: {} } }])))
    .toEqual([{ type: "function", name: "world_observe", description: "see", parameters: { type: "object", properties: {} } }]);
});

test("a Responses API answer becomes the driver's reply, cost from input/output tokens", () => {
  const r = fromResponses({
    output: [
      { type: "reasoning", summary: [] },
      { type: "function_call", call_id: "c9", name: "world_act", arguments: '{"type":"wave"}' },
      { type: "message", content: [{ type: "output_text", text: "Hello" }] },
    ],
    usage: { input_tokens: 1_000_000, output_tokens: 0 },
  }, "unknown-model");
  expect(r.toolCalls).toEqual([{ id: "c9", name: "world_act", arguments: '{"type":"wave"}' }]);
  expect(r.content).toBe("Hello");
  expect(r.usd).toBeCloseTo(1.0);
  expect(fromResponses({ output: [] }, "m").content).toBeNull();
});

test("a session is healthy only when it ran tools", () => {
  expect(sessionHealth({ calls: 12 })).toEqual({ ok: true, calls: 12 });
  expect(sessionHealth({ calls: 0 })).toEqual({ ok: false, calls: 0, error: "the model used no tools" });
  expect(sessionHealth(null, "Error: model call: HTTP 400")).toEqual({ ok: false, calls: 0, error: "Error: model call: HTTP 400" });
});

test("every resident wears a body an agent may pick (else body_attach fails and the resident walks bodiless)", () => {
  for (const r of RESIDENTS) expect([r.name, isAgentBody(r.figure)]).toEqual([r.name, true]);
});

test("the driver wraps up once the session's spend reaches its budget, before the step cap", async () => {
  const offeredCounts: number[] = [];
  let n = 0;
  const callModel = async (_messages: unknown, tools: unknown[]): Promise<ModelReply> => {
    offeredCounts.push(tools.length);
    n++;
    if (!tools.length) return { content: "Done.", toolCalls: [], usd: 0.01 };
    return { content: null, toolCalls: [{ id: `c${n}`, name: "world_observe", arguments: "{}" }], usd: 0.25 };
  };
  const res = await driveSession({ prompt: "p", tools: TOOLS, steps: 40, budgetUsd: 0.6, callModel: callModel as never, callTool: async () => ok("{}") });
  // 0.25, 0.50, 0.75 (over budget) then one no-tools wrap-up.
  expect(offeredCounts).toEqual([1, 1, 1, 0]);
  expect(res.calls).toBe(3);
  expect(res.usd).toBeCloseTo(0.76, 10);
});

test("reserveDecision: only a clear gateway answer runs or caps; a 404, an error or an odd body waits", () => {
  expect(reserveDecision(200, { day: "2026-12-04", granted: true, spentUsd: 4.75 })).toBe("run");
  expect(reserveDecision(200, { day: "2026-12-04", granted: false, spentUsd: 4.9 })).toBe("cap");
  expect(reserveDecision(404, null)).toBe("unknown");   // gateway older than the worker
  expect(reserveDecision(502, null)).toBe("unknown");
  expect(reserveDecision(null, null)).toBe("unknown");  // network error
  expect(reserveDecision(200, { granted: true })).toBe("unknown");   // no day to settle against
  expect(reserveDecision(200, { day: "2026-12-04" })).toBe("unknown");
});

test("residentsEnabled: off unless RESIDENTS_ENABLED is exactly 1", () => {
  expect(residentsEnabled({})).toBe(false);
  expect(residentsEnabled({ RESIDENTS_ENABLED: "0" })).toBe(false);
  expect(residentsEnabled({ RESIDENTS_ENABLED: "true" })).toBe(false);
  expect(residentsEnabled({ RESIDENTS_ENABLED: "1" })).toBe(true);
});

test("a shutdown settles each running session once, at its cost so far", async () => {
  const [a, b] = RESIDENTS;
  running.set(a.name, { r: a, day: "2026-12-04", usd: 0.123456 });
  running.set(b.name, { r: b, day: "2026-12-03", usd: 0 });
  const settled: [string, string, number][] = [];
  const fake = async (r: { name: string }, day: string, actual: number) => { settled.push([r.name, day, actual]); };
  expect(await settleRunning(fake)).toBe(2);
  expect(settled).toEqual([[a.name, "2026-12-04", 0.12346], [b.name, "2026-12-03", 0]]);
  expect(running.size).toBe(0);
  expect(await settleRunning(fake)).toBe(0);   // nothing is settled twice
  expect(settled.length).toBe(2);
  expect(shutdown.settled).toBe(true);   // the session wrapper refuses new model calls from here on
  shutdown.settled = false;
});

test("every model call carries a timeout signal", async () => {
  const spy = spyOn(globalThis, "fetch").mockImplementation((async () =>
    Response.json({ choices: [{ message: { content: "hi" } }], usage: {}, output: [] })) as unknown as typeof fetch);
  try {
    await callModel([{ role: "user", content: "hi" }], []);
    const init = spy.mock.calls[0]![1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
  } finally {
    spy.mockRestore();
  }
});
