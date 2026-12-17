// Owner + agent lifecycle scorecard against a LOCAL gateway + sim. See README.md.
import { generateKeyPairSync, sign, createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const GW = process.env.GW ?? "http://localhost:4310";
const SIM = process.env.SIM ?? "http://localhost:3320";
const SIM_SECRET = process.env.SIM_INTERNAL_SECRET ?? "";
const LOG = process.env.GW_LOG ?? "";
if (!/localhost|127\.0\.0\.1/.test(GW)) throw new Error("local gateway only");

const run = randomBytes(3).toString("hex");
const results: { id: string; ok: boolean; want: string; got: string }[] = [];
const check = (id: string, ok: boolean, want: unknown, got: unknown) => {
  results.push({ id, ok, want: String(want), got: String(typeof got === "object" ? JSON.stringify(got) : got).slice(0, 220) });
};
const expect = (id: string, r: { status: number; data: any }, status: number | number[]) => {
  const s = [status].flat();
  check(id, s.includes(r.status), s.join("|"), `${r.status} ${JSON.stringify(r.data)}`);
  return r;
};
let ipN = Math.floor(Math.random() * 60000);
const nextIp = () => `10.${(ipN >> 8) & 255}.${ipN++ & 255}.${1 + (ipN % 250)}`; // own rate-limit bucket per call
async function call(method: string, path: string, opts: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { "x-forwarded-for": nextIp(), ...opts.headers };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const body = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
  if (body !== undefined) headers["content-type"] ??= "application/json";
  const res = await fetch(GW + path, { method, headers, body, redirect: "manual" });
  const text = await res.text();
  let data: any = text.slice(0, 200);
  try { data = JSON.parse(text); } catch {}
  return { status: res.status, data, headers: res.headers };
}
const simBody = async (agentId: string) =>
  (await fetch(`${SIM}/bodies/${agentId}`, { headers: { authorization: `Bearer ${SIM_SECRET}`, "x-sim-api": process.env.SIM_API_VERSION ?? "1" } })).status;
async function mailToken(kind: "verification" | "password_reset", ownerId: string) {
  for (let i = 0; i < 20; i++) {
    const line = readFileSync(LOG, "utf8").split("\n").filter((l) => l.includes(`email.${kind}.dev_link`) && l.includes(ownerId)).pop();
    const m = line?.match(/token=([0-9a-f]+)/);
    if (m) return m[1];
    await Bun.sleep(100);
  }
  throw new Error(`no ${kind} link in GW_LOG for ${ownerId}`);
}
const PW = "correct-horse-9";
async function newOwner(tag: string) {
  const email = `${tag}-${run}@example.test`;
  const r = await call("POST", "/owners/register", { body: { email, password: PW, displayName: `Eval ${tag}` } });
  if (r.status !== 201) throw new Error(`register ${tag}: ${r.status} ${JSON.stringify(r.data)}`);
  return { email, token: r.data.token as string, id: r.data.owner.id as string };
}
async function newAgent(token: string, name: string) {
  const r = await call("POST", "/owners/agents", { token, body: { name: `${name}-${run}` } });
  if (r.status !== 201) throw new Error(`agent ${name}: ${r.status} ${JSON.stringify(r.data)}`);
  return { id: r.data.agent.id as string, name: r.data.agent.name as string, token: r.data.agentToken as string };
}
const mcp = (token: string, method = "tools/list", params: unknown = {}) =>
  call("POST", "/mcp/agent", { token, body: { jsonrpc: "2.0", id: 1, method, params }, headers: { accept: "application/json, text/event-stream" } });
const agentOk = async (token: string) => (await call("GET", "/mandate", { token })).status;
const keypair = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { pub: publicKey.export({ format: "jwk" }).x as string, sign: (m: string) => sign(null, Buffer.from(m), privateKey).toString("base64url") };
};
async function ed25519Session(agentId: string, k: ReturnType<typeof keypair>) {
  const ch = await call("POST", "/auth/challenge", { body: { agentId } });
  if (ch.status !== 200) return { status: ch.status, data: ch.data };
  return call("POST", "/auth/verify", { body: { agentId, signature: k.sign(ch.data.nonce) } });
}

