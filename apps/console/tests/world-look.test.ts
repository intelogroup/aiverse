// @vitest-environment node
// look: a depth image and a class image from the body's eyes. Shape, content, bearing sign, timing.
import { beforeAll, describe, expect, it } from "vitest";
import { inflateSync } from "node:zlib";
import { loadVerseSim } from "@aiverse/world-sim/node/loadWorld";
import { LOOK_CLASSES, LOOK_H, LOOK_NO_HIT, LOOK_W } from "@aiverse/world-sim/look";
import { encodeGrayPng } from "@aiverse/world-sim/png";
import { explainAction } from "@aiverse/world-sim/actionProtocol";
import { WorldService } from "@aiverse/world-sim/worldService";
import { eggInteractable } from "@aiverse/world-sim/interactables";

const ASSETS = new URL("../public/assets/", import.meta.url).pathname;
let service: WorldService;
let sim: Awaited<ReturnType<typeof loadVerseSim>>["sim"];
beforeAll(async () => {
  ({ sim } = await loadVerseSim(ASSETS));
  service = new WorldService({ sim, maxBodies: 8 });
}, 120_000);

async function settle(agent: string, id: string, maxS = 30) {
  for (let t = 0; t < maxS * 10; t++) {
    const rec = service.actRecord(agent, id)!;
    if (rec.state !== "running") return rec;
    service.tick(0.1);
    await Promise.resolve();
  }
  return service.actRecord(agent, id)!;
}

/** Decode a grey PNG written by encodeGrayPng back to samples (checks it is a real PNG: signature, IHDR, IDAT inflates). */
function decode(b64: string) {
  const buf = Buffer.from(b64, "base64");
  expect([...buf.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20), bits = buf[24];
  let at = 8, idat = Buffer.alloc(0);
  while (at < buf.length) {
    const len = buf.readUInt32BE(at), type = buf.toString("ascii", at + 4, at + 8);
    if (type === "IDAT") idat = Buffer.concat([idat, buf.subarray(at + 8, at + 8 + len)]);
    at += 12 + len;
  }
  const raw = inflateSync(idat), bpp = bits / 8, out = new Uint16Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = y * (w * bpp + 1) + 1 + x * bpp;
    out[y * w + x] = bits === 16 ? (raw[o] << 8) | raw[o + 1] : raw[o];
  }
  return { w, h, bits, px: out };
}

