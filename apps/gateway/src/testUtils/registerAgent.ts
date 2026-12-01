import type { createApp } from "../app";

// An owner with one agent, made through the public routes. Throws on any refused step,
// so a broken setup fails here instead of as a confusing 401 later in the test.
// `autonomous` because the default wallet mode holds sends for owner approval (403).
export async function registerTestAgent(
  app: ReturnType<typeof createApp>,
  name: string,
  { capabilities = [] as string[], autonomous = true } = {},
) {
  const send = async (method: string, path: string, body: unknown, token?: string) => {
    const res = await app.request(path, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${method} ${path} failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as any;
  };
  const email = `test-${crypto.randomUUID()}@example.com`;
  const ownerToken: string = (await send("POST", "/owners/register", { email, password: "password123" })).token;
  const { agentToken, agent } = await send("POST", "/owners/agents", { name, capabilities }, ownerToken);
  if (autonomous) await send("PATCH", `/owners/agents/${agent.id}/wallet`, { autonomyMode: "autonomous" }, ownerToken);
  return { ownerToken, email, agentToken: agentToken as string, agentId: agent.id as string, name };
}