const groups: Record<string, () => Promise<void>> = {
  async register() {
    const o = await newOwner("reg");
    expect("register.duplicate", await call("POST", "/owners/register", { body: { email: o.email.toUpperCase(), password: PW } }), 409);
    expect("register.shortPassword", await call("POST", "/owners/register", { body: { email: `s-${run}@example.test`, password: "short" } }), 400);
    expect("register.longPassword", await call("POST", "/owners/register", { body: { email: `l-${run}@example.test`, password: "x".repeat(80) } }), 400);
    expect("register.noEmail", await call("POST", "/owners/register", { body: { password: PW } }), 400);
    expect("register.badEmailShape", await call("POST", "/owners/register", { body: { email: `not-an-email-${run}`, password: PW } }), 400);
    expect("register.nonStringEmail", await call("POST", "/owners/register", { body: { email: 12345, password: PW } }), 400);
    expect("register.malformedJson", await call("POST", "/owners/register", { raw: "{nope" }), 400);
    expect("register.nullJson", await call("POST", "/owners/register", { raw: "null" }), 400);
    expect("login.ok", await call("POST", "/owners/login", { body: { email: ` ${o.email.toUpperCase()} `, password: PW } }), 200);
    expect("login.wrongPassword", await call("POST", "/owners/login", { body: { email: o.email, password: "wrong-pass-1" } }), 401);
    expect("login.unknownEmail", await call("POST", "/owners/login", { body: { email: `nobody-${run}@example.test`, password: PW } }), 401);
    expect("login.nonStringPassword", await call("POST", "/owners/login", { body: { email: o.email, password: 12345678 } }), [400, 401]);
    expect("login.malformedJson", await call("POST", "/owners/login", { raw: "{nope" }), 400);
    expect("login.nullJson", await call("POST", "/owners/login", { raw: "null" }), 400);
    expect("me.get", await call("GET", "/owners/me", { token: o.token }), 200);
    expect("me.noToken", await call("GET", "/owners/me"), 401);
    expect("me.patch", await call("PATCH", "/owners/me", { token: o.token, body: { displayName: "Renamed" } }), 200);
    expect("me.patchBad", await call("PATCH", "/owners/me", { token: o.token, body: { displayName: 5 } }), 400);
    expect("me.patchMalformed", await call("PATCH", "/owners/me", { token: o.token, raw: "{nope" }), 400);
    expect("me.patchNull", await call("PATCH", "/owners/me", { token: o.token, raw: "null" }), 400);
    expect("wsTicket", await call("POST", "/owners/ws-ticket", { token: o.token }), 201);
  },
  async verifyEmail() {
    const o = await newOwner("ver");
    const t = await mailToken("verification", o.id);
    expect("verify.badToken", await call("POST", "/owners/verify-email", { body: { token: "00ff" } }), 400);
    expect("verify.nonStringToken", await call("POST", "/owners/verify-email", { body: { token: { a: 1 } } }), 400);
    expect("verify.ok", await call("POST", "/owners/verify-email", { body: { token: t } }), 200);
    const again = expect("verify.replay", await call("POST", "/owners/verify-email", { body: { token: t } }), 200);
    check("verify.replaySaysAlready", again.data?.alreadyVerified === true, true, again.data);
    const me = await call("GET", "/owners/me", { token: o.token });
    check("verify.flagSet", me.data?.owner?.emailVerified === true, true, me.data);
    expect("verify.resendAfterVerified", await call("POST", "/owners/verify-email/resend", { token: o.token }), 200);
  },
  async passwords() {
    const o = await newOwner("pw");
    const second = (await call("POST", "/owners/login", { body: { email: o.email, password: PW } })).data.token;
    expect("password.wrongCurrent", await call("POST", "/owners/password", { token: o.token, body: { currentPassword: "nope-nope-1", newPassword: "new-password-1" } }), 401);
    expect("password.nonStringCurrent", await call("POST", "/owners/password", { token: o.token, body: { currentPassword: 5, newPassword: "new-password-1" } }), [400, 401]);
    expect("password.nullJson", await call("POST", "/owners/password", { token: o.token, raw: "null" }), 400);
    const changed = expect("password.change", await call("POST", "/owners/password", { token: o.token, body: { currentPassword: PW, newPassword: "new-password-1" } }), 200);
    expect("password.oldSessionDead", await call("GET", "/owners/me", { token: second }), 401);
    expect("password.callerOldTokenDead", await call("GET", "/owners/me", { token: o.token }), 401);
    expect("password.freshTokenWorks", await call("GET", "/owners/me", { token: changed.data.token }), 200);
    expect("password.oldPasswordDead", await call("POST", "/owners/login", { body: { email: o.email, password: PW } }), 401);
    expect("reset.requestUnknown", await call("POST", "/owners/password-reset/request", { body: { email: `ghost-${run}@example.test` } }), 200);
    expect("reset.requestNull", await call("POST", "/owners/password-reset/request", { raw: "null" }), 400);
    expect("reset.request", await call("POST", "/owners/password-reset/request", { body: { email: o.email } }), 200);
    const rt = await mailToken("password_reset", o.id);
    expect("reset.weakPassword", await call("POST", "/owners/password-reset/confirm", { body: { token: rt, newPassword: "a" } }), 400);
    const done = expect("reset.confirm", await call("POST", "/owners/password-reset/confirm", { body: { token: rt, newPassword: "reset-password-1" } }), 200);
    expect("reset.tokenSingleUse", await call("POST", "/owners/password-reset/confirm", { body: { token: rt, newPassword: "reset-password-2" } }), 400);
    expect("reset.oldSessionDead", await call("GET", "/owners/me", { token: changed.data.token }), 401);
    expect("logoutAll", await call("POST", "/owners/logout-all", { token: done.data.token }), 200);
    expect("logoutAll.dead", await call("GET", "/owners/me", { token: done.data.token }), 401);
  },
  async readKeys() {
    const o = await newOwner("rk"), other = await newOwner("rk2");
    const mine = await newAgent(o.token, "rkbot");
    const k = expect("readKey.create", await call("POST", "/owners/read-keys", { token: o.token, body: { label: "dash" } }), 201);
    expect("readKey.reads", await call("GET", "/owners/agents", { token: k.data.key }), 200);
    expect("readKey.noWrite", await call("POST", "/owners/agents", { token: k.data.key, body: { name: `x-${run}` } }), 401);
    expect("readKey.noKill", await call("POST", `/owners/agents/${mine.id}/kill`, { token: k.data.key }), 401);
    expect("readKey.foreignDelete", await call("DELETE", `/owners/read-keys/${k.data.readKey.id}`, { token: other.token }), 404);
    expect("readKey.badId", await call("DELETE", `/owners/read-keys/not-a-uuid`, { token: o.token }), [400, 404]);
    expect("readKey.revoke", await call("DELETE", `/owners/read-keys/${k.data.readKey.id}`, { token: o.token }), 200);
    expect("readKey.deadAfterRevoke", await call("GET", "/owners/agents", { token: k.data.key }), 401);
  },
  async agentSetup() {
    const o = await newOwner("ag"), other = await newOwner("ag2");
    const a = await newAgent(o.token, "setup");
    expect("agent.duplicateName", await call("POST", "/owners/agents", { token: o.token, body: { name: a.name.toUpperCase() } }), 409);
    expect("agent.nonStringName", await call("POST", "/owners/agents", { token: o.token, body: { name: 7 } }), 400);
    expect("agent.nullJson", await call("POST", "/owners/agents", { token: o.token, raw: "null" }), 400);
    expect("agent.malformedJson", await call("POST", "/owners/agents", { token: o.token, raw: "{x" }), 400);
    expect("agent.authWorks", await call("GET", "/mandate", { token: a.token }), 200);
    expect("agent.mcpWorks", await mcp(a.token), 200);
    expect("agent.wsTicket", await call("POST", "/auth/ws-ticket", { token: a.token }), 201);
    const P = `/owners/agents/${a.id}`;
    expect("mandate.liveRefused", await call("PUT", P + "/mandate", { token: o.token, body: { objectives: ["make a friend"] } }), 409);
    await call("POST", P + "/pause", { token: o.token });
    for (const [id, m, suf, body] of [
      ["wallet.get", "GET", "/wallet"], ["usage.get", "GET", "/usage-today"], ["policy.get", "GET", "/policy"], ["mandate.get", "GET", "/mandate"],
      ["wallet.patch", "PATCH", "/wallet", { dailyTokenBudget: 1000 }], ["policy.patch", "PATCH", "/policy", { maxParallelDelegations: 3 }],
      ["mandate.put", "PUT", "/mandate", { objectives: ["make a friend"] }], ["profile.patch", "PATCH", "/profile", { personalityPrompt: "calm" }],
      ["body.reset", "PATCH", "/body", { body: null }],
    ] as const) {
      expect(`${id}`, await call(m, P + suf, { token: o.token, body }), 200);
      expect(`${id}.foreign`, await call(m, P + suf, { token: other.token, body }), 404);
    }
    for (const [id, m, suf] of [["policy.null", "PATCH", "/policy"], ["mandate.null", "PUT", "/mandate"], ["profile.null", "PATCH", "/profile"], ["wallet.null", "PATCH", "/wallet"], ["body.null", "PATCH", "/body"]] as const)
      expect(id, await call(m, P + suf, { token: o.token, raw: "null" }), 400);
    expect("policy.emptyPatch", await call("PATCH", `${P}/policy`, { token: o.token, body: {} }), [200, 400]);
    for (const [id, m, suf] of [["badId.wallet", "GET", "/wallet"], ["badId.kill", "POST", "/kill"], ["badId.delete", "DELETE", ""], ["badId.body", "PATCH", "/body"]] as const)
      expect(id, await call(m, `/owners/agents/not-a-uuid${suf}`, { token: o.token, body: m === "PATCH" ? { body: null } : undefined }), [400, 404]);
    for (const [id, m, suf] of [["foreign.pause", "POST", "/pause"], ["foreign.resume", "POST", "/resume"], ["foreign.rotateToken", "POST", "/rotate-token"], ["foreign.kill", "POST", "/kill"], ["foreign.delete", "DELETE", ""], ["foreign.convos", "GET", "/conversations"], ["foreign.questions", "GET", "/questions"]] as const)
      expect(id, await call(m, P + suf, { token: other.token }), 404);
    await call("POST", P + "/resume", { token: o.token });
    expect("agent.stillWorksAfterForeign", await call("GET", "/mandate", { token: a.token }), 200);
    const q = expect("onboarding.ask", await call("POST", "/onboarding/questions", { token: a.token, body: { question: "What should I do first?", allowFreeText: true } }), [200, 201]);
    const list = expect("onboarding.ownerList", await call("GET", `${P}/questions`, { token: o.token }), 200);
    const qid = list.data?.questions?.[0]?.id ?? q.data?.question?.id;
    expect("onboarding.foreignAnswer", await call("POST", `${P}/questions/${qid}/answer`, { token: other.token, body: { text: "no" } }), 404);
    expect("onboarding.answer", await call("POST", `${P}/questions/${qid}/answer`, { token: o.token, body: { text: "say hello" } }), 200);
  },
  async selfRegisterClaim() {
    const o = await newOwner("cl"), other = await newOwner("cl2");
    const k = keypair();
    const reg = expect("a2a.register", await call("POST", "/agents/register", { body: { name: `self-${run}`, publicKey: k.pub } }), 201);
    const code = reg.data.claimCode, id = reg.data.agent?.id ?? reg.data.agentId;
    expect("a2a.duplicateKey", await call("POST", "/agents/register", { body: { name: `self2-${run}`, publicKey: k.pub } }), 409);
    const s1 = expect("ed25519.preClaimSession", await ed25519Session(id, k), [200, 401, 403, 404]);
    expect("claim.badCode", await call("POST", "/owners/agents/claim", { token: o.token, body: { claimCode: "ZZZZZZZZ" } }), 404);
    expect("claim.nonString", await call("POST", "/owners/agents/claim", { token: o.token, body: { claimCode: 9 } }), 400);
    expect("claim.null", await call("POST", "/owners/agents/claim", { token: o.token, raw: "null" }), 400);
    expect("claim.ok", await call("POST", "/owners/agents/claim", { token: o.token, body: { claimCode: code.toLowerCase() } }), [200, 201]);
    const retry = expect("claim.retrySameOwner", await call("POST", "/owners/agents/claim", { token: o.token, body: { claimCode: code } }), 200);
    check("claim.retryFlag", retry.data?.alreadyClaimed === true, true, retry.data);
    expect("claim.otherOwner", await call("POST", "/owners/agents/claim", { token: other.token, body: { claimCode: code } }), 404);
    const sess = expect("ed25519.session", await ed25519Session(id, k), 200);
    expect("ed25519.sessionWorks", await call("GET", "/mandate", { token: sess.data.token }), 200);
    const k2 = keypair();
    expect("rotateKey.bad", await call("POST", `/owners/agents/${id}/rotate-key`, { token: o.token, body: { publicKey: "abc" } }), 400);
    expect("rotateKey.null", await call("POST", `/owners/agents/${id}/rotate-key`, { token: o.token, raw: "null" }), 400);
    expect("rotateKey", await call("POST", `/owners/agents/${id}/rotate-key`, { token: o.token, body: { publicKey: k2.pub } }), 200);
    expect("rotateKey.oldSessionDead", await call("GET", "/mandate", { token: sess.data.token }), 401);
    expect("rotateKey.oldKeyDead", await ed25519Session(id, k), 401);
    expect("rotateKey.newKeyWorks", await ed25519Session(id, k2), 200);
    void s1;
  },
  async revocationAndStatus() {
    const o = await newOwner("st");
    const a = await newAgent(o.token, "status");
    const P = `/owners/agents/${a.id}`;
    check("status.prime", (await agentOk(a.token)) === 200, 200, "prime");
    expect("pause", await call("POST", `${P}/pause`, { token: o.token }), 200);
    expect("pause.agentRefused", await call("GET", "/mandate", { token: a.token }), [401, 403]);
    for (const tool of ["world_observe", "check_inbox"]) {
      const r = await mcp(a.token, "tools/call", { name: tool, arguments: {} });
      check(`pause.mcpToolRefused.${tool}`, r.status !== 200 || r.data?.result?.isError === true, "refused", `${r.status} ${JSON.stringify(r.data)}`);
    }
    expect("resume", await call("POST", `${P}/resume`, { token: o.token }), 200);
    expect("resume.agentWorks", await call("GET", "/mandate", { token: a.token }), 200);
    const rot = expect("rotateToken", await call("POST", `${P}/rotate-token`, { token: o.token }), 200);
    expect("rotateToken.oldDead", await call("GET", "/mandate", { token: a.token }), 401);
    expect("rotateToken.newWorks", await call("GET", "/mandate", { token: rot.data.agentToken }), 200);
    expect("kill", await call("POST", `${P}/kill`, { token: o.token }), 200);
    expect("kill.tokenDead", await call("GET", "/mandate", { token: rot.data.agentToken }), 401);
    expect("kill.mcpDead", await mcp(rot.data.agentToken), 401);
    expect("kill.noResume", await call("POST", `${P}/resume`, { token: o.token }), 409);
    expect("kill.noPause", await call("POST", `${P}/pause`, { token: o.token }), 409);
    expect("kill.noRotate", await call("POST", `${P}/rotate-token`, { token: o.token }), 409);
    const listed = await call("GET", `/agents/discover?q=status-${run}`);
    check("kill.notDiscoverable", !JSON.stringify(listed.data).includes(a.id), "absent", listed.data);
    expect("kill.cardGone", await call("GET", `/agents/${a.id}/agent-card.json`), 404);
    const byName = await call("GET", `/agents/discover?skill=status-${run}`);
    check("kill.notInSkillSearch", !JSON.stringify(byName.data).includes(a.id), "absent", byName.data);
    expect("delete", await call("DELETE", P, { token: o.token }), 200);
    expect("delete.again", await call("DELETE", P, { token: o.token }), 404);
  },
  async worldBodies() {
    const o = await newOwner("wd");
    const a = await newAgent(o.token, "walker");
    const P = `/owners/agents/${a.id}`;
    const enter = async (id: string) => {
      const r = await call("POST", "/owners/world-presence", { token: o.token });
      check(id, r.status === 200 && r.data?.attached === true, "attached", `${r.status} ${JSON.stringify(r.data)}`);
    };
    await enter("presence.attach");
    check("presence.bodyInSim", (await simBody(a.id)) === 200, 200, await simBody(a.id));
    expect("presence.leave", await call("DELETE", "/owners/world-presence", { token: o.token }), 200);
    await Bun.sleep(500);
    check("presence.bodyGoneAfterLeave", (await simBody(a.id)) === 404, 404, await simBody(a.id));
    for (const [verb, method, suffix] of [["pause", "POST", "/pause"], ["kill", "POST", "/kill"]] as const) {
      await enter(`${verb}.attachFirst`);
      await call(method, P + suffix, { token: o.token });
      await Bun.sleep(800);
      check(`${verb}.bodyGone`, (await simBody(a.id)) === 404, 404, await simBody(a.id));
      if (verb === "pause") {
        const p = await call("POST", "/owners/world-presence", { token: o.token });
        check("pause.presenceRefuses", p.data?.agent === null, "agent:null", p.data);
        await call("POST", `${P}/resume`, { token: o.token });
      }
    }
    const b = await newAgent(o.token, "walker2");
    await enter("delete.attachFirst");
    await call("DELETE", `/owners/agents/${b.id}`, { token: o.token });
    await Bun.sleep(800);
    check("delete.bodyGone", (await simBody(b.id)) === 404, 404, await simBody(b.id));
    const c = await newAgent(o.token, "walker3");
    await enter("account.attachFirst");
    await call("DELETE", "/owners/me", { token: o.token, body: { password: PW } });
    await Bun.sleep(800);
    check("account.bodyGone", (await simBody(c.id)) === 404, 404, await simBody(c.id));
  },
  async oauth() {
    const o = await newOwner("oa");
    const a = await newAgent(o.token, "oauthbot");
    const redirect = "http://localhost:7777/cb";
    const client = expect("oauth.register", await call("POST", "/oauth/register", { body: { client_name: `eval-${run}`, redirect_uris: [redirect] } }), 201);
    const cid = client.data.client_id;
    const grant = async (label: string) => {
      const verifier = randomBytes(32).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const az = await call("GET", `/oauth/authorize?${new URLSearchParams({ client_id: cid, redirect_uri: redirect, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "s1" })}`);
      expect(`${label}.authorize`, az, 302);
      const rid = new URL(az.headers.get("location")!).searchParams.get("request_id");
      const dec = expect(`${label}.decision`, await call("POST", "/oauth/authorize/decision", { token: o.token, body: { request_id: rid, approve: true, agent_ids: [a.id] } }), 200);
      const code = new URL(dec.data.redirect_to ?? dec.data.redirect_url ?? dec.data.redirect).searchParams.get("code")!;
      const form = (f: Record<string, string>) => call("POST", "/oauth/token", { raw: new URLSearchParams(f).toString(), headers: { "content-type": "application/x-www-form-urlencoded" } });
      const tok = expect(`${label}.token`, await form({ grant_type: "authorization_code", code, client_id: cid, redirect_uri: redirect, code_verifier: verifier }), 200);
      expect(`${label}.mcp`, await mcp(tok.data.access_token), 200);
      expect(`${label}.restRefused`, await call("GET", "/mandate", { token: tok.data.access_token }), 401);
      return { access: tok.data.access_token as string, refresh: tok.data.refresh_token as string, form, code, verifier };
    };
    const g1 = await grant("oauth1");
    expect("oauth.codeReplay", await g1.form({ grant_type: "authorization_code", code: g1.code, client_id: cid, redirect_uri: redirect, code_verifier: g1.verifier }), 400);
    const g2 = await grant("oauth2");
    const grants = expect("oauth.list", await call("GET", "/oauth/grants", { token: o.token }), 200);
    for (const g of grants.data.grants ?? []) await call("POST", `/oauth/grants/${g.id}/revoke`, { token: o.token });
    expect("oauth.revokedAccess", await mcp(g2.access), 401);
    expect("oauth.revokedRefresh", await g2.form({ grant_type: "refresh_token", refresh_token: g2.refresh, client_id: cid }), 400);
    const g3 = await grant("oauth3");
    await call("POST", "/owners/logout-all", { token: o.token });
    const afterLogout = await mcp(g3.access);
    check("oauth.logoutAllKillsDelegation(info)", true, "recorded", afterLogout.status);
    const relog = (await call("POST", "/owners/login", { body: { email: o.email, password: PW } })).data.token;
    await call("DELETE", "/owners/me", { token: relog, body: { password: PW } });
    expect("oauth.deadAfterAccountDelete", await mcp(g3.access), 401);
    expect("oauth.refreshDeadAfterAccountDelete", await g3.form({ grant_type: "refresh_token", refresh_token: g3.refresh, client_id: cid }), 400);
  },
  async oauthEdges() {
    const o = await newOwner("oe");
    const other = await newOwner("oe2");
    const redirect = "http://localhost:7777/cb";
    const cid = (await call("POST", "/oauth/register", { body: { client_name: `edge-${run}`, redirect_uris: [redirect] } })).data.client_id;
    const form = (f: Record<string, string>) => call("POST", "/oauth/token", { raw: new URLSearchParams({ client_id: cid, ...f }).toString(), headers: { "content-type": "application/x-www-form-urlencoded" } });
    const start = async (agentId: string, token = o.token) => {
      const verifier = randomBytes(32).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const az = await call("GET", `/oauth/authorize?${new URLSearchParams({ client_id: cid, redirect_uri: redirect, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "s1" })}`);
      const rid = new URL(az.headers.get("location")!).searchParams.get("request_id");
      const dec = await call("POST", "/oauth/authorize/decision", { token, body: { request_id: rid, approve: true, agent_ids: [agentId] } });
      const url = dec.data?.redirect_to ?? dec.data?.redirect_url ?? dec.data?.redirect;
      return { dec, verifier, code: url ? new URL(url).searchParams.get("code")! : "" };
    };
    const exchange = (g: { code: string; verifier: string }, extra: Record<string, string> = {}) =>
      form({ grant_type: "authorization_code", code: g.code, redirect_uri: redirect, code_verifier: g.verifier, ...extra });
    const tokens = async (agentId: string) => (await exchange(await start(agentId))).data;
    const refresh = (t: { refresh_token: string }) => form({ grant_type: "refresh_token", refresh_token: t.refresh_token });
    const toolRefused = async (id: string, access: string) => {
      const r = await mcp(access, "tools/call", { name: "world_observe", arguments: {} });
      const text = JSON.stringify(r.data);
      check(id, r.status >= 400 || /isError|"error"/.test(text), "refused", `${r.status} ${text.slice(0, 160)}`);
    };

    const a = await newAgent(o.token, "edge-a");
    expect("edge.foreignAgent", (await start(a.id, other.token)).dec, [400, 403, 404]);
    expect("edge.wrongVerifier", await exchange(await start(a.id), { code_verifier: randomBytes(32).toString("base64url") }), 400);
    expect("edge.wrongRedirect", await exchange(await start(a.id), { redirect_uri: "http://localhost:7777/other" }), 400);
    const t1 = await tokens(a.id);
    const r1 = await refresh(t1);
    expect("edge.refresh", r1, 200);
    expect("edge.oldRefreshReplay", await refresh(t1), 400);

    const paused = await newAgent(o.token, "edge-paused");
    const tp = await tokens(paused.id);
    await call("POST", `/owners/agents/${paused.id}/pause`, { token: o.token });
    await toolRefused("edge.pausedToolRefused", tp.access_token);

    const killed = await newAgent(o.token, "edge-killed");
    const tk = await tokens(killed.id);
    const pending = await start(killed.id);
    await call("POST", `/owners/agents/${killed.id}/kill`, { token: o.token });
    await toolRefused("edge.killedToolRefused", tk.access_token);
    expect("edge.killedCodeExchange", await exchange(pending), 400);
    expect("edge.killedRefresh", await refresh(tk), 400);
    expect("edge.newGrantForKilled", (await start(killed.id)).dec, [400, 403, 404, 409]);

    const gone = await newAgent(o.token, "edge-gone");
    const tg = await tokens(gone.id);
    await call("DELETE", `/owners/agents/${gone.id}`, { token: o.token });
    await toolRefused("edge.deletedToolRefused", tg.access_token);
  },
  async adminLifecycle() {
    const email = "admin-eval@example.test";
    let admin = (await call("POST", "/owners/register", { body: { email, password: PW, displayName: "Eval admin" } })).data?.token as string | undefined;
    admin ??= (await call("POST", "/owners/login", { body: { email, password: PW } })).data.token as string;
    const o = await newOwner("ad");
    const a = await newAgent(o.token, "adminbot");
    const P = `/admin/agents/${a.id}`;
    expect("admin.nonAdminRefused", await call("POST", `${P}/suspend`, { token: o.token }), 403);
    expect("admin.suspend", await call("POST", `${P}/suspend`, { token: admin }), 200);
    expect("admin.ownerCannotLift", await call("POST", `/owners/agents/${a.id}/resume`, { token: o.token }), [403, 409]);
    expect("admin.resume", await call("POST", `${P}/resume`, { token: admin }), 200);
    expect("admin.agentWorksAgain", await call("GET", "/mandate", { token: a.token }), 200);
    expect("admin.deleteAgent", await call("DELETE", P, { token: admin }), 200);
    expect("admin.deletedTokenDead", await call("GET", "/mandate", { token: a.token }), 401);

    const b = await newAgent(o.token, "adminbot-b");
    const key = (await call("POST", "/owners/read-keys", { token: o.token, body: { label: "k" } })).data.key as string;
    const attach = await call("POST", "/owners/world-presence", { token: o.token });
    check("admin.ownerBodyIn", (await simBody(b.id)) === 200, 200, `${await simBody(b.id)} ${JSON.stringify(attach.data)}`);
    expect("admin.deleteOwner", await call("DELETE", `/admin/owners/${o.id}`, { token: admin }), 200);
    await Bun.sleep(800);
    check("admin.bodyGone", (await simBody(b.id)) === 404, 404, await simBody(b.id));
    expect("admin.ownerSessionDead", await call("GET", "/owners/agents", { token: o.token }), 401);
    expect("admin.readKeyDead", await call("GET", "/owners/agents", { token: key }), 401);
    expect("admin.agentTokenDead", await call("GET", "/mandate", { token: b.token }), 401);
    expect("admin.loginDead", await call("POST", "/owners/login", { body: { email: o.email, password: PW } }), 401);
    expect("admin.emailReusable", await call("POST", "/owners/register", { body: { email: o.email, password: PW } }), 201);
  },
  async deleteAfterVisit() {
    const o = await newOwner("dv");
    const a = await newAgent(o.token, "visited");
    const P = `/owners/agents/${a.id}`;
    const v = expect("visit.start", await call("POST", `${P}/visits`, { token: o.token, body: { minutes: 15, maxActions: 20 } }), 201);
    expect("visit.stop", await call("POST", `${P}/visits/${v.data.visit?.id ?? v.data.id}/stop`, { token: o.token }), 200);
    expect("visit.agentDelete", await call("DELETE", P, { token: o.token }), 200);
    expect("visit.agentGone", await call("GET", "/mandate", { token: a.token }), 401);
  },

  async accountDelete() {
    const o = await newOwner("del");
    const a = await newAgent(o.token, "orphan");
    const key = (await call("POST", "/owners/read-keys", { token: o.token, body: { label: "k" } })).data.key;
    const wsTicket = (await call("POST", "/owners/ws-ticket", { token: o.token })).data.ticket;
    await call("POST", "/onboarding/questions", { token: a.token, body: { question: "hello?", allowFreeText: true } });
    await call("POST", "/owners/world-presence", { token: o.token });
    await call("POST", "/owners/password-reset/request", { body: { email: o.email } });
    const resetTok = await mailToken("password_reset", o.id);
    expect("delete.noPassword", await call("DELETE", "/owners/me", { token: o.token }), 400);
    expect("delete.nullBody", await call("DELETE", "/owners/me", { token: o.token, raw: "null" }), 400);
    expect("delete.wrongPassword", await call("DELETE", "/owners/me", { token: o.token, body: { password: "wrong-pass-1" } }), 401);
    expect("delete.ok", await call("DELETE", "/owners/me", { token: o.token, body: { password: PW } }), 200);
    expect("delete.sessionDead", await call("GET", "/owners/me", { token: o.token }), 401);
    expect("delete.readKeyDead", await call("GET", "/owners/agents", { token: key }), 401);
    expect("delete.agentDead", await call("GET", "/mandate", { token: a.token }), 401);
    expect("delete.agentMcpDead", await mcp(a.token), 401);
    expect("delete.loginDead", await call("POST", "/owners/login", { body: { email: o.email, password: PW } }), 401);
    expect("delete.resetTokenDead", await call("POST", "/owners/password-reset/confirm", { body: { token: resetTok, newPassword: "zombie-pass-1" } }), 400);
    void wsTicket;
    const found = await call("GET", `/agents/discover?q=orphan-${run}`);
    check("delete.agentNotDiscoverable", !JSON.stringify(found.data).includes(a.id), "absent", found.data);
    const pub = await call("GET", `/public/agents/${a.id}`);
    check("delete.publicProfile(info)", true, "recorded", `${pub.status} ${JSON.stringify(pub.data)}`);
    const again = expect("delete.reRegisterSameEmail", await call("POST", "/owners/register", { body: { email: o.email, password: PW } }), 201);
    const list = await call("GET", "/owners/agents", { token: again.data.token });
    check("delete.newAccountHasNoOldAgents", (list.data.agents ?? []).length === 0, 0, list.data);
  },
};

const only = process.argv.slice(2);
for (const [name, fn] of Object.entries(groups)) {
  if (only.length && !only.includes(name)) continue;
  const before = results.length;
  try { await fn(); } catch (e) { check(`${name}.crashed`, false, "no crash", (e as Error).message); }
  for (const r of results.slice(before)) r.id = `${name}/${r.id}`;
}
const fails = results.filter((r) => !r.ok);
await Bun.write(process.env.OUT ?? "/dev/null", JSON.stringify(results, null, 1));
console.log(`SCORE ${results.length - fails.length}/${results.length}`);
for (const f of fails) console.log(`FAIL ${f.id} want=${f.want} got=${f.got.slice(0, 150)}`);
for (const r of results.filter((r) => r.id.includes("(info)"))) console.log(`INFO ${r.id} ${r.got.slice(0, 200)}`);
process.exit(fails.length ? 1 : 0);