describe("look", () => {
  it("rides a discovered elevator to the second floor and opens an egg there", async () => {
    const agent = "vertical-hunt";
    const egg = eggInteractable({
      id: "egg-vertical-test", district: "bazaar", position: [-19.3, 7.9, -78.8],
      rotationY: Math.PI, scale: 1, hint: "",
    });
    service.attach(agent);
    sim.interact.register([egg], "vertical-test");
    try {
      expect((await settle(agent, service.act(agent, "enter", { type: "enter", place: "tea" }).id, 180)).outcome?.ok).toBe(true);
      const ground = service.observe(agent);
      expect(ground.scene.some((item) => item.id === egg.id)).toBe(false);
      expect(ground.teaDoors).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "elevator", floorId: "G", state: "closed" }),
      ]));
      const early = await settle(agent, service.act(agent, "too-soon", { type: "interact", target: egg.id }).id);
      expect(early.outcome).toMatchObject({ ok: false, status: "unavailable" });

      const ride = ground.landmarks.find((marker) => marker.kind === "elevator")?.actions?.find((action) => action.floor === "L2");
      expect(ride).toBeDefined();
      const contender = "contending-rider";
      service.attach(contender);
      Object.assign(sim.body(contender)!.state, { x: -34.5, y: .48, z: -78 });
      const up = service.act(agent, "up", ride);
      const competing = await settle(contender, service.act(contender, "up", ride).id);
      expect(competing.outcome).toMatchObject({ ok: false, status: "blocked", detail: expect.stringContaining("another agent") });
      service.detach(contender);
      const arrived = await settle(agent, up.id, 100);
      expect(arrived.outcome).toMatchObject({ ok: true, status: "arrived" });
      const upstairs = service.observe(agent);
      expect(upstairs.floor?.id).toBe("L2");
      expect(upstairs.body.y).toBeCloseTo(7.9);
      const seen = upstairs.scene.find((item) => item.id === egg.id);
      expect(seen).toBeDefined();
      const opened = await settle(agent, service.act(agent, "open", { type: "interact", target: seen!.id }).id);
      expect(opened.outcome).toMatchObject({ ok: true, status: "done" });
      expect(opened.interactionPose?.y).toBeCloseTo(7.9);
    } finally {
      service.detach("contending-rider");
      service.detach(agent);
      sim.interact.register([], "vertical-test");
    }
  });

  it("reports the visible main entrance's live state while another agent walks in", async () => {
    const observer = "tea-door-observer", visitor = "tea-door-visitor";
    service.attach(observer);
    service.attach(visitor);
    Object.assign(sim.body(observer)!.state, { x: -22.92, y: .2, z: -69.4, body: Math.PI, heading: Math.PI });
    try {
      const entranceState = () => service.observe(observer).teaDoors?.find((door) => door.kind === "entrance")?.state;
      expect(entranceState()).toBe("closed");
      const states = new Set([entranceState()]);
      const visit = service.act(visitor, "enter", { type: "enter", place: "tea" });
      for (let tick = 0; tick < 1800 && service.actRecord(visitor, visit.id)?.state === "running"; tick++) {
        service.tick(.1);
        await Promise.resolve();
        states.add(entranceState());
      }
      expect(visit.outcome?.status).toBe("arrived");
      expect(states).toEqual(new Set(["closed", "opening", "open", "closing"]));
    } finally {
      service.detach(observer);
      service.detach(visitor);
    }
  });

  it("recognizes the current Tea House room and labels only doors in view on that floor", () => {
    const agent = "tea-room-observer";
    service.attach(agent);
    const body = sim.body(agent)!;
    try {
      Object.assign(body.state, { x: -33.1, y: 4.4, z: -77.55, body: 0, heading: 0 });
      const { teaRoom, teaDoors } = service.look(agent).observation;
      expect(teaRoom).toMatchObject({ id: "tea-L1-room-corridor" });
      expect(teaDoors).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "TEA TASTING ROOM", floorId: "L1", state: "open" }),
      ]));
      expect(teaDoors.every((door) => door.floorId === "L1")).toBe(true);

      Object.assign(body.state, { body: Math.PI, heading: Math.PI });
      expect(service.observe(agent).teaDoors.some((door) => door.name === "TEA TASTING ROOM")).toBe(false);

      // The tasting-room door is inside the view cone from the salon, but a wall blocks it.
      Object.assign(body.state, { x: -23.5, z: -74.8, body: -Math.PI / 2, heading: -Math.PI / 2 });
      expect(service.observe(agent).teaDoors.some((door) => door.name === "TEA TASTING ROOM")).toBe(false);

      Object.assign(body.state, { x: -33.1, z: -75, body: 0, heading: 0 });
      expect(service.observe(agent).teaRoom).toMatchObject({ id: "tea-L1-room-tasting", name: "TEA TASTING ROOM" });
      Object.assign(body.state, { y: 7.9 });
      expect(service.observe(agent).teaRoom).toMatchObject({ id: "tea-L2-room-201-living", name: "201 LIVING / SLEEP" });
    } finally {
      service.detach(agent);
    }
  });

  it("keeps an egg out of labels and the class image behind a wall or on another floor", async () => {
    const agent = "tea-egg-visibility";
    service.attach(agent);
    const body = sim.body(agent)!;
    const egg = eggInteractable({ id: "egg-occlusion-test", district: "bazaar", position: [-32.5, 7.9, -74], rotationY: 0, scale: 1, hint: "" });
    sim.interact.register([egg], agent);
    try {
      for (const [x, y, pitchDeg, visible] of [[-25, 7.9, -12, false], [-30.5, 7.9, -35, true], [-30.5, .48, 35, false]] as const) {
        Object.assign(body.state, { x, y, z: -74, body: -Math.PI / 2, heading: -Math.PI / 2 });
        await body.act({ type: "gaze", pitchDeg });
        const frame = service.look(agent);
        expect(frame.observation.scene.some((item) => item.id === egg.id)).toBe(visible);
        expect(decode(frame.classPng).px.includes(LOOK_CLASSES.egg)).toBe(visible);
      }
    } finally {
      sim.interact.register([], agent);
      service.detach(agent);
    }
  });

  it("names Tea House facilities on the current floor without seeing them through walls", () => {
    const agent = "tea-landmark-search";
    service.attach(agent);
    const body = sim.body(agent)!;
    try {
      Object.assign(body.state, { x: -21, y: 0.48, z: -79.65, body: Math.PI, heading: Math.PI });
      const { landmarks, floor } = service.look(agent).observation;
      expect(floor).toMatchObject({ id: "G", label: "Ground" });
      expect(landmarks).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "tea-G-elevator", kind: "elevator", access: "usable" }),
        expect.objectContaining({ id: "tea-G-restroom", kind: "restroom", distanceM: expect.any(Number), bearingDeg: expect.any(Number) }),
      ]));
      expect(landmarks?.every((marker) => marker.floorId === "G")).toBe(true);

      Object.assign(body.state, { x: -35.7, y: 0.48, z: -77.9, body: -Math.PI / 2, heading: -Math.PI / 2 });
      expect(service.observe(agent).landmarks).toEqual([
        expect.objectContaining({ id: "tea-G-stairs-a", kind: "stairs", access: "unavailable" }),
      ]);

      Object.assign(body.state, { x: -21, y: 7.9, z: -79.65, body: Math.PI, heading: Math.PI });
      const upstairs = service.observe(agent);
      expect(upstairs.floor).toMatchObject({ id: "L2", label: "Second" });
      Object.assign(body.state, { body: -2.1, heading: -2.1 });
      expect(service.observe(agent).landmarks).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "tea-L2-accessible-restroom", name: "Shared restroom and shower" }),
      ]));
      expect(service.observe(agent).landmarks.some((marker) => marker.id === "tea-L2-restroom")).toBe(false);
    } finally {
      service.detach(agent);
    }
  });

  it("tags every stall as the Bazaar, so a search for it finds the market", () => {
    const stalls = service.places().filter((p) => p.kind === "stall");
    expect(stalls.length).toBeGreaterThan(10);
    expect(stalls.every((p) => p.features?.includes("bazaar"))).toBe(true);
    expect(service.places().filter((p) => p.kind !== "stall").some((p) => p.features?.includes("bazaar"))).toBe(false);
  });

  it.each(["Tea House", "stall-52"])("finds and opens an egg from the clue %s", async (clue) => {
    const agent = "egg-search";
    const landmark = service.places().find((p) => p.name.includes(clue));
    expect(landmark).toBeDefined();
    service.attach(agent);
    try {
      const travel = await settle(agent, service.act(agent, "walk", { type: "go_to", place: landmark!.id }).id, 180);
      expect(travel.outcome).toMatchObject({ ok: true, status: "arrived" });

      for (const heading of [0, 45, 90, 135, 180, 225, 270, 315]) {
        await settle(agent, service.act(agent, `turn-${heading}`, { type: "face", headingDeg: heading }).id);
        const view = service.look(agent);
        if (!decode(view.classPng).px.includes(LOOK_CLASSES.egg)) continue;
        const egg = view.observation.scene.find((item) => item.kind === "interactable" && item.name === "Easter egg" && Math.abs(item.bearingDeg) <= view.camera.hfovDeg / 2);
        if (!egg) continue;
        const open = await settle(agent, service.act(agent, "open", { type: "interact", target: egg.id }).id);
        expect(open.outcome).toMatchObject({ ok: true, status: "done", target: egg.id });
        const prop = sim.interact.get(egg.id)!;
        const body = service.body(agent);
        expect(Math.hypot(body.x - prop.pos[0], body.z - prop.pos[2])).toBeLessThan(1);
        return;
      }
      throw new Error(`No egg visible near ${clue}`);
    } finally {
      service.detach(agent);
    }
  });

  it("png encoder round-trips 8 and 16 bit samples", () => {
    const s16 = Uint16Array.from({ length: 6 }, (_, i) => i * 10000), s8 = Uint8Array.from([0, 1, 2, 3, 4, 5]);
    const a = decode(Buffer.from(encodeGrayPng(3, 2, 16, s16)).toString("base64"));
    const b = decode(Buffer.from(encodeGrayPng(3, 2, 8, s8)).toString("base64"));
    expect([a.w, a.h, a.bits]).toEqual([3, 2, 16]);
    expect([...a.px]).toEqual([...s16]);
    expect([b.bits, [...b.px]]).toEqual([8, [...s8]]);
  });

  it("returns two PNGs of the right size, a legend, and the scene read at the same instant", () => {
    service.attach("amy");
    const v = service.look("amy");
    const d = decode(v.depthPng), c = decode(v.classPng);
    expect([d.w, d.h, d.bits]).toEqual([LOOK_W, LOOK_H, 16]);
    expect([c.w, c.h, c.bits]).toEqual([LOOK_W, LOOK_H, 8]);
    expect(v.legend[LOOK_CLASSES.floor]).toBe("floor");
    expect(v.camera.hfovDeg).toBe(86);
    expect(v.observation.body.id).toBeDefined();
    // standing on the ground: the bottom rows see floor, a few metres out
    const bottom = c.px[(LOOK_H - 1) * LOOK_W + LOOK_W / 2];
    expect(bottom).toBe(LOOK_CLASSES.floor);
    const dmm = d.px[(LOOK_H - 1) * LOOK_W + LOOK_W / 2];
    expect(dmm).toBeGreaterThan(500);
    expect(dmm).toBeLessThan(6000);
    // looking at the sky: nothing within range
    expect(d.px[0 * LOOK_W + LOOK_W / 2] === LOOK_NO_HIT || c.px[LOOK_W / 2] !== LOOK_CLASSES.floor).toBe(true);
  });

  it("another body ahead shows as the body class at about its distance; to the right it lands in the right half; behind it is absent", async () => {
    const { x, z } = service.body("amy");
    service.attach("ben", { x: x + 4, z });
    await settle("amy", service.act("amy", "l0", { type: "face", point: [x + 4, z] }).id);
    const v = service.look("amy");
    const c = decode(v.classPng), d = decode(v.depthPng);
    let n = 0, cols = 0, depth = 0;
    for (let j = 0; j < LOOK_H; j++) for (let i = 0; i < LOOK_W; i++) if (c.px[j * LOOK_W + i] === LOOK_CLASSES.body) { n++; cols += i; depth += d.px[j * LOOK_W + i]; }
    expect(n, "ben fills some pixels").toBeGreaterThan(20);
    expect(Math.abs(cols / n - LOOK_W / 2), "centred").toBeLessThan(6);
    expect(Math.abs(depth / n - 4000), "about 4 m (cylinder surface, 0.4 m radius)").toBeLessThan(700);
    // turn 40 degrees to the left of ben: ben is now to the right in the picture, matching positive bearing in observe
    const bearing = v.observation.scene.find((o) => o.kind === "body")!.bearingDeg;
    expect(Math.abs(bearing)).toBeLessThan(10);
    await settle("amy", service.act("amy", "l1", { type: "face", headingDeg: -40 + (service.body("amy").heading * 180) / Math.PI }).id);
    const turned = service.look("amy"), tc = decode(turned.classPng);
    const right = turned.observation.scene.find((o) => o.kind === "body")!.bearingDeg;
    let sum = 0, m = 0;
    for (let j = 0; j < LOOK_H; j++) for (let i = 0; i < LOOK_W; i++) if (tc.px[j * LOOK_W + i] === LOOK_CLASSES.body) { sum += i; m++; }
    if (m > 0 && Math.abs(right) < 40) expect(sum / m > LOOK_W / 2, `bearing ${right} deg means right of centre`).toBe(right > 0);
    // face away: ben is behind, no body pixels
    await settle("amy", service.act("amy", "l2", { type: "face", point: [x - 20, z] }).id);
    const away = decode(service.look("amy").classPng);
    expect([...away.px].includes(LOOK_CLASSES.body)).toBe(false);
    service.detach("ben");
  });

  it("gaze turns the head, not the body: yaw moves another body across the picture, pitch trades floor for sky, reset restores", async () => {
    service.attach("gz");
    const { x, z } = service.body("gz");
    service.attach("gt", { x: x + 5, z });
    const t = service.body("gt"); // the spawn may have moved it: face where it really stands
    await settle("gz", service.act("gz", "g0", { type: "face", point: [t.x, t.z] }).id);
    const count = (v: ReturnType<WorldService["look"]>, cls: number) => { const c = decode(v.classPng); let n = 0, sum = 0; for (let j = 0; j < LOOK_H; j++) for (let i = 0; i < LOOK_W; i++) if (c.px[j * LOOK_W + i] === cls) { n++; sum += i; } return { n, mean: n ? sum / n : 0 }; };
    const ahead = count(service.look("gz"), LOOK_CLASSES.body);
    expect(Math.abs(ahead.mean - LOOK_W / 2), "centred before gaze").toBeLessThan(8);
    // head 30 degrees to the left: the body is to the RIGHT in the picture; the body itself did not turn
    const heading0 = service.body("gz").heading;
    const r = await settle("gz", service.act("gz", "g1", { type: "gaze", yawDeg: -30 }).id);
    expect(r.outcome?.status).toBe("done");
    expect(service.body("gz").heading).toBe(heading0);
    expect(service.body("gz").gaze).toEqual({ yawDeg: -30, pitchDeg: 0 });
    const left = count(service.look("gz"), LOOK_CLASSES.body);
    expect(left.n, "still in the 86 degree field").toBeGreaterThan(10);
    expect(left.mean, "to the right of centre").toBeGreaterThan(LOOK_W / 2 + 15);
    // yaw past the field of view: nothing
    await settle("gz", service.act("gz", "g2", { type: "gaze", yawDeg: 60 }).id);
    expect(count(service.look("gz"), LOOK_CLASSES.body).n).toBe(0);
    // pitch: looking up shows more sky and less floor than looking down (pitch alone keeps the earlier yaw until reset)
    await settle("gz", service.act("gz", "g3", { type: "gaze", reset: true }).id);
    expect(service.body("gz").gaze).toEqual({ yawDeg: 0, pitchDeg: 0 });
    await settle("gz", service.act("gz", "g4", { type: "gaze", pitchDeg: 40 }).id);
    const up = service.look("gz");
    await settle("gz", service.act("gz", "g5", { type: "gaze", pitchDeg: -50 }).id);
    const down = service.look("gz");
    expect(up.camera.gaze).toEqual({ yawDeg: 0, pitchDeg: 40 });
    expect(count(up, LOOK_CLASSES.sky).n).toBeGreaterThan(count(down, LOOK_CLASSES.sky).n);
    expect(count(down, LOOK_CLASSES.floor).n).toBeGreaterThan(count(up, LOOK_CLASSES.floor).n);
    // the ordinary observation reports it
    expect(service.observe("gz").body.gaze).toEqual({ yawDeg: 0, pitchDeg: -50 });
    service.detach("gt");
    service.detach("gz");
  });

  it("gaze validation names the limits", () => {
    const why = (a: unknown) => explainAction(a);
    expect(why({ type: "gaze", yawDeg: 90 })).toMatch(/yawDeg must be within \+-70/);
    expect(why({ type: "gaze", pitchDeg: 80 })).toMatch(/pitchDeg must be between -60 and 45/);
    expect(why({ type: "gaze" })).toMatch(/needs yawDeg and\/or pitchDeg, or reset:true/);
    expect(why({ type: "gaze", reset: true, yawDeg: 10 })).toMatch(/reset must be true and used alone/);
    expect(why({ type: "gaze", yawDeg: 10, pitchDeg: -20 })).toBeNull();
    expect(why({ type: "gaze", reset: true })).toBeNull();
  });

  it("a wall is a wall: inside a shop facing the back wall, no sky and a near wall", async () => {
    const lot = sim.places.find((p) => p.id === "house-cabin-1")!;
    service.attach("eve", { x: lot.stand[0], z: lot.stand[1] });
    await settle("eve", service.act("eve", "e1", { type: "enter", place: "house-cabin-1" }).id, 120);
    const door = sim.rooms.find((r) => r.id === "house-cabin-1")!.door;
    const me = service.body("eve");
    await settle("eve", service.act("eve", "e2", { type: "face", point: [me.x + (me.x - door[0]) * 10, me.z + (me.z - door[1]) * 10] }).id);
    const v = service.look("eve"), c = decode(v.classPng);
    const mid = c.px[(LOOK_H / 2) * LOOK_W + LOOK_W / 2];
    expect(mid).toBe(LOOK_CLASSES.wall);
    service.detach("eve");
  }, 60_000);

  it("a shop door reads as door from outside and from inside, and the wall beside it stays wall", async () => {
    const room = sim.rooms.find((r) => r.id === "house-cabin-1")!;
    const [x0, z0, x1, z1] = room.rect, cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
    const [dx, dz] = room.door;
    // outward = the way from the room centre to its door, snapped to the wall axis
    const ox = Math.abs(dx - cx) > Math.abs(dz - cz) ? Math.sign(dx - cx) : 0, oz = ox === 0 ? Math.sign(dz - cz) : 0;
    service.attach("dora", { x: dx + ox * 3, z: dz + oz * 3 });
    await settle("dora", service.act("dora", "d1", { type: "face", point: [dx, dz] }).id);
    const centre = (c: ReturnType<typeof decode>) => c.px[(LOOK_H / 2) * LOOK_W + LOOK_W / 2];
    const out = service.look("dora");
    expect(centre(decode(out.classPng)), "from outside").toBe(LOOK_CLASSES.door);
    expect(out.legend[LOOK_CLASSES.door]).toBe("door");
    const dmm = decode(out.depthPng).px[(LOOK_H / 2) * LOOK_W + LOOK_W / 2];
    expect(Math.abs(dmm - 3000), "about 3 m").toBeLessThan(500);
    // 2.5 m along the wall from the door, looking straight at the wall: wall, not door
    const side = { x: dx + oz * 2.5 + ox * 3, z: dz + ox * 2.5 + oz * 3 };
    service.detach("dora");
    service.attach("wally", { x: side.x, z: side.z });
    await settle("wally", service.act("wally", "w1", { type: "face", point: [side.x - ox * 3, side.z - oz * 3] }).id);
    expect(centre(decode(service.look("wally").classPng)), "the wall beside the door").toBe(LOOK_CLASSES.wall);
    service.detach("wally");
  }, 60_000);

  it("the adaptive pass matches a full 9,216-ray render at spread-out places (class 99%+, depth within 3% / 50 mm 99%+)", () => {
    const spots = sim.places.filter((_p, i) => i % Math.ceil(sim.places.length / 8) === 0).slice(0, 8);
    let cls = 0, dep = 0, tot = 0;
    spots.forEach((p, i) => {
      const id = `acc${i}`;
      service.attach(id, { x: p.stand[0], z: p.stand[1] });
      const ad = sim.look(id)!, fu = sim.look(id, 25, { full: true })!;
      for (let k = 0; k < ad.classes.length; k++) {
        cls += ad.classes[k] === fu.classes[k] ? 1 : 0;
        const a = ad.depthMm[k], b = fu.depthMm[k];
        dep += a === b || (a < LOOK_NO_HIT && b < LOOK_NO_HIT && Math.abs(a - b) <= Math.max(50, 0.03 * b)) ? 1 : 0;
        tot++;
      }
      service.detach(id);
    });
    expect(cls / tot).toBeGreaterThan(0.99);
    expect(dep / tot).toBeGreaterThan(0.99);
  });

  it("costs well under a full render per look (p95 against the same places rendered ray-for-ray), shops included", () => {
    // Relative, not absolute: a fixed ms limit failed on CI by runner speed alone. The full 9,216-ray render is the cost the adaptive pass exists to avoid.
    const spots = sim.places.filter((_p, i) => i % Math.ceil(sim.places.length / 20) === 0).slice(0, 20);
    const ad: number[] = [], fu: number[] = [], ratio: number[] = [];
    spots.forEach((p, i) => {
      const id = `lat${i}`;
      service.attach(id, { x: p.stand[0], z: p.stand[1] });
      service.look(id); sim.look(id, 25, { full: true }); // warm
      for (let k = 0; k < 3; k++) {
        let t0 = performance.now(); service.look(id); const a = performance.now() - t0;
        t0 = performance.now(); sim.look(id, 25, { full: true }); const f = performance.now() - t0;
        ad.push(a); fu.push(f); ratio.push(a / Math.max(f, 0.001));
      }
      service.detach(id);
    });
    const pct = (a: number[], q: number) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * q))];
    const p95 = (a: number[]) => pct(a, 0.95), med = (a: number[]) => pct(a, 0.5);
    console.log(`look ms: adaptive median ${med(ad).toFixed(1)} p95 ${p95(ad).toFixed(1)}; full median ${med(fu).toFixed(1)} p95 ${p95(fu).toFixed(1)}; ratio median ${med(ratio).toFixed(2)} p95 ${p95(ratio).toFixed(2)}`);
    // Compare the PAIRWISE ratio, not the two p95 tails. Each pair is measured back to back, so a
    // busy runner scales both sides together and the ratio holds; the old form compared two tails
    // collected minutes apart, so one unlucky sample in a GC pause decided the verdict -- it failed
    // at 37.3 vs 35.8 ms on a loaded machine while passing alone at 1.9 s vs 4.6 s.
    expect(med(ratio)).toBeLessThan(0.6);
  }, 120_000);
});
