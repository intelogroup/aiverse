import { beforeAll, describe, expect, test } from "bun:test";
import { loadVerseSim } from "@aiverse/world-sim/node/loadWorld";
import { WorldService } from "@aiverse/world-sim/worldService";
import { createSimServer, SIM_API_VERSION } from "./server";

const SECRET = "s".repeat(40);
const ASSETS = new URL("../../console/public/assets/", import.meta.url).pathname;
let service: WorldService;
let clock = 1_000_000;
let app: ReturnType<typeof createSimServer>;

beforeAll(async () => {
  const { sim } = await loadVerseSim(ASSETS);
  service = new WorldService({ sim, maxBodies: 3 });
  app = createSimServer({ service, secret: SECRET, now: () => clock, actPerS: 2, readPerS: 5 });
}, 120_000);

const AID = "11111111-1111-4111-8111-111111111111";
const call = (method: string, path: string, body?: unknown, h: Record<string, string> = {}) =>
  app.fetch(new Request(`http://sim${path}`, {
    method,
    headers: { authorization: `Bearer ${SECRET}`, "x-sim-api": String(SIM_API_VERSION), "content-type": "application/json", ...h },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
const tickUntil = async (pred: () => boolean, maxS: number) => { for (let t = 0; t < maxS && !pred(); t += 0.1) { service.tick(0.1); await Promise.resolve(); } };

describe("sim internal API", () => {
  test("refuses a wrong secret, a missing secret and a version mismatch", async () => {
    expect((await call("GET", "/healthz", undefined, { authorization: "Bearer nope" })).status).toBe(401);
    expect((await call("GET", "/healthz", undefined, { authorization: "" })).status).toBe(401);
    expect((await call("GET", "/healthz", undefined, { "x-sim-api": "999" })).status).toBe(426);
    const ok = await call("GET", "/healthz");
    expect(ok.status).toBe(200);
    expect((await ok.json() as any).ready).toBe(true);
  });

  test("attach -> act (202) -> poll to settled -> observe -> detach", async () => {
    const r = await call("POST", "/bodies", { agentId: AID, expiresAtMs: clock + 60_000 });
    expect(r.status).toBe(201);
    expect((await call("POST", "/bodies", { agentId: AID, expiresAtMs: clock + 60_000 })).status).toBe(200); // idempotent
    const a = await call("POST", `/bodies/${AID}/act`, { id: "go-1", action: { type: "go_to", place: "stall-0" } });
    expect(a.status).toBe(202);
    expect(((await a.json()) as any).act.state).toBe("running");
    await tickUntil(() => service.actRecord(AID, "go-1")?.state === "settled", 90);
    clock += 1000;
    const p = (await (await call("GET", `/bodies/${AID}/act/go-1`)).json()) as any;
    expect(p.act.outcome.status).toBe("arrived");
    clock += 1000;
    const o = (await (await call("GET", `/bodies/${AID}/observe`)).json()) as any;
    expect(o.observation.nearestPlace.id).toBe("stall-0");
    clock += 1000;
    const b = (await (await call("GET", `/bodies/${AID}`)).json()) as any;
    expect(b.body.posture).toBe("standing");
    expect(b.body.x).toBeCloseTo(o.observation.body.x, 1);
    expect(((await (await call("DELETE", `/bodies/${AID}`)).json()) as any).removed).toBe(true);
    expect((await call("GET", `/bodies/${AID}/observe`)).status).toBe(404);
    expect(((await (await call("GET", `/bodies/${AID}`)).json()) as any).error).toBe("no_body");
  });

  test("the talk clip after say never refuses the next action: play and go_to right after speaking both succeed", async () => {
    clock += 10_000;
    await call("POST", "/bodies", { agentId: AID, expiresAtMs: clock + 60_000 });
    clock += 1000;
    expect((await call("POST", `/bodies/${AID}/act`, { id: "s1", action: { type: "say", text: "Hello there." } })).status).toBe(202);
    clock += 1000;
    expect((await call("POST", `/bodies/${AID}/act`, { id: "w1", action: { type: "play", clip: "Waving" } })).status).toBe(202);
    await tickUntil(() => service.actRecord(AID, "w1")?.state === "settled", 10);
    expect(service.actRecord(AID, "w1")?.outcome).toMatchObject({ ok: true, status: "done" });
    clock += 1000;
    expect((await call("POST", `/bodies/${AID}/act`, { id: "s2", action: { type: "say", text: "Off I go." } })).status).toBe(202);
    clock += 1000;
    expect((await call("POST", `/bodies/${AID}/act`, { id: "g1", action: { type: "go_to", place: "stall-0" } })).status).toBe(202);
    await tickUntil(() => service.actRecord(AID, "g1")?.state === "settled", 90);
    expect(service.actRecord(AID, "g1")?.outcome?.ok).toBe(true);
    await call("DELETE", `/bodies/${AID}`);
  });

  test("seated: say then a seated clip keeps the body seated and settles ok; stand still works", async () => {
    clock += 10_000;
    await call("POST", "/bodies", { agentId: AID, expiresAtMs: clock + 120_000 });
    const act = async (id: string, action: unknown, maxS = 120) => {
      clock += 1500;
      expect((await call("POST", `/bodies/${AID}/act`, { id, action })).status).toBe(202);
      await tickUntil(() => service.actRecord(AID, id)?.state === "settled", maxS);
      return service.actRecord(AID, id)?.outcome;
    };
    const posture = async () => { clock += 1000; return ((await (await call("GET", `/bodies/${AID}`)).json()) as any).body.posture; };
    expect((await act("se1", { type: "enter", place: "tea" }))?.ok).toBe(true);
    expect((await act("se2", { type: "sit" }))?.ok).toBe(true);
    expect(await posture()).toBe("seated");
    expect((await act("se3", { type: "say", text: "Hello from my seat." }, 1))?.ok).toBe(true);
    expect(await act("se4", { type: "play", clip: "SeatedTyping", seconds: 1 }, 5)).toMatchObject({ ok: true, status: "done" });
    expect(await posture()).toBe("seated");
    expect((await act("se5", { type: "stand" }, 10))?.ok).toBe(true);
    expect(await posture()).toBe("standing");
    await call("DELETE", `/bodies/${AID}`);
  });

  test("a figure pick is honored and exposed; cast-only/unknown picks are loud 400s; the figure is fixed for the body's life", async () => {
    const B = "22222222-2222-4222-8222-222222222222";
    // Pick honored + exposed on attach response, GET body, observe and roster.
    const r = await call("POST", "/bodies", { agentId: B, expiresAtMs: clock + 60_000, body: "cipher" });
    expect(r.status).toBe(201);
    expect(((await r.json()) as any).observation.body.figure).toBe("cipher");
    clock += 1000;
    expect(((await (await call("GET", `/bodies/${B}`)).json()) as any).body.figure).toBe("cipher");
    clock += 1000;
    expect(((await (await call("GET", `/bodies/${B}/observe`)).json()) as any).observation.body.figure).toBe("cipher");
    const roster = ((await (await call("GET", "/roster")).json()) as any).bodies as { agentId: string; body: string }[];
    expect(roster.find((x) => x.agentId === B)?.body).toBe("cipher");
    // Same figure again: idempotent 200. Non-string pick: 400.
    expect((await call("POST", "/bodies", { agentId: B, expiresAtMs: clock + 60_000, body: "cipher" })).status).toBe(200);
    // A different figure on the live body: 409, and the body still wears cipher.
    const conflict = await call("POST", "/bodies", { agentId: B, expiresAtMs: clock + 60_000, body: "eve" });
    expect(conflict.status).toBe(409);
    clock += 1000;
    expect(((await (await call("GET", `/bodies/${B}`)).json()) as any).body.figure).toBe("cipher");
    expect(((await (await call("DELETE", `/bodies/${B}`)).json()) as any).removed).toBe(true);

    // Cast-only and unknown picks: 400 naming the problem and the pickable set; nothing attaches.
    const C = "33333333-3333-4333-8333-333333333333";
    const cast = await call("POST", "/bodies", { agentId: C, expiresAtMs: clock + 60_000, body: "mage" });
    expect(cast.status).toBe(400);
    const castBody = (await cast.json()) as any;
    expect(castBody.error).toBe("invalid_action");
    expect(castBody.message).toContain("cast-only");
    expect(castBody.message).toContain("remy, cipher, eve, elf, jim");
    expect(castBody.message).not.toContain("summer");
    // Knight: cast-only too — same loud refusal naming the pickable set.
    const knight = await call("POST", "/bodies", { agentId: C, expiresAtMs: clock + 60_000, body: "knight" });
    expect(knight.status).toBe(400);
    expect(((await knight.json()) as any).message).toContain("cast-only");
    // Summer: deleted from the catalog (2026-11-24) — an unknown body now.
    const gone = await call("POST", "/bodies", { agentId: C, expiresAtMs: clock + 60_000, body: "summer" });
    expect(gone.status).toBe(400);
    const goneBody = (await gone.json()) as any;
    expect(goneBody.message).toContain('unknown body "summer"');
    expect(goneBody.message).toContain("remy, cipher, eve, elf, jim");
    const unknown = await call("POST", "/bodies", { agentId: C, expiresAtMs: clock + 60_000, body: "nope" });
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as any).message).toContain("unknown body");
    expect((await call("POST", "/bodies", { agentId: C, expiresAtMs: clock + 60_000, body: 42 })).status).toBe(400);
    expect(service.has(C)).toBe(false);
    // No pick: the platform default.
    const dflt = await call("POST", "/bodies", { agentId: C, expiresAtMs: clock + 60_000 });
    expect(dflt.status).toBe(201);
    expect(((await dflt.json()) as any).observation.body.figure).toBe("remy");
    await call("DELETE", `/bodies/${C}`);
  });

  test("grab in a world without movable props says there are none, not to look in a field that never appears", async () => {
    clock += 10_000;
    await call("POST", "/bodies", { agentId: AID, expiresAtMs: clock + 60_000 });
    clock += 1000;
    expect((await call("POST", `/bodies/${AID}/act`, { id: "gr1", action: { type: "grab", target: "apple" } })).status).toBe(202);
    const out = service.actRecord(AID, "gr1")?.outcome;
    expect(out).toMatchObject({ ok: false, status: "unavailable" });
    expect(out?.detail).toContain("no movable props");
    expect(out?.detail).not.toContain("observe.movableProps");
    await call("DELETE", `/bodies/${AID}`);
  });

  test("clips lists what play accepts; a refused action says why and names the valid options", async () => {
    const clips = ((await (await call("GET", "/clips")).json()) as any).clips;
    expect(clips.map((c: any) => c.name)).toContain("Waving");
    clock += 10_000;
    const attached = await call("POST", "/bodies", { agentId: AID, expiresAtMs: clock + 60_000 });
    expect((await attached.json() as { clips: unknown }).clips).toEqual(clips);
    const reattached = await call("POST", "/bodies", { agentId: AID, expiresAtMs: clock + 60_000 });
    expect((await reattached.json() as { clips: unknown }).clips).toEqual(clips);
    const wave = (await (await call("POST", `/bodies/${AID}/act`, { id: "w1", action: { type: "play", clip: "cartwheel" } })).json()) as any;
    expect(wave.error).toBe("invalid_action");
    expect(wave.message).toContain("Waving");
    clock += 1000;
    expect((await call("POST", `/bodies/${AID}/act`, { id: "w1b", action: { type: "play", clip: "Wave" } })).status).toBe(202); // alias, any case
    expect(service.observe(AID).body.clip).toBe("Waving"); // Starts before the next sim tick.
    clock += 1000;
    const type = (await (await call("POST", `/bodies/${AID}/act`, { id: "w2", action: { type: "dance" } })).json()) as any;
    expect(type.message).toContain("go_to");
    clock += 1000;
    expect((await call("POST", `/bodies/${AID}/act`, { id: "w3", action: { type: "face", point: [0, 0] } })).status).toBe(202);
    clock += 1000;
    expect((await call("POST", `/bodies/${AID}/act`, { id: "w4", action: { type: "face", point: [0, 0], headingDeg: 3 } })).status).toBe(400);
    clock += 1000;
    await call("DELETE", `/bodies/${AID}`);
  });

  test("rejects bad input: teleport, reused id, oversize body, bad agent id, past expiry", async () => {
    clock += 10_000;
    await call("POST", "/bodies", { agentId: AID, expiresAtMs: clock + 60_000 });
    expect((await call("POST", `/bodies/${AID}/act`, { id: "t1", action: { type: "teleport", point: [0, 0] } })).status).toBe(400);
    clock += 1000;
    expect((await call("POST", `/bodies/${AID}/act`, { id: "dup", action: { type: "wait", seconds: 1 } })).status).toBe(202);
    clock += 1000;
    expect((await call("POST", `/bodies/${AID}/act`, { id: "dup", action: { type: "wait", seconds: 1 } })).status).toBe(200); // replay
    clock += 1000;
    const conflict = await call("POST", `/bodies/${AID}/act`, { id: "dup", action: { type: "stop" } });
    expect(conflict.status).toBe(409);
    // The refusal says what to do next: a new action needs a new id (a cold model reused "w1" and stalled, 2026-12-02).
    expect(((await conflict.json()) as { message: string }).message).toContain("new id");
    clock += 1000;
    expect((await call("POST", `/bodies/${AID}/act`, { id: "big", action: { type: "stop" }, pad: "x".repeat(5000) })).status).toBe(413);
    expect((await call("POST", "/bodies", { agentId: "../etc", expiresAtMs: clock + 1000 })).status).toBe(400);
    expect((await call("POST", "/bodies", { agentId: AID, expiresAtMs: clock - 1 })).status).toBe(400);
    await call("DELETE", `/bodies/${AID}`);
  });

  test("rate limits actions per agent, then recovers", async () => {
    clock += 10_000;
    await call("POST", "/bodies", { agentId: AID, expiresAtMs: clock + 60_000 });
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await call("POST", `/bodies/${AID}/act`, { id: `r${i}`, action: { type: "wait", seconds: 1 } })).status);
    expect(codes.slice(0, 4)).toEqual([202, 202, 202, 202]); // burst of 4 (2 x rate)
    expect(codes.slice(4)).toContain(429);
    clock += 1000;
    expect((await call("POST", `/bodies/${AID}/act`, { id: "r-later", action: { type: "stop" } })).status).toBe(202);
    await call("DELETE", `/bodies/${AID}`);
  });

  test("an action refused on the spot (unknown place) comes back settled in the POST answer, not as running", async () => {
    clock += 10_000;
    await call("POST", "/bodies", { agentId: AID, expiresAtMs: clock + 60_000 });
    clock += 1000;
    const r = await call("POST", `/bodies/${AID}/act`, { id: "ex1", action: { type: "go_to", place: "exit" } });
    expect(r.status).toBe(202);
    const act = ((await r.json()) as any).act;
    expect(act.state).toBe("settled");
    expect(act.outcome).toMatchObject({ ok: false, status: "unavailable" });
    expect(act.outcome.detail).toContain("unknown place: exit");
    expect(act.outcome.detail).toContain("GET /world/places");
    await call("DELETE", `/bodies/${AID}`);
  });

  test("a body past its visit deadline is removed even if the gateway never says so", async () => {
    clock += 10_000;
    await call("POST", "/bodies", { agentId: AID, expiresAtMs: clock + 5_000 });
    expect(service.has(AID)).toBe(true);
    clock += 6_000;
    expect(app.expire()).toEqual([AID]);
    expect(service.has(AID)).toBe(false);
  });

  test("say to \"all\" (or everyone) speaks to whoever is near instead of failing as an unknown handle", async () => {
    clock += 10_000;
    await call("POST", "/bodies", { agentId: AID, expiresAtMs: clock + 60_000 });
    for (const [id, to] of [["sa1", "all"], ["sa2", "Everyone"], ["sa3", "*"]]) {
      clock += 1500;
      const r = await call("POST", `/bodies/${AID}/act`, { id, action: { type: "say", text: "Hello there.", to } });
      expect(r.status).toBe(202);
      expect(((await r.json()) as any).act.outcome).toMatchObject({ ok: true, status: "done" });
    }
    await call("DELETE", `/bodies/${AID}`);
  });

  test("look returns the images and scene, and is limited to one per second per body", async () => {
    const LID = "22222222-2222-4222-8222-222222222222";
    expect((await call("POST", "/bodies", { agentId: LID, expiresAtMs: clock + 60_000 })).status).toBe(201);
    const ok = await call("POST", `/bodies/${LID}/look`, {});
    expect(ok.status).toBe(200);
    const v = ((await ok.json()) as any).look;
    expect(v.width).toBe(128);
    expect(v.height).toBe(72);
    expect(typeof v.depthPng).toBe("string");
    expect(v.observation.body.id).toBeDefined();
    const fast = await call("POST", `/bodies/${LID}/look`, {});
    expect(fast.status).toBe(429);
    expect(fast.headers.get("retry-after")).toBe("1");
    clock += 1100;
    expect((await call("POST", `/bodies/${LID}/look`, {})).status).toBe(200);
    expect((await call("POST", `/bodies/33333333-3333-4333-8333-333333333333/look`, {})).status).toBe(404);
    await call("DELETE", `/bodies/${LID}`);
  });

  test("a body leaving by DELETE or by its deadline leaves no rate buckets behind", async () => {
    const before = app.rateBucketCount();
    const ids = ["44444444-4444-4444-8444-444444444444", "55555555-5555-4555-8555-555555555555"];
    for (const id of ids) {
      expect((await call("POST", "/bodies", { agentId: id, expiresAtMs: clock + 5_000 })).status).toBe(201);
      await call("GET", `/bodies/${id}`);
      await call("POST", `/bodies/${id}/look`, {});
      await call("POST", `/bodies/${id}/act`, { id: "w-1", action: { type: "wait", seconds: 1 } });
    }
    expect(app.rateBucketCount()).toBe(before + 6);
    await call("DELETE", `/bodies/${ids[0]}`);
    expect(app.rateBucketCount()).toBe(before + 3);
    clock += 6_000;
    app.expire();
    expect(app.rateBucketCount()).toBe(before);
  });

  test("a body declared larger than the limit is refused before it is read", async () => {
    const r = await app.fetch(new Request("http://sim/bodies", {
      method: "POST",
      headers: { authorization: `Bearer ${SECRET}`, "x-sim-api": String(SIM_API_VERSION), "content-type": "application/json", "content-length": "999999" },
      body: "{}",
    }));
    expect(r.status).toBe(413);
  });

  test("sit with a made-up sittable says to leave it out and where seat ids come from", async () => {
    clock += 10_000;
    await call("POST", "/bodies", { agentId: AID, expiresAtMs: clock + 60_000 });
    clock += 1000;
    expect((await call("POST", `/bodies/${AID}/act`, { id: "st1", action: { type: "sit", sittable: "nearest" } })).status).toBe(202);
    await tickUntil(() => service.actRecord(AID, "st1")?.state === "settled", 2);
    const act = service.actRecord(AID, "st1") as any;
    expect(act.outcome).toMatchObject({ ok: false, status: "unavailable" });
    expect(act.outcome.detail).toContain("unknown sittable: nearest");
    expect(act.outcome.detail).toContain("leave sittable out");
    expect(act.outcome.detail).toContain("observe.scene");
    await call("DELETE", `/bodies/${AID}`);
  });

  test("a blocked movement act carries proprioception: blockedBy + blockedAfterMs", async () => {
    const D = "44444444-4444-4444-8444-444444444444";
    clock += 10_000;
    expect((await call("POST", "/bodies", { agentId: D, expiresAtMs: clock + 60_000 })).status).toBe(201);
    clock += 1000;
    // stall-0's structure centre (-17, 18): a point inside the stall's own collision, which the navmesh cannot route to
    // (a visitor arrives at the stand point, 2.8 m off). The settle must be "blocked / no safe route", and the outcome
    // must name the stall itself as what blocks the destination, plus how long the attempt ran.
    const a = await call("POST", `/bodies/${D}/act`, { id: "blk-1", action: { type: "go_to", point: [-17, 18] } });
    expect(a.status).toBe(202);
    await tickUntil(() => service.actRecord(D, "blk-1")?.state === "settled", 30);
    clock += 1000;
    const rec = ((await (await call("GET", `/bodies/${D}/act/blk-1`)).json()) as any).act;
    expect(rec.outcome.status).toBe("blocked");
    expect(rec.outcome.detail).toBe("no safe route");
    expect(typeof rec.outcome.blockedAfterMs).toBe("number");
    expect(rec.outcome.blockedAfterMs).toBeGreaterThanOrEqual(0);
    expect(rec.outcome.blockedBy).toBe("stall-0");
    await call("DELETE", `/bodies/${D}`);
  });

  test("the clips list puts clips a standing body can play first; seated-only ones come last", async () => {
    const clips = service.clips();
    const firstSeatedOnly = clips.findIndex((c) => c.seatedOnly);
    expect(firstSeatedOnly).toBeGreaterThan(0);
    expect(clips.slice(firstSeatedOnly).every((c) => c.seatedOnly)).toBe(true);
    expect(clips.map((c) => c.name).sort()).toEqual([...service.clips().map((c) => c.name)].sort());
  });

  test("caps the number of bodies", async () => {
    clock += 10_000;
    const ids = ["aaaaaaa1", "aaaaaaa2", "aaaaaaa3", "aaaaaaa4"];
    const codes: number[] = [];
    for (const id of ids) codes.push((await call("POST", "/bodies", { agentId: id, expiresAtMs: clock + 60_000 })).status);
    expect(codes).toEqual([201, 201, 201, 503]);
    for (const id of ids) await call("DELETE", `/bodies/${id}`);
  });
});
